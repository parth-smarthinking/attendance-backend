-- Checks that the hand-written SQL constraints in the baseline migration work.
-- Runs inside one transaction and rolls back, so it is safe on any dev DB:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f test/db/constraints.sql
BEGIN;

CREATE OR REPLACE FUNCTION pg_temp.expect_error(sql text, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE sql;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'ok   % (%: %)', label, SQLSTATE, left(SQLERRM, 80);
    RETURN;
  END;
  RAISE EXCEPTION 'FAIL % : statement succeeded but should have failed', label;
END $$;

INSERT INTO users (id, employee_code, full_name, phone) VALUES
  ('00000000-0000-0000-0000-000000000001', 'T001', 'Test One', '+919700000001');

-- users
SELECT pg_temp.expect_error($$INSERT INTO users (employee_code, full_name, phone, role) VALUES ('T002','x','+919700000002','ADMIN')$$, 'admin needs email');
SELECT pg_temp.expect_error($$INSERT INTO users (employee_code, full_name, phone) VALUES ('T003','x','98765')$$, 'phone must be E.164');
SELECT pg_temp.expect_error($$INSERT INTO users (employee_code, full_name, phone, email) VALUES ('T004','x','+919700000004','Upper@X.com')$$, 'email must be lowercase');

-- devices: one APPROVED per user
INSERT INTO devices (user_id, device_uid, platform, status) VALUES
  ('00000000-0000-0000-0000-000000000001', 'd1', 'ANDROID', 'APPROVED'),
  ('00000000-0000-0000-0000-000000000001', 'd2', 'ANDROID', 'PENDING');
SELECT pg_temp.expect_error($$UPDATE devices SET status = 'APPROVED' WHERE device_uid = 'd2'$$, 'one approved device per user');

-- sites
INSERT INTO sites (id, code, name, geofence_type, center, radius_m) VALUES
  ('00000000-0000-0000-0000-0000000000a1', 'HO', 'Head Office', 'CIRCLE', ST_GeogFromText('SRID=4326;POINT(72.5714 23.0225)'), 100);
SELECT pg_temp.expect_error($$INSERT INTO sites (code, name, geofence_type, center, radius_m) VALUES ('S2','x','CIRCLE', ST_GeogFromText('POINT(72 23)'), 5)$$, 'radius 20-2000');
SELECT pg_temp.expect_error($$INSERT INTO sites (code, name, geofence_type, center) VALUES ('S3','x','POLYGON', ST_GeogFromText('POINT(72 23)'))$$, 'polygon needs boundary');
SELECT pg_temp.expect_error($$INSERT INTO sites (code, name, geofence_type, center, boundary) VALUES ('S4','x','POLYGON', ST_GeogFromText('POINT(72 23)'),
  ST_GeogFromText('POLYGON((72 23, 72.01 23.01, 72 23.01, 72.01 23, 72 23))'))$$, 'self-intersecting polygon');
SELECT pg_temp.expect_error($$INSERT INTO sites (code, name, geofence_type, center, radius_m, allowed_from) VALUES ('S5','x','CIRCLE', ST_GeogFromText('POINT(72 23)'), 100, '08:00')$$, 'time window needs both ends');
INSERT INTO sites (code, name, geofence_type, center, boundary) VALUES ('PLANT', 'Plant', 'POLYGON',
  ST_GeogFromText('POINT(72.005 23.005)'), ST_GeogFromText('POLYGON((72 23, 72.01 23, 72.01 23.01, 72 23.01, 72 23))'));

-- geofence queries the punch API will use (SITE-07)
DO $$
BEGIN
  ASSERT (SELECT ST_DWithin(center, ST_GeogFromText('POINT(72.5718 23.0228)'), radius_m) FROM sites WHERE code='HO'), 'point ~50 m away should be inside 100 m circle';
  ASSERT NOT (SELECT ST_DWithin(center, ST_GeogFromText('POINT(72.5734 23.0225)'), radius_m) FROM sites WHERE code='HO'), 'point ~200 m away should be outside';
  ASSERT (SELECT ST_Covers(boundary, ST_GeogFromText('POINT(72.005 23.005)')) FROM sites WHERE code='PLANT'), 'polygon covers inner point';
  ASSERT NOT (SELECT ST_Covers(boundary, ST_GeogFromText('POINT(72.0101 23.005)')) FROM sites WHERE code='PLANT'), 'point just outside polygon';
  RAISE NOTICE 'ok   geofence queries (circle + polygon)';
END $$;

-- user_sites: one primary per user
INSERT INTO user_sites (user_id, site_id, is_primary) VALUES ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-0000000000a1', true);
SELECT pg_temp.expect_error($$INSERT INTO user_sites (user_id, site_id, is_primary) SELECT '00000000-0000-0000-0000-000000000001', id, true FROM sites WHERE code='PLANT'$$, 'one primary site per user');

-- shifts
INSERT INTO shifts (id, name, start_time, end_time) VALUES ('00000000-0000-0000-0000-0000000000b1', 'General', '09:30', '18:30');
SELECT pg_temp.expect_error($$INSERT INTO shifts (name, start_time, end_time, is_night_shift) VALUES ('Night', '22:00', '06:00', false)$$, 'night flag must match times');
INSERT INTO shifts (name, start_time, end_time, is_night_shift) VALUES ('Night', '22:00', '06:00', true);
SELECT pg_temp.expect_error($$INSERT INTO shifts (name, start_time, end_time, week_off_days) VALUES ('Bad', '09:00', '17:00', '{7}')$$, 'week-off days 0-6');
SELECT pg_temp.expect_error($$INSERT INTO shifts (name, start_time, end_time, half_day_min, full_day_min) VALUES ('Bad2', '09:00', '17:00', 500, 480)$$, 'half day <= full day');

-- user_shifts: no overlap
INSERT INTO user_shifts (user_id, shift_id, effective_from, effective_to) VALUES
  ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-0000000000b1', '2026-01-01', '2026-06-30'),
  ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-0000000000b1', '2026-07-01', NULL);
SELECT pg_temp.expect_error($$INSERT INTO user_shifts (user_id, shift_id, effective_from) VALUES ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-0000000000b1', '2026-12-01')$$, 'overlapping shift assignment');

-- holidays: all-sites duplicate
INSERT INTO holidays (holiday_date, name) VALUES ('2026-01-26', 'Republic Day');
SELECT pg_temp.expect_error($$INSERT INTO holidays (holiday_date, name) VALUES ('2026-01-26', 'Dup')$$, 'duplicate all-sites holiday');

-- attendance + punches
INSERT INTO attendance_days (id, user_id, attendance_date, status) VALUES
  ('00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-000000000001', '2026-12-04', 'PRESENT');
SELECT pg_temp.expect_error($$INSERT INTO attendance_days (user_id, attendance_date, status) VALUES ('00000000-0000-0000-0000-000000000001', '2026-12-04', 'ABSENT')$$, 'one attendance day per user per date');
SELECT pg_temp.expect_error($$INSERT INTO punches (user_id, attendance_day_id, punch_type, source) VALUES ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-0000000000c1', 'CHECK_IN', 'MOBILE')$$, 'mobile punch needs location');
SELECT pg_temp.expect_error($$INSERT INTO punches (user_id, attendance_day_id, punch_type, source, location, is_mocked) VALUES ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-0000000000c1', 'CHECK_IN', 'MOBILE', ST_GeogFromText('POINT(72.57 23.02)'), true)$$, 'accepted punch can never be mocked');
INSERT INTO punches (id, user_id, attendance_day_id, punch_type, source, location, selfie_key) VALUES
  ('00000000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-0000000000c1', 'CHECK_IN', 'MOBILE', ST_GeogFromText('POINT(72.57 23.02)'), 'selfies/x.jpg');
UPDATE punches SET review_status = 'SUSPICIOUS', selfie_key = NULL, selfie_deleted_at = now() WHERE id = '00000000-0000-0000-0000-0000000000d1';
SELECT pg_temp.expect_error($$UPDATE punches SET server_time = now() - interval '1 hour' WHERE id = '00000000-0000-0000-0000-0000000000d1'$$, 'punch time is immutable');
SELECT pg_temp.expect_error($$DELETE FROM punches WHERE id = '00000000-0000-0000-0000-0000000000d1'$$, 'punches cannot be deleted');

-- audit log append-only
INSERT INTO audit_logs (action, entity_type) VALUES ('CREATE', 'user');
SELECT pg_temp.expect_error($$INSERT INTO audit_logs (action, entity_type) VALUES ('EDIT_ATTENDANCE', 'attendance_day')$$, 'EDIT_ATTENDANCE needs reason');
SELECT pg_temp.expect_error($$UPDATE audit_logs SET action = 'X'$$, 'audit update refused');
SELECT pg_temp.expect_error($$DELETE FROM audit_logs$$, 'audit delete refused');

-- leave balance generated column + location ping partitions
INSERT INTO leave_types (id, code, name, yearly_quota) VALUES ('00000000-0000-0000-0000-0000000000e1', 'CL', 'Casual', 12);
INSERT INTO leave_balances (user_id, leave_type_id, year, opening, credited, used, adjusted) VALUES
  ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-0000000000e1', 2026, 2, 12, 3.5, -1);
DO $$ BEGIN
  ASSERT (SELECT balance FROM leave_balances WHERE year = 2026) = 9.5, 'balance = 2 + 12 - 1 - 3.5';
  RAISE NOTICE 'ok   leave balance is generated';
END $$;
INSERT INTO location_pings (user_id, location_enabled, captured_at) VALUES ('00000000-0000-0000-0000-000000000001', true, now());
DO $$ BEGIN
  ASSERT (SELECT tableoid::regclass::text FROM location_pings LIMIT 1) LIKE 'location_pings_20%', 'ping lands in a monthly partition';
  RAISE NOTICE 'ok   location pings partitioned by month';
END $$;

-- updated_at trigger for raw SQL updates (now() is fixed inside a transaction,
-- so try to write an old value and check the trigger replaced it)
UPDATE users SET designation = 'QA', updated_at = '2000-01-01' WHERE employee_code = 'T001';
DO $$ BEGIN
  ASSERT (SELECT updated_at FROM users WHERE employee_code = 'T001') = now(), 'updated_at set by trigger';
  RAISE NOTICE 'ok   updated_at trigger';
END $$;

ROLLBACK;
\echo 'All database constraint checks passed.'
