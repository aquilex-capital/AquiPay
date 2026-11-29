import { BaseError, formatEther, getAddress, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { ChainConfig } from './config.ts'
import { publicClient, type Context } from './context.ts'
import { pendingMigrations } from './db.ts'
import { CREATE2_DEPLOYER, factoryAbi, factoryDeployData, isForwarderOf } from './forwarder.ts'
import { fullSweepGas } from './sweeper.ts'
import { trimAmount, watchHorizonSeconds } from './watcher.ts'

/** What is set up on one chain, and what is left to do there. */
export interface ChainStatus {
  chain: string
  chain_id: number
  /** Must be fixed: payments would be missed, or swept somewhere they should not go. */
  problems: string[]
  /** Worth acting on, but nothing is lost meanwhile. */
  warnings: string[]
  factory: { deployed: boolean; destination: Address | null }
  /** Where the factory sweeps to: its own destination once deployed, else the one it will be made with. */
  destination: Address | null
  destination_is_contract: boolean | null
  sweeper: { address: Address; balance: string; needed: string } | null
  /** Confirmed USDT waiting at invoice addresses for a sweep. */
  unswept: string
}

export interface SetupStatus {
  ok: boolean
  /** The wallet the factory is made for, when DESTINATION_ADDRESS is set. */
  destination: Address | null
  factory: Address
  /** Problems that are not one chain's. */
  problems: string[]
  chains: ChainStatus[]
}

/**
 * Checks everything on-chain that AquiPay relies on, on every chain: the RPC,
 * the token, Multicall3, the factory or what deploying it takes, and the
 * sweeper's gas. Reads only; nothing is sent.
 */
export async function setupStatus(ctx: Context): Promise<SetupStatus> {
  const status: SetupStatus = {
    ok: false,
    destination: ctx.config.destination ?? null,
    factory: ctx.config.factory,
    problems: [],
    chains: [],
  }
  // Everything else reads tables a migration may not have made yet.
  const pending = await pendingMigrations(ctx.sql)
  if (pending.length > 0) {
    status.problems.push(`The database is missing migrations ${pending.join(', ')}; run the migrate role first`)
    return status
  }
  ;[status.problems, status.chains] = await Promise.all([
    otherFactories(ctx),
    Promise.all(ctx.config.chains.map((chain) => chainStatus(ctx, chain))),
  ])
  crossCheck(ctx, status.chains)
  status.ok = status.problems.length === 0 && status.chains.every((chain) => chain.problems.length === 0)
  return status
}

/**
 * Invoices made under another factory, which this one cannot sweep, that can
 * still be paid or hold payments: what follows from changing
 * DESTINATION_ADDRESS, where changing wallets takes proposeDestination.
 * Those made before migration 004 do not say whose they are; their address does.
 */
async function otherFactories(ctx: Context): Promise<string[]> {
  const { config, sql } = ctx
  const current = config.factory.toLowerCase()
  const horizon = watchHorizonSeconds(config)
  const rows = await sql<{ factory: string | null; salt: Hex; address: string }[]>`
    select i.factory, i.salt, i.address from invoices i
    where (i.factory is null or i.factory <> ${current}) and i.expires_at > now() - make_interval(secs => ${horizon})
    union
    select i.factory, i.salt, i.address from transfers t join invoices i on i.id = t.invoice_id
    where t.status = 'confirmed' and t.swept_at is null and (i.factory is null or i.factory <> ${current})`
  const others = new Set(rows.filter((row) => row.factory !== null || !isForwarderOf(config, row)).map((row) => row.factory))
  const fix = 'To change wallets, call proposeDestination'
  return [...others].map((factory) =>
    factory
      ? `Invoices were made with the factory at ${getAddress(factory)}, which the sweeper no longer sweeps: set DESTINATION_ADDRESS back to the wallet it was made for. ${fix}`
      : `Invoices made before this release belong to a factory other than ${config.factory}, which the sweeper leaves alone: set DESTINATION_ADDRESS or FORWARDER_FACTORY_ADDRESS back to what it was. ${fix}`,
  )
}

async function chainStatus(ctx: Context, chain: ChainConfig): Promise<ChainStatus> {
  const { config, sql } = ctx
  const status: ChainStatus = {
    chain: chain.key,
    chain_id: chain.viemChain.id,
    problems: [],
    warnings: [],
    factory: { deployed: false, destination: null },
    destination: null,
    destination_is_contract: null,
    sweeper: null,
    unswept: '0',
  }
  const [waiting] = await sql<{ unswept: string; parked: number }[]>`
    select coalesce(sum(amount) filter (where sweep_error is null), 0)::text as unswept,
           count(*) filter (where sweep_error is not null)::int as parked
    from transfers where chain = ${chain.key} and status = 'confirmed' and swept_at is null`
  status.unswept = trimAmount(waiting!.unswept)
  if (waiting!.parked > 0) {
    status.warnings.push(`${waiting!.parked} transfers are parked with a sweep_error; clear it once the address can be flushed`)
  }

  try {
    const client = publicClient(chain)
    const chainId = await client.getChainId()
    if (chainId !== chain.viemChain.id) {
      status.problems.push(`The RPC is for chain ${chainId}, not ${chain.name} (${chain.viemChain.id})`)
      return status
    }
    const hasCode = async (address: Address) => (await client.getCode({ address })) !== undefined
    const [usdt, multicall3, factory, deployer] = await Promise.all(
      [chain.usdt, chain.multicall3, config.factory, CREATE2_DEPLOYER].map(hasCode),
    )
    if (!usdt) status.problems.push(`No USDT contract at ${chain.usdt}`)
    if (!multicall3) status.problems.push(`No Multicall3 at ${chain.multicall3}`)

    status.factory.deployed = factory!
    // What the sweeper will deploy on its first sweep here.
    let toDeploy: Address | undefined
    if (status.factory.deployed) {
      status.factory.destination = await client.readContract({ address: config.factory, abi: factoryAbi, functionName: 'destination' })
    } else if (!config.destination) {
      status.problems.push(`No ForwarderFactory at ${config.factory}; deploy it, or set DESTINATION_ADDRESS for the sweeper to`)
    } else if (!deployer) {
      status.problems.push(`No CREATE2 deployer at ${CREATE2_DEPLOYER}, so the sweeper cannot deploy the factory here`)
    } else {
      toDeploy = config.destination
    }
    status.destination = status.factory.destination ?? config.destination ?? null
    if (status.destination) status.destination_is_contract = await hasCode(status.destination)

    const latest = await client.getBlockNumber({ cacheTime: 0 })
    if (chain.historicalReads) {
      // The watcher reads balances up to a day back; failing that it scans logs, which costs more.
      await client.getBalance({ address: chain.usdt, blockNumber: latest > 1000n ? latest - 1000n : 0n }).catch(() => {
        status.warnings.push(`The RPC refuses reads at past blocks; set HISTORICAL_READS_${chain.key.toUpperCase()}=false`)
      })
    }

    if (config.sweeperPrivateKey) {
      const sweeper = privateKeyToAccount(config.sweeperPrivateKey).address
      // One full batch, and the factory's deployment while it is still to come.
      let gas = fullSweepGas(config)
      if (toDeploy) {
        gas += await client.estimateGas({ account: sweeper, to: CREATE2_DEPLOYER, data: factoryDeployData(toDeploy) })
      }
      // At the fee the sweeper sends with, as it checks before sending.
      const [balance, fees] = await Promise.all([client.getBalance({ address: sweeper }), client.estimateFeesPerGas()])
      const needed = gas * fees.maxFeePerGas
      status.sweeper = { address: sweeper, balance: formatEther(balance), needed: formatEther(needed) }
      if (balance < needed) {
        status.warnings.push(
          `Send ${formatEther(needed - balance)} ${chain.viemChain.nativeCurrency.symbol} to the sweeper, ${sweeper}, for its gas; payments wait at their addresses until then`,
        )
      }
    }
  } catch (err) {
    // A viem error's message carries the RPC URL, and with it any API key in
    // the URL; its short message does not. Others are ours, such as no URL at all.
    status.problems.push(`The RPC failed: ${err instanceof BaseError ? err.shortMessage : (err as Error).message}`)
  }
  return status
}

/** What only shows across chains: a handover on some, a contract wallet missing on others. */
function crossCheck(ctx: Context, chains: ChainStatus[]): void {
  const original = ctx.config.destination
  const handedOver = chains.filter((c) => c.factory.deployed && c.factory.destination !== original)
  if (original && handedOver.length > 0) {
    for (const chain of chains.filter((c) => !c.factory.deployed)) {
      chain.problems.push(
        `The factory on ${handedOver[0]!.chain} sweeps to ${handedOver[0]!.factory.destination}, so the sweeper will not deploy one here for ${original}; deploy it and hand it over by hand`,
      )
    }
  }
  const destinations = new Set(chains.filter((c) => c.factory.deployed).map((c) => c.factory.destination))
  if (destinations.size > 1) {
    for (const chain of chains) chain.warnings.push(`The factories sweep to different wallets: ${[...destinations].join(', ')}`)
  }
  // A Safe exists only on the chains it was deployed on; elsewhere its address is code nobody controls yet.
  for (const destination of new Set(chains.map((c) => c.destination))) {
    const same = chains.filter((c) => c.destination === destination && c.destination_is_contract !== null)
    const contractOn = same.filter((c) => c.destination_is_contract).map((c) => c.chain)
    if (contractOn.length === 0) continue
    for (const chain of same.filter((c) => !c.destination_is_contract)) {
      chain.problems.push(
        `${destination} is a contract on ${contractOn.join(', ')} but has no code here; if it is a Safe, deploy it on this chain first`,
      )
    }
  }
}
