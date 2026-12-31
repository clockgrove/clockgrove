
-- The queue forgets refusals without receipts. Serialize a late report with settlement
-- on the queue row, so either the insert or the settling transaction records the code.
CREATE INDEX living_reports_waiting ON clockgrove.living_reports (tenant_id, (receipt->>'commandId'))
  WHERE receipt->>'status' = 'waiting';

CREATE FUNCTION clockgrove.report_waiting_refusal() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  code text;
BEGIN
  IF TG_TABLE_NAME = 'living_reports' THEN
    SELECT w.refusal->>'code' INTO code FROM clockgrove.waiting_acts w
      WHERE (w.tenant_id,w.world_id,w.timeline_id,w.space_id,w.principal_id,w.persona_id,w.command_id)
          = (NEW.tenant_id,NEW.world_id,NEW.timeline_id,NEW.space_id,NEW.principal_id,NEW.persona_id,NEW.receipt->>'commandId')
      FOR SHARE;
    IF code IS NOT NULL THEN
      NEW.receipt := NEW.receipt || jsonb_build_object('status','refused','code',code);
    END IF;
  ELSE
    UPDATE clockgrove.living_reports r
      SET receipt = receipt || jsonb_build_object('status','refused','code',NEW.refusal->>'code')
      WHERE receipt->>'status' = 'waiting'
        AND (r.tenant_id,r.world_id,r.timeline_id,r.space_id,r.principal_id,r.persona_id,r.receipt->>'commandId')
          = (NEW.tenant_id,NEW.world_id,NEW.timeline_id,NEW.space_id,NEW.principal_id,NEW.persona_id,NEW.command_id);
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.report_waiting_refusal() FROM PUBLIC;

CREATE TRIGGER living_report_wait BEFORE INSERT ON clockgrove.living_reports
  FOR EACH ROW WHEN (NEW.receipt->>'status' = 'waiting')
  EXECUTE FUNCTION clockgrove.report_waiting_refusal();
CREATE TRIGGER waiting_act_report AFTER UPDATE OF refusal ON clockgrove.waiting_acts
  FOR EACH ROW WHEN (NEW.refusal IS NOT NULL)
  EXECUTE FUNCTION clockgrove.report_waiting_refusal();

UPDATE clockgrove.living_reports r
  SET receipt = receipt || jsonb_build_object('status','refused','code',w.refusal->>'code')
  FROM clockgrove.waiting_acts w
  WHERE receipt->>'status' = 'waiting' AND w.refusal IS NOT NULL
    AND (r.tenant_id,r.world_id,r.timeline_id,r.space_id,r.principal_id,r.persona_id,r.receipt->>'commandId')
      = (w.tenant_id,w.world_id,w.timeline_id,w.space_id,w.principal_id,w.persona_id,w.command_id);
