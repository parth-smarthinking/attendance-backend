# Attendance backend

API and background worker for the **Geo-Fenced Attendance Platform**: employees
can mark attendance only when phone location is ON and they are physically
inside an assigned site. Built from the BRD (v1.0, 4 Dec 2026).

NestJS 12 · Prisma 7 · PostgreSQL 16 + PostGIS 3 · Redis 7 · BullMQ · MinIO · Docker Compose (on-premise)

## Status

| Area | State |
|------|-------|
| Folder structure (modular monolith) | done, see [docs/architecture.md](docs/architecture.md) |
| Database: all 3 phases, 28 tables, constraints | done, see [docs/database.md](docs/database.md) |
| Auth: OTP login, device binding, RS256 JWT, refresh rotation, web login + optional OTP | done, see [docs/auth.md](docs/auth.md) |
| Feature APIs (users, sites, shifts, punches, reports, ...) | next step; each planned module has a README in `src/modules/*` |
| Decisions where the BRD is silent | [docs/assumptions.md](docs/assumptions.md) |

## Run locally

Requirements: Node.js 22, Docker (or a local Postgres 16 + PostGIS and Redis 7).

```bash
npm install                       # also generates the Prisma client
cp .env.example .env              # then edit secrets
npm run keys:generate             # RS256 key pair into ./secrets
docker compose up -d postgres redis minio
npm run db:migrate                # apply migrations
npm run db:seed                   # settings defaults + first SUPER_ADMIN from .env
npm run start:dev                 # http://localhost:3000/api/v1, docs at /api/docs
```

With `SMS_PROVIDER=console` the OTP is printed in the API log.

## Tests

```bash
npm test                          # unit tests
TEST_DATABASE_URL=postgresql://user:pass@localhost:5432/attendance_test npm run test:e2e
                                  # drops + recreates that DB, runs auth e2e
npm run test:db                   # DB constraint checks (inside a rolled-back transaction)
```

Current results: 6 unit, 16 e2e and 26 database checks pass.

## Scripts

| Script | Does |
|--------|------|
| `start:dev` / `build` / `start` | API |
| `start:worker` | background worker (`dist/worker.js`) |
| `db:migrate` / `db:migrate:dev` / `db:seed` | Prisma migrations and seed |
| `typecheck` | `tsc --noEmit` |
| `keys:generate` | JWT RS256 key pair |

## API conventions (BRD 7.1)

- Base path `/api/v1`. JSON bodies in snake_case.
- Success: `{ "data": ... }`; lists: `{ "data": [...], "meta": { "page", "limit", "total" } }`.
- Errors: `{ "error": { "code", "message", "details" } }` with the codes in BRD 5.4 (`src/common/errors/error-codes.ts`).
- Mobile sends `Authorization`, `X-Device-Id`, `X-App-Version`. Every response has `X-Request-Id`.
