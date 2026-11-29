# Deploying AquiPay

You give AquiPay one wallet address. It deploys its own contracts, sweeps
every payment to that wallet, and tells you how much gas to send it. Your one
on-chain action is a gas transfer on each chain.

## You need

- Postgres 13 or later.
- An Alchemy API key, with each chain's network enabled on its app. The free
  plan is enough.
- The wallet that receives the money.
- An HTTPS hostname for the API and the checkout page.

## Configuration

| Variable | Read by | Value |
|---|---|---|
| `DATABASE_URL` | all roles | Postgres connection string |
| `DESTINATION_ADDRESS` | all roles | Your wallet, checksummed as your wallet app shows it |
| `CHAINS_ENABLED` | all roles | Any of `ethereum,arbitrum,optimism,polygon,bsc` |
| `ALCHEMY_API_KEY` | all roles | Your Alchemy key; AquiPay builds each chain's URL from it |
| `API_KEY` | api | Bearer token your backend sends |
| `WEBHOOK_URL` | dispatcher | Where AquiPay POSTs `topup.confirmed` |
| `WEBHOOK_SECRET` | dispatcher | HMAC key for webhook signatures |
| `SWEEPER_PRIVATE_KEY` | sweeper | A new key, from `cast wallet new`, that pays gas |

Two more are optional:

| Variable | Read by | Value |
|---|---|---|
| `RPC_URLS_<CHAIN>` | all roles | RPC endpoints for one chain in place of Alchemy, comma-separated; later URLs are fallbacks |
| `PUBLIC_BASE_URL` | api | Origin for checkout links, e.g. `https://pay.example.com`. Unset, a link uses the host your backend called |

AquiPay refuses a `DESTINATION_ADDRESS` without its checksum, so a typo can't
send your money elsewhere. If the wallet is a Safe, deploy the Safe on every
chain you enable first.

The sweeper key can only send funds to `DESTINATION_ADDRESS`. A thief who
gets it can spend its gas and nothing else.

## Deploy

```sh
docker build -t <registry>/aquipay:0.1.0 .
```

### Gagarin Cloud

