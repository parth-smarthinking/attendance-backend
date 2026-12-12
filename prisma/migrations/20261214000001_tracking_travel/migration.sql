-- A checked-in employee's pings stopped arriving (app closed, phone off, battery saver or no network).
ALTER TYPE alert_type ADD VALUE IF NOT EXISTS 'LOCATION_SIGNAL_LOST';

-- Travel requests: an employee asks their admin before travelling to one or more places.
CREATE TABLE travel_requests (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001'::uuid REFERENCES companies(id),
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  start_date      DATE NOT NULL,
  end_date        DATE NOT NULL,
  purpose         VARCHAR(500) NOT NULL,
  status          request_status NOT NULL DEFAULT 'PENDING',
  approver_id     UUID REFERENCES users(id) ON DELETE SET NULL,
  approver_remark VARCHAR(255),
  decided_at      TIMESTAMPTZ(6),
  created_at      TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT travel_requests_dates CHECK (end_date >= start_date AND end_date - start_date <= 30)
);
CREATE INDEX travel_requests_user_dates_idx ON travel_requests(user_id, start_date);
CREATE INDEX travel_requests_status_idx ON travel_requests(status);
CREATE INDEX travel_requests_company_id_idx ON travel_requests(company_id);
CREATE TRIGGER travel_requests_set_company BEFORE INSERT ON travel_requests FOR EACH ROW EXECUTE FUNCTION set_company_from_user();
CREATE TRIGGER travel_requests_set_updated_at BEFORE UPDATE ON travel_requests FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Each place on the trip: an existing site, or any other place picked on the map.
CREATE TABLE travel_destinations (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  travel_request_id UUID NOT NULL REFERENCES travel_requests(id) ON DELETE CASCADE,
  seq               SMALLINT NOT NULL,
  site_id           UUID REFERENCES sites(id) ON DELETE SET NULL,
  name              VARCHAR(120) NOT NULL,
  address           VARCHAR(255),
  latitude          NUMERIC(9, 6),
  longitude         NUMERIC(9, 6),
  radius_m          INTEGER NOT NULL DEFAULT 500,
  CONSTRAINT travel_destinations_seq_key UNIQUE (travel_request_id, seq),
  CONSTRAINT travel_destinations_place CHECK (site_id IS NOT NULL OR (latitude IS NOT NULL AND longitude IS NOT NULL)),
  CONSTRAINT travel_destinations_radius CHECK (radius_m BETWEEN 50 AND 5000)
);

-- Where a travel-day punch was made, and which trip a day belongs to.
ALTER TABLE punches ADD COLUMN travel_destination_id UUID REFERENCES travel_destinations(id) ON DELETE SET NULL;
ALTER TABLE attendance_days ADD COLUMN travel_request_id UUID REFERENCES travel_requests(id) ON DELETE SET NULL;
