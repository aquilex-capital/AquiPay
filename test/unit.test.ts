// Tests that need neither a chain nor a database.
import { concatHex, getAddress, getContractAddress, keccak256, pad, parseGwei, slice, toHex, zeroAddress, type Hex } from 'viem'
import { pino } from 'pino'
import { createPublicClient, fallback, http } from 'viem'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderCheckout, renderNotFound } from '../src/api/checkout.ts'
import { isRole, loop } from '../src/app.ts'
import { FACTORY_BYTECODE } from '../src/bytecode.ts'
import { loadConfig, MULTICALL3 } from '../src/config.ts'
import { rpcTransport, type Context } from '../src/context.ts'
import { scrubRpcUrls } from '../src/redact.ts'
import { signPayload, verifySignature } from '../src/dispatcher.ts'
import {
  CREATE2_DEPLOYER,
  factoryAddress,
  factoryDeployData,
  forwarderAddress,
  implementationAddress,
  invoiceSalt,
} from '../src/forwarder.ts'
import { fullSweepGas, TX_GAS_CAP } from '../src/sweeper.ts'
import { trimAmount } from '../src/watcher.ts'

// The factory for this destination, as the deploy script makes it.
const DESTINATION = getAddress('0x00000000000000000000000000000000000d3571')
const FACTORY = '0x8b12bEfA9826d5c2295256d1DB89c4b36ED3E90d'
const BASE_ENV = {
  DATABASE_URL: 'postgres://localhost/aquipay',
  FORWARDER_FACTORY_ADDRESS: FACTORY,
  CHAINS_ENABLED: 'arbitrum',
}