[![Deploy to Gagarin Cloud](https://my.gagarin.cloud/deploy/kawpijmu/badge.svg)](https://my.gagarin.cloud/deploy/kawpijmu)

The recipe runs the `all` role behind HTTPS, with its own Postgres, for about
$22 a month. It asks for one env file per input:

| Input | Keys | Becomes |
|---|---|---|
| `destination` | `ADDRESS` | `DESTINATION_ADDRESS` |
| `chains` | `ENABLED` | `CHAINS_ENABLED` |
| `alchemy` | `API_KEY` | `ALCHEMY_API_KEY` |
| `webhook` | `URL`, `SECRET` | `WEBHOOK_URL`, `WEBHOOK_SECRET` |
| `api` | `KEY` | `API_KEY` |
| `sweeper` | `PRIVATE_KEY` | `SWEEPER_PRIVATE_KEY` |

```sh
gg recipe install kawpijmu my-aquipay \
  --input destination=destination.env --input chains=chains.env \
  --input alchemy=alchemy.env --input webhook=webhook.env \
  --input api=api.env --input sweeper=sweeper.env
```

Checkout links use the address your backend calls, so there is nothing else
to set. Then [fund the sweeper](#fund-the-sweeper).

### Single host

The `all` role runs everything in one container and applies migrations on
start. Put a TLS reverse proxy, such as Caddy, in front of port 8080.

```sh
docker run -d --name aquipay --restart unless-stopped \
  --env-file aquipay.env -p 8080:8080 <registry>/aquipay:0.1.0 all
```

### Kubernetes

The Helm chart runs two API replicas, a watcher per chain, a dispatcher and a
sweeper. A pre-install and pre-upgrade hook applies migrations. Only the
sweeper pod gets the sweeper key.

```sh
kubectl create secret generic aquipay \
  --from-literal=DATABASE_URL=... --from-literal=API_KEY=... \
  --from-literal=WEBHOOK_SECRET=... --from-literal=ALCHEMY_API_KEY=...
kubectl create secret generic aquipay-sweeper --from-literal=SWEEPER_PRIVATE_KEY=0x...

helm upgrade --install aquipay deploy/helm/aquipay \
  --set image.repository=<registry>/aquipay \
  --set config.destinationAddress=0xYourWallet \
  --set config.webhookUrl=https://app.example.com/webhooks/aquipay \
  --set ingress.enabled=true --set ingress.host=pay.example.com
```

- The chart enables Arbitrum, BNB Smart Chain, Polygon and Optimism. Change
  `config.chains` to pick others, and enable each one's network on your
  Alchemy app.
  Ethereum is off because a sweep there costs more than a small top-up brings
  in.
- The ingress serves TLS from the `aquipay-tls` secret. cert-manager can
  create it.
- `config.extraEnv` takes any setting from [Tuning](#tuning).
  `sweeper.intervalSeconds` and `sweeper.batchSize` set the sweeper's two.

## Fund the sweeper

Run the check:

```sh
docker exec aquipay node dist/main.js check                     # single host
kubectl exec deploy/aquipay-sweeper -- node dist/main.js check  # Kubernetes
```

It checks the RPC, the USDT contract, Multicall3, the factory and the
sweeper's balance on each chain, and exits non-zero if you must fix
something. On a new install it asks for gas:

```
Send 0.0167 ETH to the sweeper, 0x8f9D…87FD, for its gas; payments wait at their addresses until then
```

Send that on each chain. It pays for the factory deployment and a full batch
of sweeps. Until then AquiPay still credits payments and sends webhooks; the
USDT waits at the invoice addresses.

The sweeper also logs `sweeper needs ETH for gas` while it waits. Its
`needed` covers the next transaction only, so send the check's amount.

`GET /v1/status`, with your API key, returns the same report as JSON. On
Kubernetes the API pods have no sweeper key, so the report leaves out the
sweeper's balance.

## Before real money

- Check the USDT addresses in `src/config.ts` against Tether's list. With a
  wrong one, AquiPay misses payments.
- Have someone review `contracts/src`. The contracts are small and tested,
  but unaudited.
- Pay a small amount on each chain and confirm the webhook. The sweep follows
  the late-payment window, about 24 hours later.

## Changing the destination wallet

On each chain, the current wallet calls `proposeDestination(newWallet)` on
the factory and the new wallet calls `acceptDestination()`. Every address,
old invoices included, then sweeps to the new wallet.

Leave `DESTINATION_ADDRESS` alone. It names the wallet the factory was made
for. A new value means a new factory, which can't sweep your existing
invoices; the sweeper skips those, and the check reports them.

After a handover on any chain, the sweeper won't deploy a factory on a new
chain, since that factory would sweep to the old wallet. Deploy it there
yourself and hand it over.

## Deploying the factory yourself

The deploy script makes the same factory at the same address. Any funded key
can send it; the key gets no privileges.

```sh
docker run --rm -it -v "$PWD":/repo -w /repo \
  -e DESTINATION=0xYourWallet --entrypoint forge ghcr.io/foundry-rs/foundry:v1.5.1 \
  script contracts/script/Deploy.s.sol --rpc-url <RPC_URL> --private-key <FUNDED_KEY> --broadcast
```

For a factory you deployed some other way, set `FORWARDER_FACTORY_ADDRESS`
instead of `DESTINATION_ADDRESS`. The sweeper can't deploy that one on new
chains.

## Upgrading

Migrations run when the `all` role starts, or in the chart's hook. An install
on `FORWARDER_FACTORY_ADDRESS` can switch to `DESTINATION_ADDRESS`, set to the
wallet its factory was made for. With both set, AquiPay won't start unless
they agree.

`CHAINS` is now `CHAINS_ENABLED`, and AquiPay won't start without it. The
chart sets the new name. `ALCHEMY_API_KEY` can replace your `RPC_URLS_<CHAIN>`
settings, which still work and take precedence.

The image now runs the `all` role when given no arguments; it used to run
`api`. The chart names every role, so it is unaffected. If your own manifests
relied on the default to run API replicas, pass `api` explicitly, or each
replica also runs a watcher, a dispatcher and a sweeper.

## Operations

- **Gas cap.** `MAX_GAS_PRICE_GWEI_<CHAIN>` holds sweeps while gas costs more,
  e.g. `MAX_GAS_PRICE_GWEI_ETHEREUM=5`.
- **Frozen addresses.** If Tether freezes an invoice address, its flush
  fails. The sweeper writes `sweep_error` on the transfer and skips it until
  you clear that column.
- **Sweep gas.** The factory swallows a failed flush, so a node's estimate can
  leave a flush short of gas. The sweeper adds `SWEEP_FLUSH_GAS` per address
  on top. Raise it if a healthy address gets `flush failed`. You pay only for
  gas used, but the balance must cover the whole limit.
- **RPC.** The watcher reads balances at past blocks. If your provider
  refuses, the check tells you; set `HISTORICAL_READS_<CHAIN>=false` and the
  watcher scans logs instead.
- **Cost.** Per chain: two RPC calls per poll while a checkout is open, a few
  per payment, and one an hour for late payments. A ten-minute checkout on
  four chains costs about 17,000 Alchemy compute units.
- **Not included yet.** Database backups, metrics, an admin UI.

### Tuning

| Variable | Default | Sets |
|---|---|---|
| `INVOICE_TTL_SECONDS` | 600 | How long an invoice address stays live |
| `LATE_PAYMENT_HOURS` | 24 | How long after expiry AquiPay looks for payments; 0 for not at all |
| `LATE_PASS_SECONDS` | 3600 | How often it reads addresses in that window |
| `MIN_TOPUP_<CHAIN>` | 10 (20 on Ethereum) | Smallest credited top-up |
| `CONFIRMATIONS_<CHAIN>` | per chain | Blocks before a payment counts |
| `POLL_SECONDS_<CHAIN>`* | 5 (12 on Ethereum) | How often it reads live addresses |
| `LOG_RANGE_<CHAIN>`* | 10 | Blocks per `eth_getLogs` |
| `HISTORICAL_READS_<CHAIN>`* | true | Whether the RPC answers reads at past blocks |
| `MIN_BLOCK_MS_<CHAIN>`* | per chain | Lower bound on block time; sets how far back a new address's first search goes |
| `MULTICALL3_ADDRESS_<CHAIN>`* | `0xcA11…CA11` | Where Multicall3 is |
| `MULTICALL_BATCH` | 500 | Addresses per Multicall3 call |
| `SWEEP_INTERVAL_SECONDS` | 3600 | How often the sweeper runs |
| `SWEEP_BATCH_SIZE` | 50 | Addresses per sweep transaction |
| `SWEEP_FLUSH_GAS` | 150000 | Extra gas per address in a sweep |

\* Also works without the suffix, for every chain. The suffixed form wins.
