# Database design

PostgreSQL 16 + PostGIS 3. Source of truth: `prisma/schema/*.prisma` plus the
hand-written SQL in `prisma/migrations/20261204000000_baseline/migration.sql`.

The baseline creates the workflow tables used by Phases 1 and 2 and the
tables reserved for Phase 3. The Phase 2 live-events migration adds
`location_ping_live_windows` to rate-limit socket notifications across API
replicas and adds PostgreSQL triggers for committed punch, alert and ping inserts.

## Conventions (BRD section 6)

- PK `uuid DEFAULT gen_random_uuid()`; `audit_logs` and `location_pings` use `bigint` identity (high volume, ordered).
- All timestamps `timestamptz` in UTC; business dates are `date` in Asia/Kolkata.
- Every table has `created_at` and `updated_at` (Prisma sets `updated_at`; a trigger also sets it for raw SQL).
- Soft delete only on `users` and `sites` (`deleted_at`).
- snake_case in the DB, camelCase in TypeScript (`@map`).
- Geometry: `geography(Point|Polygon, 4326)`, read and written with parameterised raw SQL.

## Tables by phase

| # | Table | Phase | Purpose | BRD |
|---|-------|-------|---------|-----|
| 1 | departments | P1 | Department master | 6.2 |
| 2 | users | P1 | Everyone (employees, managers, admins), role enum | 6.3 |
| 3 | refresh_tokens | P1 | Hashed, rotating refresh tokens | 6.4 |
| 4 | devices | P1 | Device binding, one APPROVED per user | 6.5 |
| 5 | user_consents | P1 | Privacy-policy acceptance (NFR-07) | *added* |
| 6 | sites | P1 | Site + geofence (circle / polygon) | 6.6 |
| 7 | user_sites | P1 | User-site assignment, one primary | 6.7 |
| 8 | shifts | P1 | Shift master | 6.8 |
| 9 | user_shifts | P1 | Shift history, no overlaps | 6.9 |
| 10 | holidays | P1 | Global or per-site holidays | 6.10 |
| 11 | attendance_days | P1 | One row per user per date, final status | 6.11 |
| 12 | punches | P1 | Every accepted punch, append-only | 6.12 |
| 13 | blocked_attempts | P1 | Every rejected punch with reason | 6.13 |
| 14 | settings | P1 | Key/value system settings | 6.14 |
| 15 | audit_logs | P1 | Append-only change log | 6.15 |
| 16 | report_exports | P1 | Background export jobs | 6.16 |
| 17 | leave_types | P2 | CL / SL / EL / LWP ... | 9.2 |
| 18 | leave_balances | P2 | Per user, type, year; `balance` generated | 9.2 |
| 19 | leave_requests | P2 | Apply / approve leave | 9.2 |
| 20 | regularization_requests | P2 | Fix missed / wrong punches | 9.2 |
| 21 | overtime_requests | P2 | OT approval | 9.2 |
| 22 | location_pings | P2 | In-shift pings, monthly partitions | 9.2 |
| 23 | alerts | P2 | Security / presence alerts | 9.2 |
| 24 | notifications | P2 | In-app inbox + push/SMS/WhatsApp log | *added* |
| 25 | face_profiles | P3 | Encrypted face embedding | 10.2 |
| 26 | api_clients | P3 | Payroll/HRMS API keys (hashed) | 10.2 |
| 27 | webhooks | P3 | Outgoing webhooks | 10.2 |
| 28 | webhook_deliveries | P3 | Delivery log + retries | 10.2 |
| 29 | location_ping_live_windows | P2 | Last live ping event per employee | 9.3 |

(+ `location_pings_YYYY_MM` / `location_pings_default` partitions and
`_prisma_migrations`.)

Phase 2/3 **column additions** to Phase 1 tables are already present:
`attendance_days.break_minutes / leave_request_id / approved_overtime_minutes`,
`punches.is_offline / synced_at / face_score / liveness_score / face_result`.
Phase 2/3 **enum values** (ON_LEAVE, BREAK_OUT/IN, OFFLINE_SYNC,
REGULARIZATION, OFFLINE_TOO_OLD, FACE_MISMATCH, LIVENESS_FAILED) are present too;
the API rejects them until the phase is live.

