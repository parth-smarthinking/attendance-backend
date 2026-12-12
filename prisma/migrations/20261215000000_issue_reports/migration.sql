-- "Report an issue" from the employee app, handled by their admin in the portal.
CREATE TYPE issue_category AS ENUM ('APP_PROBLEM', 'ATTENDANCE', 'LOCATION', 'DEVICE', 'OTHER');
CREATE TYPE issue_status AS ENUM ('OPEN', 'IN_PROGRESS', 'RESOLVED');

CREATE TABLE issue_reports (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id   UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001'::uuid REFERENCES companies(id),
  user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category     issue_category NOT NULL,
  description  VARCHAR(2000) NOT NULL,
  status       issue_status NOT NULL DEFAULT 'OPEN',
  platform     VARCHAR(20),
  device_model VARCHAR(120),
  os_version   VARCHAR(40),
  app_version  VARCHAR(40),
  admin_remark VARCHAR(1000),
  handled_by   UUID REFERENCES users(id) ON DELETE SET NULL,
  resolved_at  TIMESTAMPTZ(6),
  created_at   TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT issue_reports_description CHECK (length(trim(description)) > 0)
);
CREATE INDEX issue_reports_company_status_idx ON issue_reports(company_id, status, created_at DESC);
CREATE INDEX issue_reports_user_idx ON issue_reports(user_id, created_at DESC);
CREATE TRIGGER issue_reports_set_company BEFORE INSERT ON issue_reports FOR EACH ROW EXECUTE FUNCTION set_company_from_user();
CREATE TRIGGER issue_reports_set_updated_at BEFORE UPDATE ON issue_reports FOR EACH ROW EXECUTE FUNCTION set_updated_at();
