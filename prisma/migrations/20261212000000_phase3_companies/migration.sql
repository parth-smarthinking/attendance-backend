-- [P3] ORG-01 multi-company. Everything that exists today belongs to the default company.
CREATE TABLE "companies" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "code" VARCHAR(20) NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "companies_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "companies_code_key" ON "companies"("code");
CREATE TRIGGER companies_set_updated_at BEFORE UPDATE ON companies FOR EACH ROW EXECUTE FUNCTION set_updated_at();

INSERT INTO companies (id, code, name) VALUES ('00000000-0000-0000-0000-000000000001', 'DEFAULT', 'Default company');

-- Setup tables: the company is chosen by the application.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['users','departments','sites','shifts','holidays','leave_types','api_clients','webhooks','hrms_sync_runs'] LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN company_id UUID NOT NULL DEFAULT ''00000000-0000-0000-0000-000000000001''::uuid', t);
    EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE RESTRICT ON UPDATE CASCADE', t, t || '_company_id_fkey');
    EXECUTE format('CREATE INDEX %I ON %I (company_id)', t || '_company_id_idx', t);
  END LOOP;
END $$;

-- People's records: the company is always the person's, copied in by a trigger so no code path can get it wrong.
CREATE FUNCTION set_company_from_user() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.user_id IS NOT NULL THEN
    SELECT company_id INTO NEW.company_id FROM users WHERE id = NEW.user_id;
  END IF;
  RETURN NEW;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['attendance_days','punches','blocked_attempts','devices','leave_requests','leave_balances',
                           'regularization_requests','overtime_requests','alerts','notifications','location_pings'] LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN company_id UUID NOT NULL DEFAULT ''00000000-0000-0000-0000-000000000001''::uuid', t);
    EXECUTE format('CREATE INDEX %I ON %I (company_id)', t || '_company_id_idx', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT ON %I FOR EACH ROW EXECUTE FUNCTION set_company_from_user()', t || '_set_company', t);
  END LOOP;
END $$;

-- A person never changes company (their history would move with them).
CREATE FUNCTION users_company_is_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.company_id <> OLD.company_id THEN
    RAISE EXCEPTION 'users.company_id cannot change' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER users_company_fixed BEFORE UPDATE OF company_id ON users FOR EACH ROW EXECUTE FUNCTION users_company_is_fixed();

-- Webhooks only hear about their own company's people.
CREATE OR REPLACE FUNCTION queue_webhook_deliveries(event_name text, payload jsonb) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO webhook_deliveries (webhook_id, event, payload)
  SELECT w.id, event_name, payload FROM webhooks w
  WHERE w.is_active AND event_name = ANY (w.events)
    AND w.company_id = COALESCE((SELECT company_id FROM users WHERE id = (payload->>'user_id')::uuid),
                                '00000000-0000-0000-0000-000000000001'::uuid);
$$;

-- Names and codes of setup records are unique within a company, not across companies.
-- (People's employee code, phone and email stay unique everywhere: they are how people sign in.)
DROP INDEX "departments_name_key";
DROP INDEX "departments_code_key";
DROP INDEX "sites_code_key";
DROP INDEX "shifts_name_key";
DROP INDEX "leave_types_code_key";
DROP INDEX "holidays_holiday_date_site_id_key";
CREATE UNIQUE INDEX "departments_company_id_name_key" ON "departments"("company_id", "name");
CREATE UNIQUE INDEX "departments_company_id_code_key" ON "departments"("company_id", "code");
CREATE UNIQUE INDEX "sites_company_id_code_key" ON "sites"("company_id", "code");
CREATE UNIQUE INDEX "shifts_company_id_name_key" ON "shifts"("company_id", "name");
CREATE UNIQUE INDEX "leave_types_company_id_code_key" ON "leave_types"("company_id", "code");
CREATE UNIQUE INDEX "holidays_company_id_holiday_date_site_id_key" ON "holidays"("company_id", "holiday_date", "site_id") NULLS NOT DISTINCT;
