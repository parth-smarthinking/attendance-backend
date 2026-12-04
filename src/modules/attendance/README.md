# attendance module  [P1]

**Status:** planned. Generated in the API phase after the foundation review.

The core: punch validation pipeline (BRD 5.1, fixed order), blocked attempts, selfie upload, idempotency, status engine (BRD 5.3), employee history, admin attendance list / manual edit, punch review.

- **BRD requirements:** LOC-*, ATT-01..10, SLF-01..06, STS-01..03, HIS-01..03, ADM-05
- **Endpoints:** BRD 7.3 + 7.6: GET /me/today, POST /attendance/check-in|check-out|client-events, GET /me/attendance, GET /me/attendance/:date, GET /attendance, GET/PATCH /attendance/:id, GET /punches, PATCH /punches/:id/review, GET /blocked-attempts
- **Tables:** attendance_days, punches, blocked_attempts

Layout when built: `attendance.module.ts`, `attendance.controller.ts`, `attendance.service.ts`, `dto/`, `*.spec.ts`.