describe('loadConfig', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('applies defaults', () => {
    const config = loadConfig(BASE_ENV)
    expect(config).toMatchObject({
      port: 8080,
      publicBaseUrl: undefined,
      sweepIntervalMs: 3_600_000,
      sweepBatchSize: 50,
      sweepFlushGas: 150_000n,
      apiKey: undefined,
      sweeperPrivateKey: undefined,
      invoiceTtlSeconds: 600,
      lateWindowSeconds: 24 * 3600,
      latePassMs: 3_600_000,
      multicallBatch: 500,
    })
    expect(config.implementation).toBe(implementationAddress(FACTORY))
    expect(config.chains).toHaveLength(1)
    expect(config.chains[0]).toMatchObject({
      key: 'arbitrum',
      name: 'Arbitrum One',
      usdt: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9',
      decimals: 6,
      confirmations: 60n,
      minTopup: '10',
      minTopupRaw: 10_000_000n,
      pollMs: 5000,
      // What a free RPC plan allows per getLogs.
      logRange: 10n,
      minBlockMs: 100,
      multicall3: MULTICALL3,
      historicalReads: true,
      rpcUrls: [],
      alchemy: true,
      maxGasPriceWei: undefined,
    })
    expect(loadConfig({ ...BASE_ENV, PUBLIC_BASE_URL: '' }).publicBaseUrl).toBeUndefined()
  })

  it('serves every real chain from one Alchemy key', () => {
    const config = loadConfig({ ...BASE_ENV, CHAINS_ENABLED: 'ethereum,arbitrum,optimism,polygon,bsc', ALCHEMY_API_KEY: 'k3y_-AZ09' })
    expect(config.chains.map((chain) => chain.rpcUrls)).toEqual([
      ['https://eth-mainnet.g.alchemy.com/v2/k3y_-AZ09'],
      ['https://arb-mainnet.g.alchemy.com/v2/k3y_-AZ09'],
      ['https://opt-mainnet.g.alchemy.com/v2/k3y_-AZ09'],
      ['https://polygon-mainnet.g.alchemy.com/v2/k3y_-AZ09'],
      ['https://bnb-mainnet.g.alchemy.com/v2/k3y_-AZ09'],
    ])
  })

  it('lets RPC_URLS_<CHAIN> replace Alchemy for one chain', () => {
    const [arbitrum, bsc] = loadConfig({
      ...BASE_ENV,
      CHAINS_ENABLED: 'arbitrum,bsc',
      ALCHEMY_API_KEY: 'key',
      RPC_URLS_BSC: 'https://bsc.example',
    }).chains
    expect(arbitrum!.rpcUrls).toEqual(['https://arb-mainnet.g.alchemy.com/v2/key'])
    expect(bsc!.rpcUrls).toEqual(['https://bsc.example'])
  })

  it('gives the local chain no Alchemy URL', () => {
    const usdt = '0x2279B7A0a67DB372996a5FaB50D91eAA73d2eBe6'
    const [local] = loadConfig({ ...BASE_ENV, CHAINS_ENABLED: 'local', USDT_ADDRESS_LOCAL: usdt, ALCHEMY_API_KEY: 'key' }).chains
    expect(local).toMatchObject({ rpcUrls: [], alchemy: false })
  })

  it('refuses a malformed Alchemy key without repeating it', () => {
    const key = 'leaky/../key?x=1'
    let message = ''
    try {
      loadConfig({ ...BASE_ENV, ALCHEMY_API_KEY: key })
    } catch (err) {
      message = (err as Error).message
    }
    expect(message).toBe('ALCHEMY_API_KEY must be letters, digits, - and _ only')
    expect(message).not.toContain(key)
    // Checked even where no chain would use it, so a later change of chains cannot surface it.
    expect(() => loadConfig({ ...BASE_ENV, RPC_URLS_ARBITRUM: 'https://a.example', ALCHEMY_API_KEY: key })).toThrow('ALCHEMY_API_KEY')
  })

  it('no longer reads CHAINS', () => {
    const { CHAINS_ENABLED: _, ...env } = BASE_ENV
    expect(() => loadConfig({ ...env, CHAINS: 'arbitrum' })).toThrow('Missing required environment variable CHAINS_ENABLED')
  })

  it('tunes every chain with one setting and one chain with its own', () => {
    const config = loadConfig({
      ...BASE_ENV,
      CHAINS_ENABLED: 'arbitrum,bsc',
      POLL_SECONDS: '30',
      POLL_SECONDS_BSC: '9',
      LOG_RANGE: '500',
      LOG_RANGE_ARBITRUM: '2000',
      HISTORICAL_READS: 'false',
      HISTORICAL_READS_BSC: 'TRUE',
    })
    const [arbitrum, bsc] = config.chains
    expect(arbitrum).toMatchObject({ pollMs: 30_000, logRange: 2000n, historicalReads: false })
    expect(bsc).toMatchObject({ pollMs: 9000, logRange: 500n, historicalReads: true })
    expect(loadConfig({ ...BASE_ENV, HISTORICAL_READS: '0' }).chains[0]!.historicalReads).toBe(false)
    expect(loadConfig({ ...BASE_ENV, HISTORICAL_READS: '1' }).chains[0]!.historicalReads).toBe(true)
  })

  it('takes the expiry, late-payment and multicall settings', () => {
    const multicall = '0x5FbDB2315678afecb367f032d93F642f64180aa3'
    const config = loadConfig({
      ...BASE_ENV,
      INVOICE_TTL_SECONDS: '900',
      LATE_PAYMENT_HOURS: '0',
      LATE_PASS_SECONDS: '120',
      MULTICALL_BATCH: '50',
      MIN_BLOCK_MS_ARBITRUM: '0',
      MULTICALL3_ADDRESS_ARBITRUM: multicall.toLowerCase(),
    })
    expect(config).toMatchObject({ invoiceTtlSeconds: 900, lateWindowSeconds: 0, latePassMs: 120_000, multicallBatch: 50 })
    expect(config.chains[0]).toMatchObject({ minBlockMs: 0, multicall3: multicall })

    // Each also has a form for every chain, which the chain's own overrides.
    const [arbitrum, bsc] = loadConfig({
      ...BASE_ENV,
      CHAINS_ENABLED: 'arbitrum,bsc',
      MIN_BLOCK_MS: '200',
      MIN_BLOCK_MS_BSC: '50',
      MULTICALL3_ADDRESS: multicall,
    }).chains
    expect(arbitrum).toMatchObject({ minBlockMs: 200, multicall3: multicall })
    expect(bsc).toMatchObject({ minBlockMs: 50, multicall3: multicall })
  })

  it('polls Ethereum less often than the faster chains', () => {
    const config = loadConfig({ ...BASE_ENV, CHAINS_ENABLED: 'ethereum,optimism,polygon,bsc' })
    expect(config.chains.map((chain) => [chain.key, chain.pollMs, chain.minBlockMs])).toEqual([
      ['ethereum', 12_000, 6000],
      ['optimism', 5000, 500],
      ['polygon', 5000, 500],
      ['bsc', 5000, 100],
    ])
  })

  it('reads process.env when called without arguments', () => {
    for (const [name, value] of Object.entries(BASE_ENV)) vi.stubEnv(name, value)
    vi.stubEnv('PORT', '9090')
    expect(loadConfig().port).toBe(9090)
  })

  it('pins each chain to its own USDT contract, decimals and minimum', () => {
    const config = loadConfig({ ...BASE_ENV, CHAINS_ENABLED: ' Ethereum, arbitrum ,optimism,polygon,bsc,' })
    const byKey = Object.fromEntries(config.chains.map((chain) => [chain.key, chain]))
    expect(Object.keys(byKey)).toEqual(['ethereum', 'arbitrum', 'optimism', 'polygon', 'bsc'])
    expect(byKey.ethereum).toMatchObject({ usdt: '0xdAC17F958D2ee523a2206206994597C13D831ec7', minTopup: '20', minTopupRaw: 20_000_000n })
    expect(byKey.optimism!.usdt).toBe('0x94b008aA00579c1307B0EF2c499aD98a8ce58e58')
    expect(byKey.polygon!.usdt).toBe('0xc2132D05D31c914a87C6611C10748AEb04B58e8F')
    // BSC USDT has 18 decimals, so its 10 USDT minimum is a much larger raw number.
    expect(byKey.bsc).toMatchObject({
      usdt: '0x55d398326f99059fF775485246999027B3197955',
      decimals: 18,
      minTopupRaw: 10n * 10n ** 18n,
    })
    expect(new Set(config.chains.map((chain) => chain.viemChain.id))).toEqual(new Set([1, 42161, 10, 137, 56]))
  })

  it('applies per-chain overrides and optional settings', () => {
    const config = loadConfig({
      ...BASE_ENV,
      PORT: '9000',
      PUBLIC_BASE_URL: 'https://pay.example.com//',
      API_KEY: 'key',
      WEBHOOK_URL: 'https://app.example.com/hook',
      WEBHOOK_SECRET: 'secret',
      MIN_TOPUP_ARBITRUM: '2.5',
      CONFIRMATIONS_ARBITRUM: '7',
      LOG_RANGE_ARBITRUM: '250',
      MAX_GAS_PRICE_GWEI_ARBITRUM: '0.5',
      RPC_URLS_ARBITRUM: ' https://a.example , ,https://b.example',
      SWEEPER_PRIVATE_KEY: `0x${'ab'.repeat(32)}`,
      SWEEP_INTERVAL_SECONDS: '60',
      SWEEP_BATCH_SIZE: '5',
      SWEEP_FLUSH_GAS: '90000',
    })
    expect(config).toMatchObject({
      port: 9000,
      publicBaseUrl: 'https://pay.example.com',
      apiKey: 'key',
      webhookUrl: 'https://app.example.com/hook',
      webhookSecret: 'secret',
      sweeperPrivateKey: `0x${'ab'.repeat(32)}`,
      sweepIntervalMs: 60_000,
      sweepBatchSize: 5,
      sweepFlushGas: 90_000n,
    })
    expect(config.chains[0]).toMatchObject({
      minTopup: '2.5',
      minTopupRaw: 2_500_000n,
      confirmations: 7n,
      logRange: 250n,
      maxGasPriceWei: parseGwei('0.5'),
      rpcUrls: ['https://a.example', 'https://b.example'],
    })
  })

  it('takes the local chain USDT address from the environment', () => {
    const usdt = '0x2279B7A0a67DB372996a5FaB50D91eAA73d2eBe6'
    const config = loadConfig({ ...BASE_ENV, CHAINS_ENABLED: 'local', USDT_ADDRESS_LOCAL: usdt.toLowerCase() })
    expect(config.chains[0]).toMatchObject({ key: 'local', usdt, confirmations: 2n, pollMs: 1000, minBlockMs: 0 })
    expect(() => loadConfig({ ...BASE_ENV, CHAINS_ENABLED: 'local' })).toThrow('USDT_ADDRESS_LOCAL')
  })

  it.each([
    [{ DATABASE_URL: undefined }, 'Missing required environment variable DATABASE_URL'],
    [{ CHAINS_ENABLED: undefined }, 'Missing required environment variable CHAINS_ENABLED'],
    [{ FORWARDER_FACTORY_ADDRESS: undefined }, 'Missing required environment variable DESTINATION_ADDRESS'],
    [{ FORWARDER_FACTORY_ADDRESS: '0x1234' }, 'FORWARDER_FACTORY_ADDRESS is not a valid address'],
    [{ CHAINS_ENABLED: 'arbitrum,tron' }, 'Unknown chain "tron"'],
    [{ PORT: '0' }, 'PORT must be a positive integer'],
    [{ PORT: 'http' }, 'PORT must be a positive integer'],
    [{ CONFIRMATIONS_ARBITRUM: '1.5' }, 'CONFIRMATIONS_ARBITRUM must be a positive integer'],
    [{ SWEEPER_PRIVATE_KEY: 'not-a-key' }, 'SWEEPER_PRIVATE_KEY must be'],
    [{ INVOICE_TTL_SECONDS: '0' }, 'INVOICE_TTL_SECONDS must be a positive integer'],
    [{ LATE_PAYMENT_HOURS: '-1' }, 'LATE_PAYMENT_HOURS must be a non-negative integer'],
    [{ LATE_PASS_SECONDS: '0' }, 'LATE_PASS_SECONDS must be a positive integer'],
    [{ MULTICALL_BATCH: '0' }, 'MULTICALL_BATCH must be a positive integer'],
    [{ POLL_SECONDS: '0.5' }, 'POLL_SECONDS must be a positive integer'],
    [{ POLL_SECONDS_ARBITRUM: 'soon' }, 'POLL_SECONDS_ARBITRUM must be a positive integer'],
    [{ LOG_RANGE: '0' }, 'LOG_RANGE must be a positive integer'],
    [{ MIN_BLOCK_MS_ARBITRUM: '-5' }, 'MIN_BLOCK_MS_ARBITRUM must be a non-negative integer'],
    [{ HISTORICAL_READS_ARBITRUM: 'sometimes' }, 'HISTORICAL_READS_ARBITRUM must be true or false'],
    [{ MULTICALL3_ADDRESS_ARBITRUM: '0x12' }, 'MULTICALL3_ADDRESS_ARBITRUM is not a valid address'],
    [{ SWEEPER_PRIVATE_KEY: '0xabcd' }, 'SWEEPER_PRIVATE_KEY must be'],
  ])('rejects %j', (override, message) => {
    expect(() => loadConfig({ ...BASE_ENV, ...override })).toThrow(message)
  })

  describe('DESTINATION_ADDRESS', () => {
    const env = { DATABASE_URL: BASE_ENV.DATABASE_URL, CHAINS_ENABLED: 'arbitrum', DESTINATION_ADDRESS: DESTINATION }

    it('is all it takes: the factory address follows from it', () => {
      const config = loadConfig(env)
      expect(config).toMatchObject({ destination: DESTINATION, factory: FACTORY, implementation: implementationAddress(FACTORY) })
      // A factory deployed some other way has no destination to deploy for.
      expect(loadConfig(BASE_ENV).destination).toBeUndefined()
    })

    it('accepts FORWARDER_FACTORY_ADDRESS alongside it only when the two agree', () => {
      expect(loadConfig({ ...env, FORWARDER_FACTORY_ADDRESS: FACTORY.toLowerCase() }).factory).toBe(FACTORY)
      expect(() => loadConfig({ ...env, FORWARDER_FACTORY_ADDRESS: '0x5FbDB2315678afecb367f032d93F642f64180aa3' })).toThrow(
        `FORWARDER_FACTORY_ADDRESS is not the factory for DESTINATION_ADDRESS, which is ${FACTORY}`,
      )
    })

    // One whose checksum has letters in both cases.
    const wallet = '0x90F79bf6EB2c4f870365E785982E1f101E93b906'

    it.each([
      ['without its checksum', wallet.toLowerCase()],
      ['with a wrong checksum', wallet.replace('F79', 'f79')],
      ['with a typo', wallet.replace('b906', 'b907')],
      ['cut short', wallet.slice(0, -1)],
      ['not an address at all', 'my-wallet'],
    ])('is refused %s, as a typo there sends every payment astray', (_name, value) => {
      expect(loadConfig({ ...env, DESTINATION_ADDRESS: wallet }).destination).toBe(wallet)
      expect(() => loadConfig({ ...env, DESTINATION_ADDRESS: value })).toThrow('DESTINATION_ADDRESS must be a checksummed address')
    })

    it('is refused as the zero address', () => {
      expect(() => loadConfig({ ...env, DESTINATION_ADDRESS: zeroAddress })).toThrow('cannot be the zero address')
    })
  })
})

