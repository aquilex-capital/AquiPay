import { getAddress, isAddress, parseGwei, parseUnits, zeroAddress, type Address, type Chain, type Hex } from 'viem'
import { arbitrum, bsc, foundry, mainnet, optimism, polygon } from 'viem/chains'
import { factoryAddress, implementationAddress } from './forwarder.ts'

interface ChainDefaults {
  viemChain: Chain
  name: string
  /** Canonical USDT contract. Transfers of any other token are ignored. */
  usdt?: Address
  /** The network's subdomain at Alchemy, `<network>.g.alchemy.com`; absent where Alchemy has none. */
  alchemy?: string
  decimals: number
  confirmations: number
  minTopup: string
  /** How often a live checkout's balance is read. */
  pollSeconds: number
  /**
   * A lower bound on the time between blocks, so that a count of blocks
   * derived from it reaches back at least as far as an invoice's age. 0 means
   * "from the first block", for anvil, which mines a block per transaction.
   */
  minBlockMs: number
  explorerTx: string
}

/** Multicall3's address on every chain that has it. */
export const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11'

const CHAIN_DEFAULTS: Record<string, ChainDefaults> = {
  ethereum: {
    viemChain: mainnet,
    name: 'Ethereum',
    usdt: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
    alchemy: 'eth-mainnet',
    decimals: 6,
    confirmations: 12,
    minTopup: '20',
    pollSeconds: 12,
    minBlockMs: 6000,
    explorerTx: 'https://etherscan.io/tx/',
  },
  arbitrum: {
    viemChain: arbitrum,
    name: 'Arbitrum One',
    usdt: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9',
    alchemy: 'arb-mainnet',
    decimals: 6,
    confirmations: 60,
    minTopup: '10',
    pollSeconds: 5,
    minBlockMs: 100,
    explorerTx: 'https://arbiscan.io/tx/',
  },
  optimism: {
    viemChain: optimism,
    name: 'Optimism',
    usdt: '0x94b008aA00579c1307B0EF2c499aD98a8ce58e58',
    alchemy: 'opt-mainnet',
    decimals: 6,
    confirmations: 15,
    minTopup: '10',
    pollSeconds: 5,
    minBlockMs: 500,
    explorerTx: 'https://optimistic.etherscan.io/tx/',
  },
  polygon: {
    viemChain: polygon,
    name: 'Polygon',
    usdt: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F',
    alchemy: 'polygon-mainnet',
    decimals: 6,
    confirmations: 64,
    minTopup: '10',
    pollSeconds: 5,
    minBlockMs: 500,
    explorerTx: 'https://polygonscan.com/tx/',
  },
  bsc: {
    viemChain: bsc,
    name: 'BNB Smart Chain',
    usdt: '0x55d398326f99059fF775485246999027B3197955',
    alchemy: 'bnb-mainnet',
    // BSC USDT is the odd one out: 18 decimals, not 6.
    decimals: 18,
    confirmations: 20,
    minTopup: '10',
    pollSeconds: 5,
    minBlockMs: 100,
    explorerTx: 'https://bscscan.com/tx/',
  },
  // Local anvil node for development and tests; USDT_ADDRESS_LOCAL is required.
  local: {
    viemChain: foundry,
    name: 'Local (anvil)',
    decimals: 6,
    confirmations: 2,
    minTopup: '10',
    pollSeconds: 1,
    minBlockMs: 0,
    explorerTx: '',
  },
}

export interface ChainConfig {
  key: string
  name: string
  viemChain: Chain
  usdt: Address
  decimals: number
  confirmations: bigint
  minTopup: string
  minTopupRaw: bigint
  pollMs: number
  logRange: bigint
  minBlockMs: number
  multicall3: Address
  /** Whether the RPC answers balance reads at past blocks; without them, changes are found by scanning logs. */
  historicalReads: boolean
  rpcUrls: string[]
  /** Whether ALCHEMY_API_KEY can serve this chain, so a missing URL can say what to set. */
  alchemy: boolean
  maxGasPriceWei?: bigint
  explorerTx: string
}