## Relationships (core)

```mermaid
erDiagram
  departments ||--o{ users : has
  users ||--o{ users : "manages (manager_id)"
  users ||--o{ devices : owns
  users ||--o{ refresh_tokens : "logs in"
  devices ||--o{ refresh_tokens : "mobile session"
  users ||--o{ user_sites : "assigned"
  sites ||--o{ user_sites : ""
  users ||--o{ user_shifts : "history"
  shifts ||--o{ user_shifts : ""
  sites ||--o{ holidays : "site-specific"
  users ||--o{ attendance_days : "1 per date"
  shifts ||--o{ attendance_days : snapshot
  attendance_days ||--o{ punches : contains
  attendance_days |o--o| punches : "check_in / check_out"
  sites ||--o{ punches : at
  devices ||--o{ punches : from
  users ||--o{ blocked_attempts : ""
  sites ||--o{ blocked_attempts : "nearest"
  users ||--o{ audit_logs : actor
  users ||--o{ report_exports : requests
  users ||--o{ leave_requests : "P2"
  leave_types ||--o{ leave_requests : "P2"
  leave_requests ||--o{ attendance_days : "P2 ON_LEAVE"
  attendance_days ||--o| overtime_requests : "P2"
  attendance_days ||--o{ regularization_requests : "P2"
  users ||--o{ location_pings : "P2"
  users ||--o{ alerts : "P2"
  users ||--o| face_profiles : "P3"
  webhooks ||--o{ webhook_deliveries : "P3"
```

## Constraints enforced in SQL

Prisma cannot express these, so they live in part 2 of the baseline migration.
`test/db/constraints.sql` proves each one (26 checks, all passing):

| Table | Rule | Why |
|-------|------|-----|
| users | email required unless EMPLOYEE; phone is E.164; email lowercase | BRD 6.3, W8 |
| devices | partial unique `(user_id) WHERE status='APPROVED'` | DEV-05 |
| sites | CIRCLE needs radius 20-2000; POLYGON needs boundary | SITE-02/03, 6.6 |
| sites | polygon `ST_IsValid` and 3-50 vertices | SITE-03, 7.5 |
| sites | `allowed_from` / `allowed_to` both set or both null | SITE-04 |
| user_sites | partial unique `(user_id) WHERE is_primary` | 6.7 |
| shifts | `is_night_shift = (end_time < start_time)`; half-day <= full-day; week-off days 0-6 | SHF-01/02 |
| user_shifts | `EXCLUDE USING gist (user_id =, daterange(from, to, '[]') &&)` | SHF-03, 6.9 |
| holidays | unique `(holiday_date, site_id) NULLS NOT DISTINCT` | 6.10 (two "all sites" rows on one date are refused) |
| attendance_days | unique `(user_id, attendance_date)`; minutes >= 0; out >= in | 6.11 |
| punches | location required for MOBILE / OFFLINE_SYNC; `is_mocked = false` | golden rule |
| punches | trigger: append-only, only review + selfie-retention columns may change, no DELETE | 6.12 |
| audit_logs | trigger: no UPDATE / DELETE / TRUNCATE (purge only with `SET LOCAL app.allow_audit_purge='on'`) | AUD-02 |
| audit_logs | EDIT_ATTENDANCE needs a reason | ADM-05 |
| leave_balances | `balance GENERATED ALWAYS AS (opening + credited + adjusted - used)` | 9.2 |
| leave_requests | to >= from; half-day only on one date and needs a part | LV-03 |
| regularization_requests | requested times match the type; out > in | REG-01/02 |
| location_pings | `PARTITION BY RANGE (received_at)`, monthly + default partition | 9.2, NFR-08 |
| all | `set_updated_at` trigger | consistency for raw SQL |

GIST indexes on `sites.center`, `sites.boundary`, `punches.location`,
`location_pings.location` are declared in the Prisma schema so Prisma does not
try to drop them.