describe('forwarder addresses', () => {
  it('puts the factory where contracts/script/Deploy.s.sol puts it, the same on every chain', () => {
    // As `forge script contracts/script/Deploy.s.sol` prints it for this destination.
    expect(factoryAddress(DESTINATION)).toBe(FACTORY)
    expect(factoryAddress(getAddress('0x00000000000000000000000000000000000d3572'))).not.toBe(FACTORY)
  })

  it('deploys the factory as the CREATE2 deployer expects: the salt, then the code and its argument', () => {
    const data = factoryDeployData(DESTINATION)
    expect(slice(data, 0, 32)).toBe(keccak256(toHex('aquipay.forwarder-factory.v1')))
    expect(slice(data, 32)).toBe(concatHex([FACTORY_BYTECODE, pad(DESTINATION.toLowerCase() as Hex)]))
    expect(getContractAddress({ opcode: 'CREATE2', from: CREATE2_DEPLOYER, salt: slice(data, 0, 32), bytecode: slice(data, 32) })).toBe(
      FACTORY,
    )
  })

  it('derives the implementation the factory creates with nonce 1', () => {
    // Values printed by the deploy script on a local chain.
    expect(implementationAddress(FACTORY)).toBe('0x4365848ad572dE7Ce47bE4EfEDa4619879608F3b')
  })

  it('is deterministic per invoice and distinct across invoices', () => {
    const implementation = implementationAddress(FACTORY)
    const a = forwarderAddress(FACTORY, implementation, invoiceSalt('invoice-a'))
    expect(forwarderAddress(FACTORY, implementation, invoiceSalt('invoice-a'))).toBe(a)
    expect(forwarderAddress(FACTORY, implementation, invoiceSalt('invoice-b'))).not.toBe(a)
    expect(invoiceSalt('invoice-a')).toMatch(/^0x[0-9a-f]{64}$/)
  })
})

