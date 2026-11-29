# Integrating with AquiPay

For the backend that accepts USDT top-ups through AquiPay. You:

1. Create an invoice when a user wants to top up.
2. Show the user where to pay.
3. Credit the user when the webhook arrives.

Get three values from whoever runs the gateway:

| Value | For |
|---|---|
| Base URL, e.g. `https://pay.example.com` | API calls |
| API key (`API_KEY`) | Authenticating API calls |
| Webhook secret (`WEBHOOK_SECRET`) | Verifying webhooks |

Give them your webhook URL in return. The gateway sends every webhook there
(its `WEBHOOK_URL`).

## 1. Create an invoice

Call it from your backend. The API key must never reach a browser.

```sh
curl -X POST https://pay.example.com/v1/invoices \
  -H 'Authorization: Bearer <API_KEY>' \
  -H 'Content-Type: application/json' \
  -d '{"reference": "user-42", "metadata": {"plan": "pro"}}'
```

| Field | Required | Notes |
|---|---|---|
| `reference` | yes | Your id for who or what gets topped up, 1 to 255 characters. Comes back in every webhook. |
| `metadata` | no | Any JSON object. Comes back in every webhook. |

Response, `201 Created`:

```json
{
  "id": "e01ae86c-9266-4bf7-b1ee-7a503f92de66",
  "reference": "user-42",
  "metadata": { "plan": "pro" },
  "address": "0xf3ed68Da02C53c64c4cf880D254A8442d4535638",
  "checkout_url": "https://pay.example.com/checkout/e01ae86c-9266-4bf7-b1ee-7a503f92de66",
  "created_at": "2026-11-22T07:58:19.092Z",
  "expires_at": "2026-11-22T08:08:19.092Z",
  "networks": [
    { "chain": "arbitrum", "chain_id": 42161, "name": "Arbitrum One",
      "token_address": "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", "min_amount": "10" }
  ],
  "transfers": []
}
```

Create one invoice per top-up. Store its `id` if you want to look it up later.

Stop showing the address after `expires_at`, ten minutes by default, and
create a new invoice instead. AquiPay still credits a payment that lands
within 24 hours of expiry (`LATE_PAYMENT_HOURS`), on an hourly pass. It never
sees later ones.

## 2. Show the user where to pay

Either:

- **Redirect to `checkout_url`.** The hosted page shows a network picker, the
  address, a QR code, a countdown and live payment status. Once the invoice
  expires, it hides the address and sends the user back to start again.
- **Build your own.** Show `address`, let the user pick from `networks`, and
  show that network's `min_amount`. Tell them to send only USDT, only on the
  network they picked.

The address is the same on every network in the list.

## 3. Receive the webhook

Once confirmed payments to an invoice reach the minimum, the gateway POSTs
`topup.confirmed` to your webhook URL:

```json
{
  "id": "5dc6091a-0de7-4975-bda0-23a038cbfcaa",
  "type": "topup.confirmed",
  "created_at": "2026-11-22T07:52:26.475Z",
  "data": {
    "invoice_id": "e01ae86c-9266-4bf7-b1ee-7a503f92de66",
    "reference": "user-42",
    "metadata": { "plan": "pro" },
    "chain": "arbitrum",
    "chain_id": 42161,
    "currency": "USDT",
    "amount": "17",
    "transfers": [
      { "tx_hash": "0x…", "log_index": 3, "from": "0x…", "amount": "5" },
      { "tx_hash": "0x…", "log_index": 0, "from": "0x…", "amount": "12" }
    ]
  }
}
```

Credit `data.amount` to `data.reference`. Your handler, in order:

1. **Verifies the signature** (below), and answers `401` if it fails.
2. **Skips duplicates.** The gateway may deliver an event twice. Record `id`
   under a unique constraint, in the transaction that credits the balance.
3. **Answers 2xx within 10 seconds.** The gateway retries anything else,
   including timeouts and redirects.

### Verifying the signature

Each request carries:

