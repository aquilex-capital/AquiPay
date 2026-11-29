import {
  createWalletClient,
  encodeFunctionData,
  formatEther,
  parseEventLogs,
  type Account,
  type Address,
  type Chain,
  type Hex,
  type Transport,
  type WalletClient,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { ChainConfig, Config } from './config.ts'
import { publicClient, rpcTransport, type Context } from './context.ts'
import { CREATE2_DEPLOYER, factoryAbi, factoryDeployData, isForwarderOf } from './forwarder.ts'
import { watchHorizonSeconds } from './watcher.ts'
import { readAddresses } from './chain.ts'

/**
 * The most gas one transaction may ask for where EIP-7825 applies. Nodes there
 * refuse a higher limit outright, so a large batch is held to it; a sweep whose
 * estimate alone is above it needs a smaller SWEEP_BATCH_SIZE.
 */
export const TX_GAS_CAP = 2n ** 24n

/**
 * More than a node estimates for a sweep, before there is one to estimate:
 * about 85,000 gas an address, deploying its forwarder and flushing it, and
 * 30,000 around them.
 */
const ESTIMATE_PER_ADDRESS = 100_000n
const ESTIMATE_BASE = 50_000n

/**
 * The gas a sweep of `addresses` asks for, given the node's estimate of it.
 * The factory catches a flush that fails, so the least gas the sweep
 * succeeds with, which is what a node estimates, can be one where a flush
 * ran out of gas: the sweep is mined and moves nothing. That estimate still
 * covers everything around the flushes, so each one's gas goes on top.
 * What is not used is not paid for, though the sweeper's balance must cover
 * the whole limit.
 */
function sweepGas(config: Config, estimate: bigint, addresses: number): bigint {
  const wanted = estimate + BigInt(addresses) * config.sweepFlushGas
  return wanted > TX_GAS_CAP && estimate <= TX_GAS_CAP ? TX_GAS_CAP : wanted
}

/** What a full batch's sweep asks for at most, for the setup check to tell the operator. */
export function fullSweepGas(config: Config): bigint {
  return sweepGas(config, ESTIMATE_BASE + BigInt(config.sweepBatchSize) * ESTIMATE_PER_ADDRESS, config.sweepBatchSize)
}

interface Candidate {
  id: string
  salt: Hex
  address: Address
}

/**
 * Moves confirmed USDT from invoice addresses to the factory's destination
 * wallet, one batch per call. The signing key only pays gas: the contract
 * decides where funds go. Returns the sweep transaction hash, if one was sent.
 */
export async function sweepTick(ctx: Context, chain: ChainConfig): Promise<Hex | undefined> {
  const { config, sql, log } = ctx
  if (!config.sweeperPrivateKey) throw new Error('SWEEPER_PRIVATE_KEY is required')
  const client = publicClient(chain)
  await adoptOlderInvoices(ctx, chain)

  // Only addresses the watcher is done with: it has looked after the late
  // window closed, or the address is past the horizon it reads at all, and no
  // reorg is waiting on a search again. It finds payments by a balance going
  // up, so emptying an address it still reads could hide one. And only this
  // factory's: given another's salts, it would flush addresses that hold
  // nothing, and the transfers would look swept.
  const candidates = await sql<Candidate[]>`
    select distinct i.id, i.salt, i.address
    from transfers t
    join invoices i on i.id = t.invoice_id
    left join watch_state w on w.invoice_id = i.id and w.chain = t.chain
    where t.chain = ${chain.key} and t.status = 'confirmed' and t.swept_at is null and t.sweep_error is null
      and i.factory = ${config.factory.toLowerCase()}
      and (w.invoice_id is null or w.balance is not null)
      and (w.checked_at >= i.expires_at + make_interval(secs => ${config.lateWindowSeconds})
           or i.expires_at <= now() - make_interval(secs => ${watchHorizonSeconds(config)}))
    limit ${config.sweepBatchSize}`
  if (candidates.length === 0) return

  if (chain.maxGasPriceWei !== undefined) {
    const gasPrice = await client.getGasPrice()
    if (gasPrice > chain.maxGasPriceWei) {
      log.info({ chain: chain.key, gasPrice: gasPrice.toString() }, 'gas price above cap, sweep postponed')
      return
    }
  }

  const balances = (await readAddresses(ctx, chain, candidates.map((c) => c.address))).map((r) => r.balance)
  const funded = candidates.filter((_, i) => balances[i]! > 0n)
  // Anyone may flush a deployed forwarder, so an empty one has already been swept.
  const alreadyEmpty = candidates.filter((_, i) => balances[i] === 0n)
  if (alreadyEmpty.length > 0) {
    await sql`update transfers set swept_at = now()
              where chain = ${chain.key} and status = 'confirmed' and swept_at is null
                and invoice_id in ${sql(alreadyEmpty.map((c) => c.id))}`
  }
  if (funded.length === 0) return

  const account = privateKeyToAccount(config.sweeperPrivateKey)
  const wallet = createWalletClient({ account, chain: chain.viemChain, transport: rpcTransport(chain) })
  if (!(await ensureFactory(ctx, chain, wallet))) return
  const data = encodeFunctionData({ abi: factoryAbi, functionName: 'sweep', args: [chain.usdt, funded.map((c) => c.salt)] })
  const estimate = await client.estimateGas({ account: account.address, to: config.factory, data })
  const gas = sweepGas(config, estimate, funded.length)
  const hash = await sendPaid(ctx, chain, wallet, { to: config.factory, data, gas })
  if (!hash) return
  const receipt = await client.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') throw new Error(`sweep transaction ${hash} reverted`)

  const failed = new Set(
    parseEventLogs({ abi: factoryAbi, eventName: 'FlushFailed', logs: receipt.logs }).map((event) =>
      event.args.forwarder.toLowerCase(),
    ),
  )
  const stuck = funded.filter((c) => failed.has(c.address.toLowerCase()))
  const swept = funded.filter((c) => !failed.has(c.address.toLowerCase()))

  // Only transfers mined before the sweep were moved by it; later ones wait for the next pass.
  if (swept.length > 0) {
    await sql`update transfers set swept_at = now(), swept_tx_hash = ${hash}
              where chain = ${chain.key} and status = 'confirmed' and swept_at is null
                and block_number <= ${receipt.blockNumber.toString()}
                and invoice_id in ${sql(swept.map((c) => c.id))}`
  }
  if (stuck.length > 0) {
    // Typically the token issuer froze the address. Parked until someone clears sweep_error.
    await sql`update transfers set sweep_error = ${`flush failed in ${hash}`}
              where chain = ${chain.key} and status = 'confirmed' and swept_at is null
                and invoice_id in ${sql(stuck.map((c) => c.id))}`
    log.error({ chain: chain.key, tx: hash, invoices: stuck.map((c) => c.id) }, 'forwarder flush failed')
  }
  log.info({ chain: chain.key, tx: hash, swept: swept.length, failed: stuck.length }, 'sweep complete')
  return hash
}

/**
 * Invoices made before migration 004, or by an API pod still on the release
 * before it, do not say whose they are. Those waiting for a sweep whose
 * address is this factory's are marked as its own; the rest belong to some
 * other factory, so they are left alone, and the setup check reports them.
 */
async function adoptOlderInvoices(ctx: Context, chain: ChainConfig): Promise<void> {
  const { config, sql } = ctx
  const unmarked = await sql<{ id: string; salt: Hex; address: Address }[]>`
    select distinct i.id, i.salt, i.address from transfers t join invoices i on i.id = t.invoice_id
    where t.chain = ${chain.key} and t.status = 'confirmed' and t.swept_at is null and i.factory is null`
  const ours = unmarked.filter((row) => isForwarderOf(config, row))
  if (ours.length > 0) {
    await sql`update invoices set factory = ${config.factory.toLowerCase()} where id in ${sql(ours.map((row) => row.id))}`
  }
}

type SweeperWallet = WalletClient<Transport, Chain, Account>

/**
 * Sends a transaction if the sweeper can pay for all of its gas, at the fee
 * it is sent with. If not, it sends nothing and says what it needs: expected
 * until the operator funds the key, so a warning, not an error. (A node asked
 * to estimate for a key that cannot pay fails with a message that varies
 * from node to node, so `gas` is estimated without a fee.)
 */
async function sendPaid(
  ctx: Context,
  chain: ChainConfig,
  wallet: SweeperWallet,
  tx: { to: Address; data: Hex; gas: bigint },
): Promise<Hex | undefined> {
  const client = publicClient(chain)
  const sweeper = wallet.account.address
  const [fees, balance] = await Promise.all([client.estimateFeesPerGas(), client.getBalance({ address: sweeper })])
  const needed = tx.gas * fees.maxFeePerGas
  if (balance < needed) {
    ctx.log.warn(
      { chain: chain.key, sweeper, balance: formatEther(balance), needed: formatEther(needed) },
      `sweeper needs ${chain.viemChain.nativeCurrency.symbol} for gas; sweep postponed`,
    )
    return undefined
  }
  return wallet.sendTransaction({ ...tx, ...fees })
}

/**
 * Makes the chain's factory on the first sweep there, through the CREATE2
 * deployer, so nobody has to deploy it by hand. Until then nothing needs it:
 * invoice addresses are worked out offline, and payments to them wait there.
 * Returns whether the factory is there.
 */
async function ensureFactory(ctx: Context, chain: ChainConfig, wallet: SweeperWallet): Promise<boolean> {
  const { config, log } = ctx
  const client = publicClient(chain)
  if (await client.getCode({ address: config.factory })) return true
  if (!config.destination) {
    throw new Error(
      `No ForwarderFactory at ${config.factory} on ${chain.key}: deploy it with contracts/script/Deploy.s.sol, or set DESTINATION_ADDRESS for the sweeper to`,
    )
  }
  // Sent to an address with no code, the deployment would be mined and do nothing, every pass.
  if (!(await client.getCode({ address: CREATE2_DEPLOYER }))) {
    throw new Error(
      `No CREATE2 deployer at ${CREATE2_DEPLOYER} on ${chain.key}: deploy the factory with contracts/script/Deploy.s.sol`,
    )
  }
  await refuseAfterHandover(ctx, chain)
  const data = factoryDeployData(config.destination)
  const gas = await client.estimateGas({ account: wallet.account.address, to: CREATE2_DEPLOYER, data })
  const hash = await sendPaid(ctx, chain, wallet, { to: CREATE2_DEPLOYER, data, gas })
  if (!hash) return false
  await client.waitForTransactionReceipt({ hash })
  // Anyone may deploy it, which makes ours revert: what matters is that it is there now.
  if (!(await client.getCode({ address: config.factory }))) {
    throw new Error(`factory deployment ${hash} left no code at ${config.factory} on ${chain.key}`)
  }
  log.info({ chain: chain.key, factory: config.factory, destination: config.destination, tx: hash }, 'factory deployed')
  return true
}

/**
 * A new factory sweeps to the wallet it was made for. Once the factory on
 * another chain has been handed to a new wallet, that is likely a wallet the
 * operator moved away from, so it is up to them to deploy here and hand over.
 * A chain whose RPC fails holds the deployment up until it answers: not
 * knowing is not taken to mean no handover.
 */
async function refuseAfterHandover(ctx: Context, chain: ChainConfig) {
  const { config } = ctx
  for (const other of config.chains) {
    if (other.key === chain.key || !(await publicClient(other).getCode({ address: config.factory }))) continue
    const current = await publicClient(other).readContract({ address: config.factory, abi: factoryAbi, functionName: 'destination' })
    if (current !== config.destination) {
      throw new Error(
        `The factory on ${other.key} now sweeps to ${current}; a new one on ${chain.key} would sweep to ${config.destination}, so deploy it and hand it over by hand`,
      )
    }
  }
}
