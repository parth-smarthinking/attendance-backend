-- Location readings every 3 minutes while checked in (was 15). Only changes the old default, not a value an admin chose.
UPDATE settings SET value = '3'::jsonb, description = 'Minutes between location readings while checked in (also recorded without network or with location off)', updated_at = now()
WHERE key = 'ping_interval_min' AND value = '15'::jsonb;