export interface Config {
  databaseUrl: string
  port: number
  /** Origin of the checkout page; without it, checkout links follow the request that asked for them. */
  publicBaseUrl?: string
  apiKey?: string
  webhookUrl?: string
  webhookSecret?: string
  factory: Address
  /**
   * The wallet the factory was made for, when it is given: the factory's
   * address follows from it, and the sweeper can deploy the factory itself.
   * It stays the original wallet after a handover (proposeDestination).
   */
  destination?: Address
  implementation: Address
  chains: ChainConfig[]
  sweeperPrivateKey?: Hex
  sweepIntervalMs: number
  sweepBatchSize: number
  /** Gas set aside for each address a sweep flushes, on top of the node's estimate. */
  sweepFlushGas: bigint
  /** How long a new invoice's address is live. */
  invoiceTtlSeconds: number
  /** How long after expiry a payment is still looked for and credited. */
  lateWindowSeconds: number
  /** How often addresses inside that window are read. */
  latePassMs: number
  /** Addresses per Multicall3 call. */
  multicallBatch: number
}

type Env = Record<string, string | undefined>

function required(env: Env, name: string): string {
  const value = env[name]
  if (!value) throw new Error(`Missing required environment variable ${name}`)
  return value
}

function address(env: Env, name: string): Address {
  const value = required(env, name)
  if (!isAddress(value)) throw new Error(`${name} is not a valid address`)
  return getAddress(value)
}

function positiveInt(env: Env, name: string, fallback: number, { zero = false } = {}): number {
  const raw = env[name]
  if (!raw) return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < (zero ? 0 : 1)) {
    throw new Error(`${name} must be a ${zero ? 'non-negative' : 'positive'} integer`)
  }
  return value
}

function boolean(env: Env, name: string, fallback: boolean): boolean {
  const raw = env[name]?.toLowerCase()
  if (!raw) return fallback
  if (raw === 'true' || raw === '1') return true
  if (raw === 'false' || raw === '0') return false
  throw new Error(`${name} must be true or false`)
}

/** `NAME_<CHAIN>` if that is set, else the chain-wide `NAME`, so one line can tune every chain. */
function perChain(env: Env, name: string, suffix: string): string {
  return env[`${name}_${suffix}`] ? `${name}_${suffix}` : name
}

/**
 * ALCHEMY_API_KEY, which ends up in a URL path, so it is checked; the error
 * names the variable and never its value.
 */
function alchemyKey(env: Env): string | undefined {
  const key = env.ALCHEMY_API_KEY
  if (key && !/^[A-Za-z0-9_-]+$/.test(key)) throw new Error('ALCHEMY_API_KEY must be letters, digits, - and _ only')
  return key || undefined
}

/** RPC_URLS_<CHAIN> if it is set, else the chain's Alchemy endpoint for the key. */
function rpcUrlsOf(env: Env, suffix: string, alchemy: string | undefined, key: string | undefined): string[] {
  const urls = (env[`RPC_URLS_${suffix}`] ?? '').split(',').map((url) => url.trim()).filter(Boolean)
  if (urls.length > 0 || !key || !alchemy) return urls
  return [`https://${alchemy}.g.alchemy.com/v2/${key}`]
}

function loadChain(env: Env, key: string, alchemy: string | undefined): ChainConfig {
  const defaults = CHAIN_DEFAULTS[key]
  if (!defaults) {
    throw new Error(`Unknown chain "${key}". Known: ${Object.keys(CHAIN_DEFAULTS).join(', ')}`)
  }
  const suffix = key.toUpperCase()
  const minTopup = env[`MIN_TOPUP_${suffix}`] ?? defaults.minTopup
  const maxGasPrice = env[`MAX_GAS_PRICE_GWEI_${suffix}`]
  return {
    key,
    name: defaults.name,
    viemChain: defaults.viemChain,
    usdt: defaults.usdt ?? address(env, `USDT_ADDRESS_${suffix}`),
    decimals: defaults.decimals,
    confirmations: BigInt(positiveInt(env, `CONFIRMATIONS_${suffix}`, defaults.confirmations)),
    minTopup,
    minTopupRaw: parseUnits(minTopup, defaults.decimals),
    pollMs: positiveInt(env, perChain(env, 'POLL_SECONDS', suffix), defaults.pollSeconds) * 1000,
    // Ten blocks is the widest getLogs range free RPC plans allow (Alchemy's, for one).
    logRange: BigInt(positiveInt(env, perChain(env, 'LOG_RANGE', suffix), 10)),
    minBlockMs: positiveInt(env, perChain(env, 'MIN_BLOCK_MS', suffix), defaults.minBlockMs, { zero: true }),
    multicall3: env[perChain(env, 'MULTICALL3_ADDRESS', suffix)]
      ? address(env, perChain(env, 'MULTICALL3_ADDRESS', suffix))
      : MULTICALL3,
    historicalReads: boolean(env, perChain(env, 'HISTORICAL_READS', suffix), true),
    rpcUrls: rpcUrlsOf(env, suffix, defaults.alchemy, alchemy),
    alchemy: defaults.alchemy !== undefined,
    maxGasPriceWei: maxGasPrice ? parseGwei(maxGasPrice) : undefined,
    explorerTx: defaults.explorerTx,
  }
}

