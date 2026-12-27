-- Roles that only send messages, such as research's, send again.
CREATE OR REPLACE FUNCTION clockgrove.guard_dispatch_consumption() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'INSERT' AND NEW.consumed_at IS NOT NULL THEN
    RAISE EXCEPTION 'consumption requires canonical verification' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.consumed_at IS NOT NULL AND
     (NEW.consumed_at IS DISTINCT FROM OLD.consumed_at OR
      NEW.consumed_principal_id IS DISTINCT FROM OLD.consumed_principal_id) THEN
    -- Only an undo sends again, and only what another place's answer was taken back to. PostgreSQL asks for
    -- every function a condition names, so these stand apart: roles that only send may not call them.
    IF NOT (NEW.consumed_at IS NULL AND clockgrove.taking_back()
         AND clockgrove.lost_its_answer(OLD.tenant_id, OLD.event_id)) THEN
      RAISE EXCEPTION 'consumption disposition is immutable' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
