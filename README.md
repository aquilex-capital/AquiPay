# AquiPay

Self-hosted USDT payment gateway for Ethereum, Arbitrum, Optimism, Polygon
and BNB Smart Chain.

Your backend creates an invoice and gets a deposit address, live for ten
minutes. AquiPay waits for confirmations on each USDT payment to it, sends
your backend a signed webhook, and sweeps the money to your wallet.

It fits a free Alchemy plan: with no checkout open it makes no RPC calls, and
with any number open, two per chain per poll.

- **Deploy it:** [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md), or in one click:
  [![Deploy to Gagarin Cloud](https://my.gagarin.cloud/deploy/kawpijmu/badge.svg)](https://my.gagarin.cloud/deploy/kawpijmu)
- **Connect your backend:** [docs/INTEGRATION.md](docs/INTEGRATION.md)

## How it works

- **Invoice addresses are contracts.** Each one is the CREATE2 address of a
  small forwarder that can only send its balance to your wallet. It has no
  private key, and works on every chain.
- **The watcher** (one per chain) reads every live address's USDT balance in
  one Multicall3 call per poll. When a balance moves, it finds the transfers
  behind it, halving the block range until a search fits one `eth_getLogs`.
  It marks transfers `confirmed` once they are deep enough, and `orphaned`
  if a reorg drops them. It won't treat a balance as settled until the logs
  it found add up to the change, so a lagging node costs a retry, not a
  payment.
- **Expiry.** The watcher reads an address every poll while its invoice is
  live, then hourly for `LATE_PAYMENT_HOURS` (24) after it expires. It
  credits late payments within the hour. After that it stops reading the
  address; you return anything sent there by hand.
- **The dispatcher** delivers `topup.confirmed` webhooks from an outbox table,
  with retries and backoff.
- **The sweeper** calls `factory.sweep(...)` in batches, once the watcher is
  done with an address. It deploys the factory on its first sweep on each
  chain. Its key only pays gas.
- **The API** serves the merchant endpoints and the hosted checkout page.

One Docker image runs every role: `api | watcher | dispatcher | sweeper | migrate | check | all`.

Anyone can flush a forwarder. The watcher notices and keeps working, with one
gap: if someone flushes an expired address and it gets paid again inside the
late window, that payment reaches your wallet uncredited, and you return it
by hand.

### Rules

| Rule | Behaviour |
|---|---|
| Minimum | 10 USDT (20 on Ethereum), set with `MIN_TOPUP_<CHAIN>`. |
| Below minimum | Small transfers add up per invoice and chain, and AquiPay credits them together once they reach the minimum. Until then they show `credited: false` (`GET /v1/transfers?status=confirmed&credited=false`). The sweeper sweeps them anyway. |
| Repeat payments | Each time the uncredited total reaches the minimum, you get another top-up. |
| Expiry | Addresses stay live for `INVOICE_TTL_SECONDS` (600). AquiPay credits payments up to `LATE_PAYMENT_HOURS` (24) after expiry and ignores later ones. |
| Amount | Decimal strings in whole USDT (`"25.5"`). |

## Local development

Requires Node 24+ and Docker.

```sh
npm install
docker compose up -d               # Postgres and a local chain (anvil)
npm run contracts:build
cp .env.example .env
node scripts/dev-setup.ts >> .env  # mock USDT and Multicall3 on anvil; appends DESTINATION_ADDRESS and USDT_ADDRESS_LOCAL
npm run dev                        # every role in one process; applies migrations
npm run check                      # what is set up on-chain and what is left
```

After changing `contracts/src`, run `npm run contracts:embed`. The app
derives the factory's address from the bytecode in `src/bytecode.ts`, and the
tests fail until it matches the build.

```sh
npm run contracts:lint      # Solidity formatting and lints
npm run contracts:test      # Solidity unit tests
npm test                    # unit tests, and end-to-end tests against the local chain and database
npm run test:coverage       # the same; fails below 100% coverage of src/
npm run contracts:coverage  # Solidity coverage report
```

Coverage leaves out `src/main.ts`: the tests run it as a child process, where
in-process coverage can't see it.

CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs these on every
pull request: the `test` job runs everything above, with typecheck and the
coverage gate, and the `container` job builds the image, then migrates and
serves from it against Postgres. Branch protection on `main` requires both to
pass before a PR merges.

## API

Every `/v1/*` request needs `Authorization: Bearer $API_KEY`.
[docs/INTEGRATION.md](docs/INTEGRATION.md) covers fields, webhooks and
signatures.

| Endpoint | Purpose |
|---|---|
| `POST /v1/invoices` | Body `{"reference": "user-42", "metadata": {...}}`. Returns `id`, `address`, `checkout_url`, `expires_at`, `networks`. |
| `GET /v1/invoices/:id` | An invoice with its transfers. |
| `GET /v1/invoices?reference=` | Invoices for one of your references. |
| `GET /v1/transfers?chain=&status=&credited=` | Recent transfers, for reconciliation. |
| `GET /v1/status` | The setup check's report, per chain. |
| `GET /checkout/:id` | Public checkout page: QR code, network picker, countdown, live status. |

Webhooks carry `X-AquiPay-Signature: t=<unix>,v1=<hex>`, an HMAC-SHA256 of
`"<t>.<raw body>"` keyed with `WEBHOOK_SECRET`. `verifySignature` in
`src/dispatcher.ts` is a reference verifier.
