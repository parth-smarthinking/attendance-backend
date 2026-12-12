-- Several check-in / check-out sessions a day: time checked out between them is kept apart from breaks.
ALTER TABLE attendance_days ADD COLUMN away_minutes integer NOT NULL DEFAULT 0;
ALTER TABLE attendance_days ADD CONSTRAINT attendance_days_away_minutes_check CHECK (away_minutes >= 0);

-- Phone battery at each punch (location pings already carry it). Admins only.
ALTER TABLE punches ADD COLUMN battery_pct smallint;
ALTER TABLE punches ADD CONSTRAINT punches_battery_pct_check CHECK (battery_pct BETWEEN 0 AND 100);
