# devices module  [P1]

**Status:** planned. Generated in the API phase after the foundation review.

Device binding. `DeviceRegistrationService` (login-time registration) already exists here; admin approvals queue comes with API generation.

- **BRD requirements:** DEV-01..08, ADM-04
- **Endpoints:** BRD 7.4: GET /devices, POST /devices/:id/approve|reject|revoke (approve revokes the old approved device in one transaction)
- **Tables:** devices

Layout when built: `devices.module.ts`, `devices.controller.ts`, `devices.service.ts`, `dto/`, `*.spec.ts`.
