# Attendance backend

API and background worker for the **Geo-Fenced Attendance Platform**: employees
can mark attendance only when phone location is ON and they are physically
inside an assigned site. Built from the BRD (v1.0, 4 Dec 2026).

NestJS 12 · Prisma 7 · PostgreSQL 16 + PostGIS 3 · Redis 7 · BullMQ · MinIO · Docker Compose (on-premise)

## Status

| Area | State |
|------|-------|
| Folder structure (modular monolith) | done, see [docs/architecture.md](docs/architecture.md) |
| Database, effective-dated shifts, and punch retry records | done, see [docs/database.md](docs/database.md) |
| Auth: OTP login, device binding, RS256 JWT, refresh rotation, web login + optional OTP | done, see [docs/auth.md](docs/auth.md) |
| Phase 1 APIs (BRD 7): departments, shifts, holidays, sites, users + CSV import, devices, settings, audit, files, punches (5.1), status engine (5.3), mobile + admin attendance, dashboard, reports + XLSX/PDF export, scheduled jobs (7.9) | API and worker implemented. See tests and deployment below. |
| Phase 2 workflows (BRD 9) | Backend API and worker implemented. See the contracts below. |
| Phase 3 automation and integrations (BRD 10) | Planned. |
| Nightly PostgreSQL and MinIO backup | `scripts/db-backup.sh` and `scripts/db-restore.sh` |
| Decisions where the BRD is silent | [docs/assumptions.md](docs/assumptions.md) |

## Run locally

Requirements: Node.js 22, Docker (or a local Postgres 16 + PostGIS and Redis 7).

```bash
cp .env.example .env              # then edit secrets
npm ci                            # also generates the Prisma client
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
TEST_DATABASE_URL=postgresql://user:pass@localhost:5432/attendance_test \
TEST_REDIS_URL=redis://localhost:6379/15 npm run test:e2e
npm run test:db                   # DB constraint checks (inside a rolled-back transaction)
```

The e2e suite recreates the test database, flushes the named Redis database, and uses the separate MinIO bucket in `MINIO_TEST_BUCKET`. Use disposable data for all three. The suite covers the 300-punch local workload with real PostgreSQL, Redis and MinIO. Run the mobile 4G measurement separately.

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


## Phase 1 client contracts

- `GET /api/v1/auth/mobile-config` provides the minimum app version and the privacy policy URL and version before login. Configure `privacy_policy_url` in system settings before rollout.
- `POST /api/v1/auth/consent` records acceptance of the current version. Outdated mobile app versions receive HTTP 426 with `APP_UPDATE_REQUIRED`.
- Each check-in or check-out needs a new UUID. Retrying the same request with the same session and device replays the original result for two minutes, including business rejections.
- `POST /api/v1/users/import/validate` takes the same multipart file as `POST /api/v1/users/import` and returns the first 20 rows and validation results without saving.
- Append `/export` to the Today board, attendance, punches, blocked attempts, users, devices, sites, shifts, holidays, departments, or audit list path for filtered XLSX. The existing report export endpoints also support PDF and queue reports over 5,000 rows.
- Shift rule changes apply on the next business date. For the week-off override, `null` inherits the shift weekdays and `[]` means the user has no day off in that weekly pattern.

## Phase 2 backend contracts

| Workflow | API paths under `/api/v1` |
|----------|--------------------------|
| Leave | `/leave-types`, `/me/leave-balances`, `/me/leave-requests`, `/leave-requests`, `/leave-balances`, `/leave-balances/adjust` |
| Attendance corrections | `/me/regularizations`, `/regularizations` |
| Offline sync and breaks | `/attendance/sync`, `/attendance/break-out`, `/attendance/break-in` |
| Overtime | `/overtime-requests` |
| Location and live map | `/me/pings`, `/live-map` |
| Alerts and inbox | `/alerts`, `/me/notifications`, `/me/notifications/:id/read` |
| Reports | `/reports/leave-register`, `/reports/leave-balance`, `/reports/regularization`, `/reports/overtime`, `/reports/alerts`, `/reports/payroll` |

