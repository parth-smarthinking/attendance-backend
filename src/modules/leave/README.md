# leave module  [P2]

**Status:** planned. Generated in the API phase after the foundation review.

Leave types, balances, requests and approvals.

- **BRD requirements:** LV-01..06
- **Endpoints:** BRD 9.3: /leave-types, /me/leave-balances, /me/leave-requests, /leave-requests, /leave-balances/adjust
- **Tables:** leave_types, leave_balances, leave_requests

Layout when built: `leave.module.ts`, `leave.controller.ts`, `leave.service.ts`, `dto/`, `*.spec.ts`.