## Geofence queries (SITE-07)

The server decides; the app's own check is display only. Pattern for the punch
pipeline (step 7 of BRD 5.1), one query over the user's assigned active sites:

```sql
SELECT s.id, s.name, s.geofence_type,
       ST_Distance(s.center, p.pt)                       AS distance_m,
       CASE s.geofence_type
         WHEN 'CIRCLE'  THEN ST_DWithin(s.center, p.pt, s.radius_m - CASE WHEN $strict THEN $accuracy ELSE 0 END)
         WHEN 'POLYGON' THEN ST_Covers(s.boundary, p.pt)
                             AND (NOT $strict OR ST_Covers(s.boundary, ST_Buffer(p.pt, $accuracy)))
       END                                               AS inside
FROM user_sites us
JOIN sites s ON s.id = us.site_id AND s.status = 'ACTIVE' AND s.deleted_at IS NULL
CROSS JOIN (SELECT ST_SetSRID(ST_MakePoint($lng, $lat), 4326)::geography AS pt) p
WHERE us.user_id = $user_id
ORDER BY inside DESC, distance_m ASC;
```

First row inside -> accept; otherwise OUTSIDE_GEOFENCE with the first row as
"nearest site" and its distance (BRD 7.3 example). `test/db/constraints.sql`
already checks ST_DWithin / ST_Covers on a circle and a polygon.

## Status engine data flow (BRD 5.3)

`attendance_days` is the single row the screens and reports read. Punches are
the evidence. On every punch / manual edit / approval the service recomputes the
day inside the same transaction; the 00:30 `daily-close` job creates missing
rows (ABSENT / WEEK_OFF / HOLIDAY) and sets `is_finalized`. Manual edits never
modify punches: they add a `MANUAL` punch, re-point `check_in_punch_id` /
`check_out_punch_id`, set `is_manually_edited`, and write an audit row with the
reason.

## Data retention (NFR-08)

| Data | Keep | How |
|------|------|-----|
| punches, attendance_days | 7 years | never deleted by the app |
| selfies (MinIO objects) | 90 days (`selfie_retention_days`) | `selfie-cleanup` job deletes object, sets `selfie_key = NULL`, `selfie_deleted_at` |
| blocked_attempts | 1 year | nightly job `DELETE ... WHERE server_time < now() - interval '1 year'` |
| location_pings | 90 days | drop monthly partitions older than 90 days |
| audit_logs | 7 years | purge job with `app.allow_audit_purge` |
| refresh_tokens | until expiry + 7 days | nightly cleanup |

## Database roles (production)

Create two roles; the app never runs as the owner:

```sql
CREATE ROLE attendance_owner LOGIN PASSWORD '...';   -- runs migrations
CREATE ROLE attendance_app   LOGIN PASSWORD '...';   -- DATABASE_URL of api/worker
GRANT USAGE ON SCHEMA public TO attendance_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO attendance_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO attendance_app;
REVOKE UPDATE, DELETE, TRUNCATE ON audit_logs FROM attendance_app;   -- BRD 6.15
REVOKE DELETE, TRUNCATE ON punches FROM attendance_app;
```

The triggers enforce the same rules even if a grant is missed.

## Changing the schema later

1. Edit `prisma/schema/*.prisma`.
2. `npx prisma migrate dev --create-only --name <change>` and **read the SQL**.
   Prisma does not know about the hand-written objects; make sure the generated
   SQL does not drop or recreate them.
3. Add any CHECK / trigger / partial index by hand in the same migration and a
   matching check to `test/db/constraints.sql`.
4. `npx prisma migrate diff --from-config-datasource --to-schema prisma/schema --script`
   must print nothing after applying (no drift). It prints nothing today.

## Not added (and why)

- `company_id` for multi-company (ORG-01) is "S, only if needed". Adding it now
  would touch every query for a single-company install. If it is needed, it is a
  mechanical migration (add column with a default company, then RLS policies).
- A separate leave ledger table: balance changes are explained by
  `leave_requests` and by `audit_logs` entries for admin adjustments.
