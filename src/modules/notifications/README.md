# notifications module  [P1/P2]

**Status:** planned. Generated in the API phase after the foundation review.

Expo push (shift reminder, missed check-out) in P1; inbox in P2; SMS / WhatsApp in P3.

- **BRD requirements:** HIS-04, ALT-02, NTF-01
- **Endpoints:** P2: GET /me/notifications, POST /me/notifications/:id/read (assumed, not in BRD)
- **Tables:** notifications, devices.push_token

Layout when built: `notifications.module.ts`, `notifications.controller.ts`, `notifications.service.ts`, `dto/`, `*.spec.ts`.