describe('fullSweepGas', () => {
  it('allows each address of a full batch its estimate and its flush gas on top', () => {
    const config = loadConfig({ ...BASE_ENV, SWEEP_BATCH_SIZE: '3', SWEEP_FLUSH_GAS: '150000' })
    // 50,000 around the flushes, 100,000 for each one's estimate, and its 150,000.
    expect(fullSweepGas(config)).toBe(50_000n + 3n * (100_000n + 150_000n))
  })

  it('is held to the most gas one transaction may ask for, as the sweep is', () => {
    expect(fullSweepGas(loadConfig({ ...BASE_ENV, SWEEP_FLUSH_GAS: String(TX_GAS_CAP) }))).toBe(TX_GAS_CAP)
  })
})

describe('webhook signatures', () => {
  const secret = 'whsec'
  const body = '{"id":"evt-1"}'
  const now = () => Math.floor(Date.now() / 1000)

  it('produces a t/v1 header', () => {
    expect(signPayload(secret, body, 1_700_000_000)).toMatch(/^t=1700000000,v1=[0-9a-f]{64}$/)
  })

  it('accepts a fresh signature over the exact body', () => {
    expect(verifySignature(secret, body, signPayload(secret, body, now()))).toBe(true)
  })

  it('rejects a wrong secret, a changed body and a truncated digest', () => {
    const header = signPayload(secret, body, now())
    expect(verifySignature('other', body, header)).toBe(false)
    expect(verifySignature(secret, `${body} `, header)).toBe(false)
    expect(verifySignature(secret, body, header.slice(0, -2))).toBe(false)
  })

  it('rejects signatures outside the tolerance window', () => {
    expect(verifySignature(secret, body, signPayload(secret, body, now() - 301))).toBe(false)
    expect(verifySignature(secret, body, signPayload(secret, body, now() + 301))).toBe(false)
    expect(verifySignature(secret, body, signPayload(secret, body, now() - 301), 600)).toBe(true)
  })

  it.each(['', 'garbage', 't=abc,v1=00', `t=${Math.floor(Date.now() / 1000)}`, 'v1=00'])(
    'rejects the malformed header %j',
    (header) => {
      expect(verifySignature(secret, body, header)).toBe(false)
    },
  )
})