```
X-AquiPay-Signature: t=1795334977,v1=5f2c…
X-AquiPay-Event-Id: 5dc6091a-0de7-4975-bda0-23a038cbfcaa
```

1. Split the header into `t` (Unix seconds) and `v1` (hex).
2. Reject it if `t` is more than 5 minutes off your clock.
3. Compute HMAC-SHA256 of `<t>.<raw request body>`, keyed with the webhook
   secret.
4. Compare it with `v1` in constant time.

Hash the raw body bytes as received. Parsing and re-serialising the JSON
changes them, and the signature won't match.

[`examples/webhook-receiver.ts`](../examples/webhook-receiver.ts) is a
complete receiver using only Node built-ins. In Python:

```python
import hashlib, hmac, time

def is_authentic(secret: str, raw_body: bytes, header: str, tolerance: int = 300) -> bool:
    parts = dict(part.split("=", 1) for part in header.split(",") if "=" in part)
    try:
        timestamp = int(parts["t"])
        given = parts["v1"]
    except (KeyError, ValueError):
        return False
    if abs(time.time() - timestamp) > tolerance:
        return False
    signed = f"{timestamp}.".encode() + raw_body
    expected = hmac.new(secret.encode(), signed, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, given)
```

### Retries

The gateway tries each event 20 times. It waits 30 seconds after the first
failure and doubles the wait each time, up to 6 hours.

## What to expect

- **Amounts are decimal strings** in whole USDT (`"25.5"`). Use a decimal
  type or integer micro-units, never floating point.
- **One invoice can send several events.** You get another `topup.confirmed`
  each time new payments to the address reach the minimum.
- **Small payments add up.** A transfer below the minimum waits, per invoice
  and network, until the total reaches it. So `transfers` can hold several
  entries; `amount` is their sum.
- **Each network has its own minimum** (`min_amount`). AquiPay doesn't add
  payments across networks.
- **Timing.** Credit follows the network's confirmations: under a minute on
  Arbitrum, Optimism and BNB Smart Chain, a few minutes on Polygon and
  Ethereum.

## Checking status without webhooks

For reconciliation, or if your endpoint was down longer than the retries
last:

| Request | Returns |
|---|---|
| `GET /v1/invoices/<id>` | The invoice and its transfers, each with `status` (`pending`, `confirmed`, `orphaned`) and `credited`. |
| `GET /v1/invoices?reference=user-42` | Invoices for one reference, newest first. |
| `GET /v1/transfers?status=confirmed&credited=false` | Confirmed payments still below the minimum. |

List endpoints return `{"data": [...]}` and take `limit` (default 50, at
most 200).

## Errors

| Status | Body | Meaning |
|---|---|---|
| `400` | `{"error": "invalid_request", "issues": [...]}` | Malformed body or query; `issues` names the field. |
| `401` | `{"error": "unauthorized"}` | Missing or wrong API key. |
| `404` | `{"error": "not_found"}` | No invoice with that id. |
| `5xx` | `{"error": "internal_error"}` | Gateway problem. Safe to retry. |

## Testing locally

1. Start the gateway on a local chain, as in the
   [README](../README.md#local-development).
2. Start the example receiver. The default `.env` already points
   `WEBHOOK_URL` at it.

   ```sh
   AQUIPAY_WEBHOOK_SECRET=change-me-too node examples/webhook-receiver.ts
   ```

3. Create an invoice, send it mock USDT from the pre-funded account, and
   mine the confirmation blocks:

   ```sh
   docker compose exec -T anvil cast send <USDT_ADDRESS_LOCAL> \
     "transfer(address,uint256)" <INVOICE_ADDRESS> 25000000 \
     --private-key 0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d \
     --rpc-url http://localhost:8545
   docker compose exec -T anvil cast rpc anvil_mine 0x5 --rpc-url http://localhost:8545
   ```

   `25000000` is 25 USDT (6 decimals). Pay within ten minutes, or raise
   `INVOICE_TTL_SECONDS`. The receiver prints the credit within seconds.
