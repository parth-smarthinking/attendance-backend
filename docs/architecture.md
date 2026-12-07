# Architecture

Backend for the Geo-Fenced Attendance Platform (BRD v1.0, 4 Dec 2026).
Scope: 100 employees, scalable to 500 without redesign, on one on-premise server.

## Shape: a modular monolith

One NestJS codebase, one database, built into **one Docker image** that runs as
two processes:

| Process  | Entry            | Does                                                        |
| -------- | ---------------- | ----------------------------------------------------------- |
| `api`    | `src/main.ts`    | REST API `/api/v1`, Swagger at `/api/docs` (non-production) |
| `worker` | `src/worker.ts`  | BullMQ jobs (BRD 7.9): auto check-out, daily close, reminders, selfie cleanup, report exports |

Why a monolith: at 100-500 users a single Postgres and a single API process are
far below their limits (NFR-02 is ~300 punches in 10 minutes, i.e. one every 2
seconds). Microservices would add network hops, deploy steps and failure modes
with no benefit. The one exception the BRD itself makes is Phase 3 face
matching, which runs as a separate Python (InsightFace) service that the
monolith calls over HTTP.

The monolith stays maintainable through **module boundaries**:

- A feature module owns its tables. Other modules call its service, they do not
  query its tables directly (reads for reports/dashboards are the exception and
  are read-only).
- Cross-cutting services (`SettingsService`, `AuditService`, `TokenService`,
  `PrismaService`, Redis) are global providers.
