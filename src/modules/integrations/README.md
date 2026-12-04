# integrations module  [P3]

**Status:** planned. Generated in the API phase after the foundation review.

Payroll export API (X-Api-Key), API client keys, outgoing HMAC-signed webhooks, HRMS sync.

- **BRD requirements:** INT-01..03
- **Endpoints:** BRD 10.3: GET /integrations/payroll, /webhooks, /api-clients
- **Tables:** api_clients, webhooks, webhook_deliveries

Layout when built: `integrations.module.ts`, `integrations.controller.ts`, `integrations.service.ts`, `dto/`, `*.spec.ts`.
