# dashboard module  [P1]

**Status:** planned. Generated in the API phase after the foundation review.

Today board counts + list (admin all, manager own team).

- **BRD requirements:** ADM-01, ADM-02
- **Endpoints:** BRD 7.6: GET /dashboard/today
- **Tables:** reads attendance_days, punches, blocked_attempts

Layout when built: `dashboard.module.ts`, `dashboard.controller.ts`, `dashboard.service.ts`, `dto/`, `*.spec.ts`.
