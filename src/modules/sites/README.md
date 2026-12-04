# sites module  [P1]

**Status:** planned. Generated in the API phase after the foundation review.

Sites and geofences (circle / polygon) with PostGIS. Geometry is written with raw parameterised SQL.

- **BRD requirements:** SITE-01..08
- **Endpoints:** BRD 7.5: GET/POST /sites, GET/PATCH/DELETE /sites/:id, GET /sites/:id/users
- **Tables:** sites, user_sites

Layout when built: `sites.module.ts`, `sites.controller.ts`, `sites.service.ts`, `dto/`, `*.spec.ts`.