- Every module maps to BRD requirement IDs (see each module's `README.md`).

## Stack (BRD section 2) and versions used

| Layer        | BRD                    | Used here                                        |
| ------------ | ---------------------- | ------------------------------------------------ |
| Runtime      | Node.js 20             | **Node.js 22 LTS** (see assumptions A-01)        |
| Framework    | NestJS, TypeScript     | NestJS 12, TypeScript 5.9                        |
| ORM          | Prisma (raw SQL for PostGIS) | Prisma 7.10 with the `pg` driver adapter   |
| Database     | PostgreSQL 16 + PostGIS 3 | same                                          |
| Cache / jobs | Redis 7 + BullMQ       | same (ioredis)                                   |
| Files        | MinIO                  | same (module planned)                            |
| Auth         | JWT RS256, bcrypt 12   | same                                             |
| Logs         | pino, JSON, request id | nestjs-pino                                      |
| Tests        | (not specified)        | Vitest (NestJS 12 is ESM-only; Jest cannot load it on Node 22) |

## Folder structure

```
attendance-backend/
├─ prisma/
│  ├─ schema/                 one .prisma file per domain (multi-file schema)
│  │  ├─ _base.prisma         generator + datasource + conventions
│  │  ├─ enums.prisma         all enums, phase-tagged values
│  │  ├─ identity.prisma      departments, users, refresh_tokens, devices, user_consents
│  │  ├─ organisation.prisma  sites, user_sites, shifts, user_shifts, holidays
│  │  ├─ attendance.prisma    attendance_days, punches, blocked_attempts
│  │  ├─ system.prisma        settings, audit_logs, report_exports
│  │  ├─ workflows.prisma     [P2] leave_*, regularization, overtime, location_pings, alerts, notifications
│  │  └─ automation.prisma    [P3] face_profiles, api_clients, webhooks, webhook_deliveries
│  ├─ migrations/             SQL migrations (baseline = generated + hand-written constraints)
│  └─ seed.ts                 settings defaults + first SUPER_ADMIN
├─ src/
│  ├─ main.ts / bootstrap.ts  API process (bootstrap is shared with e2e tests)
│  ├─ worker.ts               worker process
│  ├─ app.module.ts           root module: global guards, filter, logger, throttler
│  ├─ config/                 env schema (zod), validated at boot
│  ├─ common/                 framework glue, no business rules
│  │  ├─ errors/              AppException + BRD 5.4 error codes
│  │  ├─ filters/             renders { error: { code, message, details } }
│  │  ├─ guards/              JwtAuthGuard, RolesGuard (global), ApprovedDeviceGuard
│  │  ├─ decorators/          @Public, @Roles, @CurrentUser, @RequireApprovedDevice
│  │  ├─ middleware/          X-Request-Id
│  │  ├─ types/ utils/        AuthUser, phone (E.164), crypto, business dates
│  ├─ infra/                  adapters to outside systems
│  │  ├─ prisma/ redis/ sms/  built
│  │  └─ storage/ queue/      planned (MinIO, BullMQ)
│  ├─ jobs/                   worker module + job processors
│  ├─ modules/                one folder per feature (README.md in each)
│  │  ├─ auth/ settings/ audit/ health/ devices/      [P1] built (foundation)
│  │  ├─ users/ departments/ sites/ shifts/ holidays/ [P1] planned
│  │  ├─ attendance/ dashboard/ reports/ files/       [P1] planned
│  │  ├─ notifications/                               [P1/P2] planned
│  │  ├─ leave/ regularization/ overtime/ tracking/ alerts/ realtime/   [P2]
│  │  └─ face/ integrations/ analytics/               [P3]
│  └─ generated/prisma/       Prisma client (git-ignored, `npm install` regenerates)
├─ test/
│  ├─ auth.e2e-spec.ts        e2e against real Postgres + Redis
│  └─ db/constraints.sql      checks every hand-written DB constraint
├─ deploy/nginx/              TLS reverse proxy config
├─ docs/                      this folder
├─ Dockerfile, docker-compose.yml
└─ scripts/generate-jwt-keys.sh
```

### Inside a feature module (convention for API generation)

```
modules/sites/
├─ sites.module.ts
├─ sites.controller.ts      HTTP only: DTO in, { data } out, @Roles()
├─ sites.service.ts         business rules, transactions, audit calls
├─ sites.repository.ts      only when raw SQL is needed (PostGIS)
├─ dto/                     class-validator DTOs, snake_case like the BRD
└─ sites.service.spec.ts
```

## Request pipeline

```
nginx (TLS, X-Request-Id)
  -> helmet, CORS, pino-http (request id, redacts tokens/OTP/passwords)
  -> ThrottlerGuard   120/min default; OTP 5/min; punches 10/min (BRD 7.1)
  -> JwtAuthGuard     token valid, user active, token_version, device binding
  -> RolesGuard       @Roles() from the BRD 3 permission matrix
  -> route guards     ApprovedDeviceGuard on punch endpoints
  -> ValidationPipe   whitelist + forbid unknown fields
  -> controller -> service -> Prisma / raw SQL
  -> AllExceptionsFilter  every error as { error: { code, message, details } }
```

Team scoping ("T" in the permission matrix: managers see only direct reports)
is a **service-layer** concern, not a guard: list queries add
`manager_id = :me` for MANAGER. It will be one shared helper so no endpoint can
forget it (acceptance test: "Manager sees only their team on all lists").

## Time handling

- Every timestamp is stored as `timestamptz` (UTC). The process runs with `TZ=UTC`.
- Business dates (`attendance_date`, `holiday_date`, shift `effective_from`)
  are `date` values in the business timezone (setting `timezone`, default
  Asia/Kolkata). `common/utils/time.ts` converts.
- Punch time is the server clock; phone time is stored only for comparison (ATT-05).
- Night shifts belong to the date the shift started (ATT-07).

## Scale notes (100 -> 500 users)

- Largest tables: `punches` (~2 per user per day = 365k rows/year at 500 users),
  `blocked_attempts`, and P2 `location_pings` (4/hour while checked in, ~8M
  rows/year at 500 users), which is why pings are partitioned by month.
- Indexes follow the BRD plus the query paths of the list screens (W2-W17).
- One API process is enough; if needed, run 2 `api` replicas behind nginx. The
  only in-process state is the 30-second settings cache and the throttler
  counters (move throttler storage to Redis before running replicas).

## Phase 1 modules and guard order

Implemented modules: departments, shifts, holidays, sites, users, devices, settings, audit, files, attendance (punch, status engine, me, admin), dashboard, reports. Background jobs live in `src/jobs` and run in the separate worker process (`dist/worker.js`).

Global guards run in this order: `JwtAuthGuard` -> `RolesGuard` -> `UserThrottlerGuard` (per user, so it needs the authenticated user). Manager team scoping is applied in `AccessScopeService`.
