CREATE TABLE location_ping_live_windows (
  user_id uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  emitted_at timestamptz NOT NULL
);

CREATE FUNCTION publish_attendance_live_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  event_name text := TG_ARGV[0];
BEGIN
  IF event_name = 'ping.received' THEN
    INSERT INTO location_ping_live_windows (user_id, emitted_at)
    VALUES (NEW.user_id, clock_timestamp())
    ON CONFLICT (user_id) DO UPDATE SET emitted_at = EXCLUDED.emitted_at
    WHERE location_ping_live_windows.emitted_at <= EXCLUDED.emitted_at - interval '1 minute';
    IF NOT FOUND THEN
      RETURN NEW;
    END IF;
  END IF;

  PERFORM pg_notify('attendance_live', json_build_object('event', event_name, 'id', NEW.id::text, 'user_id', NEW.user_id)::text);
  RETURN NEW;
END;
$$;

CREATE TRIGGER punches_publish_live AFTER INSERT ON punches
FOR EACH ROW EXECUTE FUNCTION publish_attendance_live_event('punch.created');

CREATE TRIGGER alerts_publish_live AFTER INSERT ON alerts
FOR EACH ROW EXECUTE FUNCTION publish_attendance_live_event('alert.created');

CREATE TRIGGER location_pings_publish_live AFTER INSERT ON location_pings
FOR EACH ROW EXECUTE FUNCTION publish_attendance_live_event('ping.received');

-- Precreate monthly UTC partitions. Recover months that accumulated rows in
-- the default partition while the worker was stopped.
CREATE OR REPLACE FUNCTION ensure_location_ping_partitions(months_ahead int DEFAULT 2)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  month_start date;
  starts_at timestamptz;
  ends_at timestamptz;
  partition_name text;
BEGIN
  PERFORM pg_advisory_xact_lock(52791, 1);
  FOR i IN 0..months_ahead LOOP
    month_start := (date_trunc('month', now() AT TIME ZONE 'UTC') + make_interval(months => i))::date;
    partition_name := format('location_pings_%s', to_char(month_start, 'YYYY_MM'));
    IF to_regclass(partition_name) IS NULL THEN
      starts_at := month_start::timestamp AT TIME ZONE 'UTC';
      ends_at := (month_start + interval '1 month') AT TIME ZONE 'UTC';
      LOCK TABLE ONLY location_pings IN ACCESS EXCLUSIVE MODE;
      EXECUTE format('CREATE TABLE %I (LIKE location_pings INCLUDING DEFAULTS INCLUDING CONSTRAINTS)', partition_name);
      EXECUTE format(
        'WITH moved AS (DELETE FROM location_pings_default WHERE received_at >= $1 AND received_at < $2 RETURNING *)
         INSERT INTO %I SELECT * FROM moved', partition_name) USING starts_at, ends_at;
      EXECUTE format('ALTER TABLE location_pings ATTACH PARTITION %I FOR VALUES FROM (%L) TO (%L)',
        partition_name, starts_at, ends_at);
    END IF;
  END LOOP;
END $$;

CREATE FUNCTION drop_expired_location_ping_partitions(cutoff timestamptz)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  child record;
BEGIN
  PERFORM pg_advisory_xact_lock(52791, 1);
  FOR child IN
    SELECT c.relname, n.nspname FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE i.inhparent = 'location_pings'::regclass AND c.relname ~ '^location_pings_[0-9]{4}_[0-9]{2}$'
  LOOP
    IF ((to_date(right(child.relname, 7), 'YYYY_MM') + interval '1 month') AT TIME ZONE 'UTC') <= cutoff THEN
      EXECUTE format('DROP TABLE %I.%I', child.nspname, child.relname);
    END IF;
  END LOOP;
END $$;

CREATE INDEX location_pings_day_captured_idx ON location_pings (attendance_day_id, captured_at DESC);
CREATE INDEX notifications_alert_pending_idx ON notifications (created_at) WHERE type = 'ALERT' AND sent_at IS NULL AND error IS NULL;
