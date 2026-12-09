# integrations module  [P3]

**Status:** built (INT-01, INT-02). HRMS sync (INT-03) is not built yet.

Payroll export API for outside systems, API keys, and outgoing HMAC-signed webhooks.

- **BRD requirements:** INT-01, INT-02 (INT-03 pending)
- **Tables:** api_clients, webhooks, webhook_deliveries
- **Access:** API keys and webhooks are Super Admin only; the payroll API takes an `X-Api-Key` header instead of a user token.

## Endpoints

| Method | Path | Notes |
|---|---|---|
| GET | /api-clients | List keys (never the key itself) |
| POST | /api-clients | `{ name, scopes? }`; returns `key` once. Default scope `payroll:read` |
| PATCH | /api-clients/:id | `{ name?, is_active? }` (not in BRD 10.3: rename or revoke) |
| GET | /integrations/payroll?month=YYYY-MM&format=json\|csv&department_id= | Header `X-Api-Key`; the RPT-06 payroll summary for everyone |
| GET | /webhooks | With last delivery, failures and pending counts |
| POST | /webhooks | `{ url, events }`; returns `secret` once |
| PATCH | /webhooks/:id | `{ url?, events?, is_active?, rotate_secret? }`; a rotated secret is returned once |
| GET | /webhooks/:id/deliveries?status=PENDING\|DELIVERED\|FAILED | Delivery log |

## Webhooks

Events: `punch.created`, `leave.approved`, `alert.created`. Database triggers (migration
`20261210000000_phase3_integrations`) queue a `webhook_deliveries` row in the same transaction as the change.
The worker job `webhook-delivery` (every 30 s, queue `integrations`) POSTs them:

```
POST <url>
Content-Type: application/json
X-Webhook-Id: <delivery id>          (use it to ignore duplicates)
X-Webhook-Event: alert.created
X-Webhook-Timestamp: <unix seconds>
X-Webhook-Signature: sha256=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>

{ "id": "<delivery id>", "event": "alert.created", "created_at": "...", "data": { ... } }
```

Any 2xx counts as delivered. Otherwise it is retried after 1, 5 and 30 minutes (first try + 3 retries), then
marked FAILED. Secrets are stored encrypted with `DATA_ENCRYPTION_KEY` (AES-256-GCM). Outside development,
webhook URLs must be https.