/**
 * DESTINATION_ADDRESS, from which the factory's address follows, or failing
 * that the address of a factory deployed some other way. The destination is
 * the one setting a typo in cannot be undone, so it must carry its checksum.
 */
function factoryOf(env: Env): { factory: Address; destination?: Address } {
  const destination = env.DESTINATION_ADDRESS
  if (!destination) {
    if (!env.FORWARDER_FACTORY_ADDRESS) {
      throw new Error('Missing required environment variable DESTINATION_ADDRESS, the wallet payments are swept to')
    }
    return { factory: address(env, 'FORWARDER_FACTORY_ADDRESS') }
  }
  if (!isAddress(destination) || destination !== getAddress(destination)) {
    throw new Error('DESTINATION_ADDRESS must be a checksummed address, copied as your wallet shows it')
  }
  if (destination === zeroAddress) throw new Error('DESTINATION_ADDRESS cannot be the zero address')
  const factory = factoryAddress(destination)
  if (env.FORWARDER_FACTORY_ADDRESS && address(env, 'FORWARDER_FACTORY_ADDRESS') !== factory) {
    throw new Error(`FORWARDER_FACTORY_ADDRESS is not the factory for DESTINATION_ADDRESS, which is ${factory}; leave it unset`)
  }
  return { factory, destination }
}

export function loadConfig(env: Env = process.env): Config {
  const { factory, destination } = factoryOf(env)
  const chainKeys = required(env, 'CHAINS_ENABLED').split(',').map((key) => key.trim().toLowerCase()).filter(Boolean)
  const alchemy = alchemyKey(env)
  const sweeperKey = env.SWEEPER_PRIVATE_KEY
  if (sweeperKey && !/^0x[0-9a-fA-F]{64}$/.test(sweeperKey)) {
    throw new Error('SWEEPER_PRIVATE_KEY must be a 0x-prefixed 32-byte hex string')
  }
  return {
    databaseUrl: required(env, 'DATABASE_URL'),
    port: positiveInt(env, 'PORT', 8080),
    publicBaseUrl: env.PUBLIC_BASE_URL?.replace(/\/+$/, '') || undefined,
    apiKey: env.API_KEY,
    webhookUrl: env.WEBHOOK_URL,
    webhookSecret: env.WEBHOOK_SECRET,
    factory,
    destination,
    implementation: implementationAddress(factory),
    chains: chainKeys.map((key) => loadChain(env, key, alchemy)),
    sweeperPrivateKey: sweeperKey as Hex | undefined,
    sweepIntervalMs: positiveInt(env, 'SWEEP_INTERVAL_SECONDS', 3600) * 1000,
    sweepBatchSize: positiveInt(env, 'SWEEP_BATCH_SIZE', 50),
    sweepFlushGas: BigInt(positiveInt(env, 'SWEEP_FLUSH_GAS', 150_000)),
    invoiceTtlSeconds: positiveInt(env, 'INVOICE_TTL_SECONDS', 600),
    lateWindowSeconds: positiveInt(env, 'LATE_PAYMENT_HOURS', 24, { zero: true }) * 3600,
    latePassMs: positiveInt(env, 'LATE_PASS_SECONDS', 3600) * 1000,
    multicallBatch: positiveInt(env, 'MULTICALL_BATCH', 500),
  }
}
