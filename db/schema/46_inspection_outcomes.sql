-- Operator evidence carries no world content and survives its target.
CREATE TABLE clockgrove.inspection_outcomes (
  tenant_id text,
  outcome_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  accessed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  principal_id text,
  world_id text,
  timeline_id text,
  space_hash text,
  operation text NOT NULL,
  status integer NOT NULL,
  allowed boolean NOT NULL,
  page jsonb NOT NULL,
  listed_world_ids text[] NOT NULL,
  copy_timeline_id text,
  conversation_shown boolean NOT NULL,
  calls jsonb NOT NULL,
  expires_at timestamptz
);
ALTER TABLE clockgrove.inspection_outcomes ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.inspection_outcomes FORCE ROW LEVEL SECURITY;

-- Even a missing credential needs a record. Never echo or persist unchecked
-- scope strings on a refusal. The caller gets no indication of scope existence.
CREATE FUNCTION clockgrove.record_inspection_outcome(
  who text, t text, w text, tl text, s text, op text, code integer,
  selection jsonb, listed text[], copy_id text, shown boolean, disclosures jsonb
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, clockgrove AS $$
BEGIN
  INSERT INTO clockgrove.inspection_outcomes
    (principal_id,tenant_id,world_id,timeline_id,space_hash,operation,status,allowed,
     page,listed_world_ids,copy_timeline_id,conversation_shown,calls)
  -- A successful read already proved its scope. Preserve it even when expiry
  -- commits between assembling the response and writing this outcome.
  SELECT who, CASE WHEN code BETWEEN 200 AND 299 THEN t ELSE target.tenant_id END,
         CASE WHEN code BETWEEN 200 AND 299 THEN w ELSE target.world_id END,
         CASE WHEN code BETWEEN 200 AND 299 THEN tl ELSE branch.timeline_id END, s,
         op, code, code BETWEEN 200 AND 299, selection, listed, copy_id, shown, disclosures
    FROM (VALUES (1)) seed(n)
    LEFT JOIN clockgrove.worlds target ON (target.tenant_id,target.world_id)=(t,w)
    LEFT JOIN clockgrove.timelines branch ON (branch.tenant_id,branch.world_id,branch.timeline_id)=
      (target.tenant_id,target.world_id,tl);
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.record_inspection_outcome(text,text,text,text,text,text,integer,jsonb,text[],text,boolean,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.record_inspection_outcome(text,text,text,text,text,text,integer,jsonb,text[],text,boolean,jsonb) TO clockgrove_runtime;

-- The deletion sweep locks worlds FOR UPDATE. Either it sees this insert or
-- we see a missing world, including a response completed after deletion.
CREATE FUNCTION clockgrove.set_inspection_expiry() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  PERFORM FROM clockgrove.worlds
    WHERE (tenant_id,world_id) = (NEW.tenant_id,NEW.world_id) FOR KEY SHARE;
  IF NOT FOUND THEN
    NEW.expires_at := NEW.accessed_at + interval '90 days';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.set_inspection_expiry() FROM PUBLIC;
CREATE TRIGGER inspection_outcome_expiry BEFORE INSERT ON clockgrove.inspection_outcomes
  FOR EACH ROW EXECUTE FUNCTION clockgrove.set_inspection_expiry();
CREATE TRIGGER inspector_access_expiry BEFORE INSERT ON clockgrove.inspector_accesses
  FOR EACH ROW EXECUTE FUNCTION clockgrove.set_inspection_expiry();

-- Run after the expiry and immutability triggers. Keep the shape required
-- by subject constraints, including the fixed agent-runs operation tags.
CREATE FUNCTION clockgrove.redact_inspector_access() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  IF TG_OP = 'UPDATE' OR NEW.expires_at IS NOT NULL THEN
    NEW.space_id := '[redacted]';
    IF NEW.command_id IS NOT NULL THEN NEW.command_id := '[redacted]'; END IF;
    IF NEW.entry_id IS NOT NULL AND NEW.subject <> 'agent-runs' THEN NEW.entry_id := '[redacted]'; END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.redact_inspector_access() FROM PUBLIC;
CREATE TRIGGER inspector_accesses_redact BEFORE INSERT OR UPDATE ON clockgrove.inspector_accesses
  FOR EACH ROW EXECUTE FUNCTION clockgrove.redact_inspector_access();

CREATE INDEX inspection_outcomes_live ON clockgrove.inspection_outcomes (tenant_id,world_id) WHERE expires_at IS NULL;
CREATE INDEX inspector_accesses_live ON clockgrove.inspector_accesses (tenant_id,world_id) WHERE expires_at IS NULL;
CREATE INDEX inspection_outcomes_due ON clockgrove.inspection_outcomes (expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX inspector_accesses_due ON clockgrove.inspector_accesses (expires_at) WHERE expires_at IS NOT NULL;

-- Whoever may delete a world has no right of their own to these records.
CREATE FUNCTION clockgrove.retire_world_inspections() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE deadline timestamptz := statement_timestamp() + interval '90 days';
BEGIN
  UPDATE clockgrove.inspection_outcomes SET expires_at = deadline
    WHERE (tenant_id,world_id) = (OLD.tenant_id,OLD.world_id) AND expires_at IS NULL;
  UPDATE clockgrove.inspector_accesses SET expires_at = deadline, space_id = '[redacted]'
    WHERE (tenant_id,world_id) = (OLD.tenant_id,OLD.world_id) AND expires_at IS NULL;
  RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.retire_world_inspections() FROM PUBLIC;
CREATE TRIGGER retire_world_inspections AFTER DELETE ON clockgrove.worlds
  FOR EACH ROW EXECUTE FUNCTION clockgrove.retire_world_inspections();

-- Scheduled only. Lock and delete the same tuples in one statement, so a
-- large live history needs neither a scan nor a join to the worlds table.
CREATE FUNCTION clockgrove.expire_inspections() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  stop_at timestamptz := clock_timestamp() + interval '1 second';
  batch_size constant integer := 100;
  outcomes integer;
  accesses integer;
BEGIN
  WHILE clock_timestamp() < stop_at LOOP
    DELETE FROM clockgrove.inspection_outcomes WHERE ctid = ANY(ARRAY(
      SELECT ctid FROM clockgrove.inspection_outcomes WHERE expires_at <= statement_timestamp()
        ORDER BY expires_at LIMIT batch_size FOR UPDATE SKIP LOCKED
    ));
    GET DIAGNOSTICS outcomes = ROW_COUNT;
    DELETE FROM clockgrove.inspector_accesses WHERE ctid = ANY(ARRAY(
      SELECT ctid FROM clockgrove.inspector_accesses WHERE expires_at <= statement_timestamp()
        ORDER BY expires_at LIMIT batch_size FOR UPDATE SKIP LOCKED
    ));
    GET DIAGNOSTICS accesses = ROW_COUNT;
    EXIT WHEN outcomes < batch_size AND accesses < batch_size;
  END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.expire_inspections() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.expire_inspections() TO clockgrove_runtime;
