# tracking module  [P2]

**Status:** planned. Generated in the API phase after the foundation review.

In-shift location pings, offline punch sync, break in/out, live map.

- **BRD requirements:** OFF-01..04, BRK-01, MAP-01, PING-01..03
- **Endpoints:** BRD 9.3: POST /me/pings, POST /attendance/sync, POST /attendance/break-out|break-in, GET /live-map
- **Tables:** location_pings (partitioned), punches

Layout when built: `tracking.module.ts`, `tracking.controller.ts`, `tracking.service.ts`, `dto/`, `*.spec.ts`.
