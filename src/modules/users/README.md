# users module  [P1]

**Status:** planned. Generated in the API phase after the foundation review.

Employees, managers and admins: CRUD, activate/deactivate (revokes tokens), site + shift assignment, profile photo, CSV bulk import.

- **BRD requirements:** ADM-03, SHF-03, SITE-06, AUTH-07
- **Endpoints:** BRD 7.4: GET/POST /users, GET/PATCH /users/:id, POST /users/:id/deactivate|activate, PUT /users/:id/sites, POST /users/:id/shifts, POST /users/:id/photo, POST /users/import, GET /users/import/template
- **Tables:** users, user_sites, user_shifts

Layout when built: `users.module.ts`, `users.controller.ts`, `users.service.ts`, `dto/`, `*.spec.ts`.
