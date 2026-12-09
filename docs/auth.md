# Authentication and authorization

Implements BRD 4.1 (AUTH-01..08), 4.2 (DEV-01..08, device binding at login),
3 (roles), 7.2 (endpoints), NFR-04 (RS256, bcrypt 12, hashed refresh tokens).
Status: **built and covered by `test/auth.e2e-spec.ts` (16 tests, real Postgres + Redis).**

## Endpoints (`/api/v1/auth`)

| Method | Path | Who | Body | Returns |
|--------|------|-----|------|---------|
| POST | `/otp/send` | public, 5/min/IP | `{ phone }` | `{ expires_in: 300, resend_after: 60 }` (same for unknown numbers) |
| POST | `/otp/verify` | public, 5/min/IP | `{ phone, otp, device: { device_uid, platform, model, os_version, app_version, is_rooted, is_emulator } }` | tokens + `user` + `device_status` |
| POST | `/login` | public, 10/min/IP | `{ email, password }` | tokens + `user`, or `{ mfa_required: true, mfa_token }` |
| POST | `/login/otp` | public, 5/min/IP | `{ mfa_token, otp }` | tokens + `user` |
| POST | `/refresh` | public | `{ refresh_token }` (+ `X-Device-Id` for mobile) | new token pair |
| POST | `/logout` | any | `{ refresh_token }` | 204 |
| GET | `/me` | any | - | profile, role, department, manager, sites, current shift, device status, privacy consent |

`POST /auth/login/otp` is not in the BRD; it is how "optional OTP to mobile as
second factor" (AUTH-06) is completed.

## Mobile and browser login (employees and managers)

The employee web portal uses the same flow with `device.platform = "WEB"` and a
browser-generated `device_uid` (see assumptions A-29).

```
App                              API                                Redis / DB
 |-- POST /otp/send {phone} ----->| normalise to E.164 (+91 default)
 |                                | locked? cooldown 60 s? 3 per 15 min?  otp:lock / otp:cooldown / otp:sends
 |                                | user ACTIVE? -> 6-digit OTP (CSPRNG)
 |                                |   store HMAC(phone:otp), attempts=0   otp:{phone} TTL 300 s
 |<-- 200 {expires_in, resend} ---|   SMS via provider (same answer if unknown number)
 |-- POST /otp/verify ----------->| HMAC compare (constant time), single use
 |                                | wrong -> attempts+1; 3rd wrong -> 15 min lock (OTP_LOCKED)
 |                                | register / refresh device (DEV-01..03, 08)    devices
 |                                | refresh token (opaque, SHA-256 stored)        refresh_tokens
 |<-- access + refresh + device_status
```

Device rules at login:

- Known phone: metadata refreshed, `last_seen_at` updated. Rooted / emulator flags are **sticky**.
- New phone: `PENDING`, except the user's **first ever** phone when
  `auto_approve_first_device = true` **and** the phone is not rooted / an emulator.
- A PENDING phone still gets tokens so the app can show the "Device pending"
  screen (M4) via `/auth/me`; punch endpoints use `@RequireApprovedDevice()`,
  which returns `DEVICE_NOT_APPROVED` / `DEVICE_COMPROMISED`.

## Web login (SUPER_ADMIN, ADMIN, MANAGER)

- Email (case-insensitive) + bcrypt password. EMPLOYEE accounts cannot log in to the web.
- 5 failed attempts per email lock web login for 15 minutes (not in BRD; brute-force guard).
- If `users.mfa_enabled`, the password step returns an `mfa_token` (5 minutes,
  single use) and sends an OTP to the user's mobile; `/login/otp` finishes.
- Unknown email and wrong password give the same error and take the same time
  (bcrypt against a dummy hash).

## Tokens

**Access token**: JWT RS256, 15 minutes, `iss` / `aud` checked.
Claims: `sub` (user id), `role`, `tv` (token version), `sid` (session id), `did`
(device id, mobile only), `typ: "access"`.

**Refresh token**: 256-bit random string, 30 days, stored as SHA-256 only.

- **Rotation**: every `/refresh` revokes the presented token and issues a new
  one in the same session (`family_id`), linked by `replaced_by_id`. A
  conditional update makes two concurrent refreshes safe (only one wins).
- **Theft detection**: presenting a token that was already rotated revokes the
  whole session (both the thief's and the real user's copies).
- **Device bound**: a mobile session can only be refreshed with the same `X-Device-Id`.

**Revocation (AUTH-07)**:

- Logout revokes the whole session (all tokens with that `family_id`).
- `TokenService.revokeAllForUser(userId)` revokes every refresh token **and**
  bumps `users.token_version`, so access tokens already issued stop working at
  once instead of living up to 15 minutes. The users module calls this on
  deactivate; it should also be called on password change and role change.

## Every authenticated request

`JwtAuthGuard` (global):

1. `Authorization: Bearer` present and valid RS256 -> else `401 UNAUTHORIZED`
2. user exists, not deleted, `token_version` matches -> else `401 UNAUTHORIZED`
3. user ACTIVE -> else `403 USER_INACTIVE`
4. mobile token: `X-Device-Id` must equal the device the token was issued to -> else `401`

Then `RolesGuard` applies `@Roles(...)`. Public routes use `@Public()`.

This is one indexed primary-key lookup per request (two for mobile). At 100-500
users that is negligible; if it ever matters, cache `{status, token_version}` in
Redis for 30 s.

## Roles (BRD 3)

| Role | Web | Mobile punch | Notes |
|------|-----|--------------|-------|
| SUPER_ADMIN | yes | only if `is_attendance_tracked` | settings, admins, audit log |
| ADMIN | yes | only if tracked | everything except admins and settings |
| MANAGER | yes | yes | own team only ("T") |
| EMPLOYEE | no | yes | own records only ("O") |

Route-level: `@Roles('SUPER_ADMIN', 'ADMIN')`. Row-level ("T", "O"): service
layer filters by `manager_id` / `user_id` (see architecture.md).

## Secrets and config

| Variable | Notes |
|----------|-------|
| `JWT_PRIVATE_KEY_PATH`, `JWT_PUBLIC_KEY_PATH` (or `*_B64`) | `npm run keys:generate` writes `./secrets/*.pem` (git-ignored) |
| `OTP_HMAC_SECRET` | 32+ chars; OTPs are stored as HMACs |
| `BCRYPT_COST` | 12 in production |
| `SMS_PROVIDER` | `console` (dev only, refused in production), `msg91` (wired, template TBC), `twilio` (not built) |

Logs redact `Authorization`, cookies, `password`, `otp`, `refresh_token`.
Audit log stores LOGIN, LOGIN_FAILED, LOGOUT, REGISTER_DEVICE (AUD-03).

## Not built yet (comes with API generation)

- `AUTH-08` biometric unlock is app-side only; nothing to build on the server.
- Admin password set / reset / change endpoints, and turning MFA on per user.
- Privacy consent endpoint (`POST /me/consent`) writing `user_consents` (NFR-07); `/auth/me` already reports whether the current version is accepted.
- Force-update check against `min_app_version` (NFR-13) on `X-App-Version`.
