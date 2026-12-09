-- [P3] INT-02 outgoing webhooks. Events are queued into webhook_deliveries by triggers, in the same
-- transaction as the change, so a crash can never lose or invent an event. The worker
-- (webhook-delivery job) signs and sends them, with 3 retries.

CREATE FUNCTION queue_webhook_deliveries(event_name text, payload jsonb) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO webhook_deliveries (webhook_id, event, payload)
  SELECT id, event_name, payload FROM webhooks WHERE is_active AND event_name = ANY (events);
$$;

CREATE FUNCTION webhooks_punch_created() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM webhooks WHERE is_active AND 'punch.created' = ANY (events)) THEN
    PERFORM queue_webhook_deliveries('punch.created', jsonb_build_object(
      'punch_id', NEW.id,
      'user_id', NEW.user_id,
      'employee_code', (SELECT employee_code FROM users WHERE id = NEW.user_id),
      'punch_type', NEW.punch_type,
      'source', NEW.source,
      'server_time', NEW.server_time,
      'site_id', NEW.site_id,
      'site_name', (SELECT name FROM sites WHERE id = NEW.site_id),
      'latitude', NEW.latitude,
      'longitude', NEW.longitude,
      'distance_from_site_m', NEW.distance_from_site_m,
      'is_offline', NEW.is_offline,
      'review_status', NEW.review_status));
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER punches_queue_webhooks AFTER INSERT ON punches
FOR EACH ROW EXECUTE FUNCTION webhooks_punch_created();

CREATE FUNCTION webhooks_leave_approved() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status <> 'APPROVED' OR (TG_OP = 'UPDATE' AND OLD.status = 'APPROVED') THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM webhooks WHERE is_active AND 'leave.approved' = ANY (events)) THEN
    PERFORM queue_webhook_deliveries('leave.approved', (
      SELECT jsonb_build_object(
        'leave_request_id', NEW.id,
        'user_id', NEW.user_id,
        'employee_code', u.employee_code,
        'leave_type_code', t.code,
        'leave_type_name', t.name,
        'is_paid', t.is_paid,
        'from_date', NEW.from_date,
        'to_date', NEW.to_date,
        'days', NEW.days,
        'is_half_day', NEW.is_half_day,
        'half_day_part', NEW.half_day_part,
        'approver_id', NEW.approver_id,
        'decided_at', NEW.decided_at)
      FROM users u, leave_types t WHERE u.id = NEW.user_id AND t.id = NEW.leave_type_id));
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER leave_requests_queue_webhooks AFTER INSERT OR UPDATE OF status ON leave_requests
FOR EACH ROW EXECUTE FUNCTION webhooks_leave_approved();

CREATE FUNCTION webhooks_alert_created() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM webhooks WHERE is_active AND 'alert.created' = ANY (events)) THEN
    PERFORM queue_webhook_deliveries('alert.created', jsonb_build_object(
      'alert_id', NEW.id,
      'alert_type', NEW.alert_type,
      'severity', NEW.severity,
      'user_id', NEW.user_id,
      'employee_code', (SELECT employee_code FROM users WHERE id = NEW.user_id),
      'site_id', NEW.site_id,
      'message', NEW.message,
      'created_at', NEW.created_at));
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER alerts_queue_webhooks AFTER INSERT ON alerts
FOR EACH ROW EXECUTE FUNCTION webhooks_alert_created();