describe('trimAmount', () => {
  it.each([
    ['25.500000000000000000', '25.5'],
    ['17.000000', '17'],
    ['0.000001', '0.000001'],
    ['100', '100'],
    ['10.010', '10.01'],
  ])('%s -> %s', (input, expected) => {
    expect(trimAmount(input)).toBe(expected)
  })
})

describe('checkout page', () => {
  const view = {
    invoiceId: 'e01ae86c-9266-4bf7-b1ee-7a503f92de66',
    address: '0xf3ed68Da02C53c64c4cf880D254A8442d4535638',
    secondsLeft: 599,
    nonce: 'nonce-123',
    networks: [
      { key: 'arbitrum', name: 'Arbitrum One', minAmount: '10', explorerTx: 'https://arbiscan.io/tx/' },
      { key: 'ethereum', name: 'Ethereum', minAmount: '20', explorerTx: 'https://etherscan.io/tx/' },
    ],
  }

  it('shows the address in ten groups with the first and last emphasised', async () => {
    const html = await renderCheckout(view)
    const groups = [...html.matchAll(/<span(?: class="edge")?>([0-9a-fA-F]{4})<\/span>/g)].map((m) => m[1])
    expect(groups).toHaveLength(10)
    expect(`0x${groups.join('')}`).toBe(view.address)
    expect(html).toContain('<span class="edge">f3ed</span>')
    expect(html).toContain('<span class="edge">5638</span>')
    expect(html.match(/class="edge"/g)).toHaveLength(2)
    expect(html).toContain('starts with 0xf3ed and ends with 5638')
  })

  it('lists every network and preselects the first', async () => {
    const html = await renderCheckout(view)
    expect(html).toContain('value="arbitrum" checked')
    expect(html).toContain('value="ethereum">')
    expect(html).toContain('20 USDT minimum')
    expect(html.match(/ checked/g)).toHaveLength(1)
  })

  it('embeds a QR code and nonces every inline style and script', async () => {
    const html = await renderCheckout(view)
    expect(html).toContain('src="data:image/png;base64,')
    expect(html).toContain('<style nonce="nonce-123">')
    expect(html).toContain('<script nonce="nonce-123">')
  })

  it('escapes network names in markup and in the embedded JSON', async () => {
    const html = await renderCheckout({
      ...view,
      networks: [{ key: 'x"y', name: `<script>alert('1')</script> & co`, minAmount: '10', explorerTx: '' }],
    })
    expect(html).not.toContain("<script>alert('1')")
    expect(html).toContain('&lt;script&gt;alert(&#39;1&#39;)&lt;/script&gt; &amp; co')
    expect(html).toContain('value="x&quot;y"')
    expect(html).toContain('\\u003cscript>alert')
  })

  it("says how long the address is live, and counts down from the server's figure", async () => {
    const html = await renderCheckout(view)
    expect(html).toContain('<span class="clock" id="clock" role="timer">9:59</span> more')
    expect(html).toContain('"secondsLeft":599')
    // The expired notice is on the page, hidden until the clock runs out.
    expect(html).toMatch(/<section class="card" id="expired" hidden>/)
  })

  it('leaves the address and its QR code off the page once it has expired', async () => {
    const html = await renderCheckout({ ...view, secondsLeft: 0 })
    expect(html).toContain("This address has expired. Don't send to it.")
    expect(html).toMatch(/<section class="card" id="expired">/)
    expect(html).not.toContain('id="live"')
    expect(html).not.toContain('aria-label="0xf3ed')
    expect(html).not.toContain('data:image/png')
    expect(html).not.toContain('id="copy"')
    // Payments that were sent in time still show.
    expect(html).toContain('id="payments"')
  })

  it('renders the not-found page without a script', () => {
    const html = renderNotFound('nonce-456')
    expect(html).toContain("This top-up link doesn't work")
    expect(html).toContain("<title>Top-up link doesn&#39;t work</title>")
    expect(html).not.toContain('<script')
  })
})

