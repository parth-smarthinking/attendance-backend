ALTER TABLE user_shifts ADD COLUMN has_week_off_override boolean NOT NULL DEFAULT false;
UPDATE user_shifts SET has_week_off_override = true WHERE week_off_override IS NOT NULL;

CREATE TABLE shift_revisions (
  shift_id uuid NOT NULL REFERENCES shifts(id) ON DELETE CASCADE ON UPDATE CASCADE,
  effective_from date NOT NULL,
  name varchar(60) NOT NULL,
  start_time time(0) NOT NULL,
  end_time time(0) NOT NULL,
  is_night_shift boolean NOT NULL,
  grace_min smallint NOT NULL,
  half_day_min smallint NOT NULL,
  full_day_min smallint NOT NULL,
  early_checkin_min smallint,
  week_off_days smallint[] NOT NULL,
  PRIMARY KEY (shift_id, effective_from)
);

CREATE TABLE punch_request_results (
  user_id uuid NOT NULL,
  key uuid NOT NULL,
  punch_type punch_type NOT NULL,
  session_id uuid NOT NULL,
  device_uid varchar(128),
  expires_at timestamptz NOT NULL,
  outcome jsonb NOT NULL,
  PRIMARY KEY (user_id, key)
);

CREATE INDEX punch_request_results_expires_at_idx ON punch_request_results(expires_at);

CREATE OR REPLACE FUNCTION punches_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY['review_status','reviewed_by','reviewed_at','review_remark',
                          'selfie_key','selfie_deleted_at','updated_at'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF current_setting('app.allow_punch_purge', true) = 'on'
      AND OLD.server_time < statement_timestamp() - interval '7 years'
      AND OLD.selfie_key IS NULL THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'punches are append-only (delete refused)' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'punches are append-only (only review / selfie retention columns may change)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION audit_logs_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF current_setting('app.allow_audit_purge', true) = 'on'
      AND OLD.created_at < statement_timestamp() - interval '7 years' THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'audit_logs is append-only (%) refused', TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;