- Send offline sync as multipart with a `punches` JSON array, up to 20 items. Each item uses the normal punch fields plus `punch_type`. Attach each selfie as `selfie_<zero-based index>`. Reuse its original UUID and capture times on retry. The response retains array order and returns a success or error for each item.
- Submit one to 50 background pings while the attendance session is open. Android supplies `captured_at` with an offset. A location-disabled ping can omit coordinates. `GET /me/today` returns the ping interval and offline age limit in `limits`.
- Connect Socket.IO to namespace `/live` on the WebSocket transport at `/socket.io/`. Supply the access token as `auth.token`. The events `punch.created`, `alert.created` and `ping.received` carry `id` and `user_id`. Refetch the affected API view on the event or after reconnecting. Open connections expire with their access token.
- Apply the database migrations and start the worker for push alert delivery and ping retention. The Socket.IO feed uses a dedicated PostgreSQL connection and needs a direct database connection or a session-mode pool.
- The Android client owns the encrypted offline queue and background GPS. The web client owns the live-map display and Socket.IO subscription.

## On-premises deployment

Set `ATTENDANCE_DOMAIN` and `MINIO_PUBLIC_ENDPOINT` to the HTTPS host. Nginx serves the API at `/api/` and signed MinIO files at the bucket prefix. Set the production MSG91 credentials and DLT template. Set `MSG91_OTP_VARIABLE` to the case-sensitive placeholder from the template. Set `PUSH_PROVIDER=expo` and `EXPO_ACCESS_TOKEN` if your Expo project requires authenticated push. For mounted JWT keys, give the container's `node` user read access without exposing the private key to other users, or supply both base64 key variables through the deployment secret store.

Provision the certificate and renewal on the host and mount its Certbot webroot as `ACME_WEBROOT`. Use a separate Compose project, env file and host ports for staging. Set `ATTENDANCE_LOG_DRIVER=local` for a staging host without journald. On production Ubuntu use journald with persistent storage and a 30-day retention policy. Point Uptime Kuma to the API health route and alert when the JSON status is degraded. Restart the worker after changing the system timezone so its recurring schedules pick it up.

```bash
docker compose --profile prod build
docker compose --profile prod run --rm api npx prisma migrate deploy
docker compose --profile prod run --rm api node dist/seed.js
docker compose --profile prod up -d
```

For nightly backup at 01:00 IST, put `BACKUP_DIR` on the second disk and `OFFSITE_BACKUP_DIR` on the mounted off-site target, then run `scripts/db-backup.sh` from host cron. Each target keeps 14 daily snapshots and 12 monthly snapshots. Run `scripts/db-restore.sh /absolute/path/to/snapshot` with unused `RESTORE_DATABASE` and `RESTORE_MINIO_BUCKET` values for a monthly restore drill. Compare database rows and object downloads before accepting the restored snapshot.

## Phase 1 clients

### Admin web

Run `npm ci --prefix web` and `npm run dev --prefix web` while the API is listening on port 3000. Open the dashboard on port 3001. Set `API_INTERNAL_URL` to a different API origin when you start or build Next.js. The production Compose profile includes the web service and routes the root path through Nginx. The admin client uses Next.js 16 LTS, since Next.js 14 in the BRD is outside support.

### Employee app

Copy `mobile/.env.example` to `mobile/.env.local`, set the API URL, and run `npm ci --prefix mobile`. Use a physical-device development build because the login flow checks device integrity and iOS uses a local native Core Location module. From `mobile/`, use `npx expo run:android --device` or `npx expo run:ios --device` with the corresponding native toolchain, then use `npm start`. Expo SDK 55 supports iOS 15.1 or later. The Android build targets a minimum of Android 8.

Set the production bundle identifiers, Expo project ID, FCM configuration, APNs and signing credentials, and app-store URLs through the release environment. The configured Expo project enables EAS Update for compatible releases. Publish the HTTPS privacy policy in the admin settings before employee onboarding. Device GPS, integrity, camera, and push behavior need physical-device acceptance testing.

### Release verification

The backend suite checks a 100-row CSV import with row errors, the status engine over a two-week calendar, all six reports in both formats, shared rate limits, and the first check-in window for an overnight shift. Live SMS and push, HTTPS renewal, off-site backup and restore, Android/iOS device checks, and production network performance are deployment acceptance checks.