describe('roles and loops', () => {
  it('recognises valid roles only', () => {
    expect(isRole('watcher')).toBe(true)
    expect(isRole('check')).toBe(true)
    expect(isRole('all')).toBe(true)
    expect(isRole('nope')).toBe(false)
  })

  it('logs a failed pass and keeps going until aborted', async () => {
    const errors: object[] = []
    const ctx = { log: { info() {}, warn() {}, error: (obj: object) => errors.push(obj) } } as unknown as Context
    const shutdown = new AbortController()
    let passes = 0
    await loop(ctx, 'flaky', 1, shutdown.signal, async () => {
      passes += 1
      if (passes === 1) throw new Error('boom')
      if (passes === 3) shutdown.abort()
    })
    expect(passes).toBe(3)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatchObject({ loop: 'flaky', err: new Error('boom') })
  })

  it('does not run at all when already aborted', async () => {
    let passes = 0
    await loop({} as Context, 'idle', 1, AbortSignal.abort(), async () => void (passes += 1))
    expect(passes).toBe(0)
  })
})

describe('rpcTransport', () => {
  it('refuses to build a client for a chain with no RPC URLs', () => {
    const [chain] = loadConfig(BASE_ENV).chains
    expect(() => rpcTransport(chain!)).toThrow('set ALCHEMY_API_KEY, or RPC_URLS_ARBITRUM')
  })
})

