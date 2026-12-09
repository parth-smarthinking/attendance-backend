# Assumptions and decisions (where the BRD is silent or was adjusted)

Each item says what was decided and why. Anything marked **Confirm** needs a
yes/no from the project owner.

## Platform

- **A-01 Node.js 22 LTS instead of 20.** Node 20 reached end of life in April
  2026, and NestJS 12 is ESM-only, which Node 22 loads from CommonJS natively.
  Docker image `node:22-bookworm-slim`. **Confirm.**
- **A-02 Prisma 7.10** with the `pg` driver adapter and a multi-file schema
  (one file per domain). Prisma 8 is still a release candidate.
- **A-03 Vitest instead of Jest** for tests, because Jest cannot load the
  ESM-only NestJS 12 packages on Node 22.
- **A-04 One image, two processes** (`api`, `worker`) from the same codebase, per BRD 11.2 containers.

## Database

- **A-05 All three phases' tables exist from the first migration.** Phase 2/3 tables stay empty until used. Reason: the BRD says later phases must not restructure Phase 1 tables; designing them now guarantees it.
- **A-06 Added tables not in the BRD:** `user_consents` (NFR-07 consent at first login) and `notifications` (Phase 2 "Notification inbox" has no table in the BRD).
- **A-07 Added columns not in the BRD:**
  - `users.mfa_enabled` (AUTH-06 "optional" OTP needs a per-user switch), `users.token_version` (instant token kill on deactivate), `users.password_changed_at`
  - `refresh_tokens.family_id` (theft detection on token reuse)
  - `punches.provider`, `reviewed_at`, `review_remark` (BRD sends provider and a review remark but has no column)
  - `blocked_attempts.device_time`
  - `attendance_days.is_finalized` (lets the daily-close job and screens tell an open day from a closed one)
  - `alerts.closed_at`, `overtime_requests.approver_remark`, `webhook_deliveries.last_error`, `api_clients.key_prefix`, `api_clients.created_by`
  - `face_profiles.reference_photo_keys` and status `PENDING` (FACE-05 keeps raw photos only until enrolment is approved)
  - `audit_logs.request_id` (ties an audit row to the request log)
- **A-08 Enums instead of varchar** where the BRD lists fixed values: `blocked_attempts.source` (SERVER/CLIENT), `report_exports.report_type` and `format`, `alerts.severity`.
- **A-09 `webhooks.secret_encrypted` instead of `secret_hash`.** An HMAC signing secret must be readable to sign each payload, so it is stored encrypted (AES-256-GCM with a server key), not hashed.
- **A-10 Holidays:** `UNIQUE(holiday_date, site_id)` treats NULL ("all sites") as a value, so two all-sites holidays on the same date are refused.
- **A-11 Punches are append-only at the DB level**, except review fields and selfie-retention fields. Manual edits add a MANUAL punch instead of editing one.
- **A-12 Multi-company (ORG-01) is not modelled.** It is marked "only if needed"; adding `company_id` later is a mechanical migration. **Confirm it is not needed.**
- **A-13 `location_pings` partitioned by month on `received_at`** (server time, trustworthy) rather than `captured_at` (phone time).

## Auth

- **A-14 Mobile OTP login is open to every ACTIVE user with a phone**, not only EMPLOYEE/MANAGER, so an admin who is also tracked (`is_attendance_tracked`) can punch. Punch endpoints will still check `is_attendance_tracked`.
- **A-15 Web login is for SUPER_ADMIN, ADMIN and MANAGER only.** Managers need the web for the Today board and approvals.
- **A-16 Web MFA flow** is a two-step login (`/auth/login` then `/auth/login/otp`); the BRD does not name the second endpoint.
- **A-17 Web password lockout:** 5 wrong passwords per email in 15 minutes -> 15-minute lock. Not in the BRD.
- **A-18 A rooted / emulator first device is not auto-approved** even when `auto_approve_first_device = true` (DEV-08 says such phones are blocked anyway).
- **A-19 `X-Device-Id` carries the raw `device_uid`** (Android ID / IDFV), not the server's `devices.id`.
- **A-20 Logout revokes the whole login session** (all rotated tokens of that login), not just the one token presented.
- **A-21 Phone numbers without a country code are treated as Indian (+91).**
- **A-29 Employees can also sign in from a browser (platform `WEB`).** Not in the BRD, which only plans a mobile app. The employee web portal uses the same phone + OTP login and device binding: the browser generates a `device_uid` once, keeps it in its storage and sends it as `X-Device-Id`. A WEB device follows the same rules as a phone (first device auto-approved when `auto_approve_first_device` is on, otherwise PENDING until an admin approves). Clearing browser data or switching browsers registers a new device. A browser cannot detect root or emulators, so `is_rooted` / `is_emulator` are reported as false. **Confirm.**
- **A-22 Rate limits are kept in API memory** (single API process). Move to Redis storage before running more than one API replica.

## Open questions from the BRD (11.5) that affect the backend

- SMS provider: MSG91 (DLT template) or Twilio? MSG91 is wired but the template variables are unconfirmed; Twilio is not built.
- Selfie retention 90 days, grace 10 min, half/full day 4 h / 8 h: these are seeded defaults, all changeable in settings.
- Week-off pattern (alternate Saturdays?): the schema supports fixed weekdays per shift and per-user overrides. **Alternate / Nth-Saturday patterns are not supported yet**; if needed, add a `week_off_rules` table before Phase 1 shift work. **Confirm.**

## Phase 1 implementation notes

- **A-23 Consent:** `POST /auth/consent` records acceptance of the current `privacy_policy_version` (idempotent, one row per user and version); `GET /auth/me` reports it.
- **A-24 Out-of-scope records return 404**, not 403, so managers cannot probe other teams' ids.
- **A-25 Night shifts belong to their start date**; shift snapshots are stored on `attendance_days` so later shift edits never rewrite history.
- **A-26 Reports export inline up to 5000 rows**, larger ones are queued and delivered as a signed MinIO URL.
- **A-27 MinIO has two endpoints:** `MINIO_ENDPOINT` (internal) and `MINIO_PUBLIC_ENDPOINT` (used for presigned URLs handed to clients).
- **A-28 `is_attendance_tracked` defaults to true for EMPLOYEE and MANAGER, false for ADMIN and SUPER_ADMIN**; set it explicitly to track an admin.

## Phase 2 workflow rules

- Leave carry-forward uses the recorded unused balance from the previous calendar year, capped by the leave type. The opening balance is set when the new year's balance is first created.
- A half-day leave splits the snapshotted shift at its midpoint. Payroll credits approved paid leave and only counts the work portion of a half-day leave when a check-in exists.
- A location-disabled or untrusted ping can update the last-seen timestamp. The live map uses the latest trusted coordinates and marks them stale after 30 minutes. A LEFT_SITE alert requires trusted outside pings spanning more than the configured tolerance.
- The alerts flow creates one inbox entry per eligible recipient. Push works through the configured provider and an approved device with a registered push token.