describe('scrubRpcUrls', () => {
  const SECRET = 'alchemy-key-do-not-leak'

  /** What a pino logger with the hook writes for `fields`. */
  function logged(rpcUrls: string[], fields: object): string {
    const lines: string[] = []
    const log = pino({ hooks: { streamWrite: scrubRpcUrls(rpcUrls) } }, { write: (line: string) => void lines.push(line) })
    log.error(fields, 'pass failed')
    return lines.join('')
  }

  it('keeps the key in a failing RPC call out of the logs', async () => {
    const url = `http://127.0.0.1:1/v2/${SECRET}`
    const client = createPublicClient({ transport: fallback([http(url, { timeout: 2000 })]) })
    const err = await client.getBlockNumber().catch((error: unknown) => error)
    // viem puts the whole URL in the error, so without the hook the key is logged.
    expect(logged([], { err })).toContain(SECRET)
    const line = logged([url], { err })
    expect(line).not.toContain(SECRET)
    expect(line).toContain('http://127.0.0.1:1…')
  })

  it('scrubs the Alchemy URLs loadConfig builds', () => {
    const { chains } = loadConfig({ ...BASE_ENV, CHAINS_ENABLED: 'arbitrum,bsc', ALCHEMY_API_KEY: SECRET })
    const urls = chains.flatMap((chain) => chain.rpcUrls)
    const line = logged(urls, { err: new Error(`HTTP request failed.\n\nURL: ${urls[1]}`), url: urls[0] })
    expect(line).not.toContain(SECRET)
    expect(line).toContain('https://bnb-mainnet.g.alchemy.com…')
  })

  it('scrubs credentials, queries and URLs it cannot parse, and leaves bare origins alone', () => {
    const line = logged(['https://user:hunter2@rpc.example/', 'https://rpc.example/?apikey=s3cret', 'not a url', 'https://open.example'], {
      msg: 'https://user:hunter2@rpc.example/ https://rpc.example/?apikey=s3cret not a url https://open.example',
    })
    for (const secret of ['hunter2', 's3cret', 'not a url']) expect(line).not.toContain(secret)
    expect(line).toContain('https://open.example')
  })
})
