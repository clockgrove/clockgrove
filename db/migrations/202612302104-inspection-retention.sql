ALTER TABLE clockgrove.inspector_accesses ADD COLUMN expires_at timestamptz;
ALTER TABLE clockgrove.inspection_outcomes ADD COLUMN expires_at timestamptz;
DROP INDEX clockgrove.inspection_outcomes_age;
DROP TRIGGER inspector_accesses_immutable_rows ON clockgrove.inspector_accesses;

-- Branch retirement redacts selectors without starting the world deadline.
-- The following redaction trigger replaces command and entry after this guard.
CREATE TRIGGER inspector_accesses_immutable_rows BEFORE UPDATE ON clockgrove.inspector_accesses
FOR EACH ROW WHEN (OLD.expires_at IS NOT NULL
  OR NEW.space_id IS DISTINCT FROM '[redacted]'
  OR (NEW.expires_at IS NOT NULL AND NEW.expires_at <> statement_timestamp() + interval '90 days')
  OR (to_jsonb(OLD) - 'expires_at' - 'space_id') IS DISTINCT FROM (to_jsonb(NEW) - 'expires_at' - 'space_id'))
EXECUTE FUNCTION clockgrove.reject_journal_mutation();

DO $$
BEGIN
  EXECUTE replace(replace(pg_get_functiondef('clockgrove.retire_physical_branch'::regproc), $old$'clockgrove.inspector_accesses',$old$, ''), $old$      DELETE FROM clockgrove.inspector_accesses WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
$old$, $new$      UPDATE clockgrove.inspector_accesses SET space_id='[redacted]'
        WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch AND expires_at IS NULL;
$new$);
  EXECUTE replace(pg_get_functiondef('clockgrove.delete_kept_worlds'::regproc), $old$  d70 AS (DELETE FROM clockgrove.inspector_accesses WHERE tenant_id = t AND world_id = ANY (doomed)),
$old$, '');
END $$;

CREATE OR REPLACE FUNCTION clockgrove.record_inspector_access(access_world_id text, access_timeline_id text, access_space_id text, access_command_id text, access_decision text, access_reason_code text, access_subject text, access_entry_id text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  tenant text := clockgrove.runtime_tenant_id();
  principal text := clockgrove.runtime_principal_id();
BEGIN
  IF tenant IS NULL OR principal IS NULL THEN
    RAISE EXCEPTION 'inspector access requires installed authority' USING ERRCODE = '42501';
  END IF;
  IF access_decision IS DISTINCT FROM 'deny' AND NOT clockgrove.has_runtime_context(tenant) THEN
    RAISE EXCEPTION 'only a tenant member can be allowed' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM clockgrove.tenants WHERE tenant_id = tenant) THEN
    RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext(tenant || ':' || principal));
  IF (SELECT count(*) FROM (
        SELECT 1 FROM clockgrove.inspector_accesses AS recent
         WHERE recent.tenant_id = tenant AND recent.principal_id = principal
           AND recent.accessed_at > statement_timestamp() - interval '1 hour'
         LIMIT 300
      ) AS window_rows) >= 300 THEN
    IF access_decision IS DISTINCT FROM 'deny' THEN
      RAISE EXCEPTION 'inspector access rate limit reached' USING ERRCODE = 'CG013';
    END IF;
    -- Rerun denials remain auditable even when inspection is rate limited.
    IF access_subject IS DISTINCT FROM 'agent-runs' OR access_entry_id IS DISTINCT FROM 'rerun' THEN
      RETURN;
    END IF;
  END IF;
  INSERT INTO clockgrove.inspector_accesses (
    tenant_id, principal_id, world_id, timeline_id, space_id, command_id, decision, reason_code,
    subject, entry_id
  ) VALUES (
    tenant, principal, access_world_id, access_timeline_id, access_space_id, access_command_id,
    access_decision, access_reason_code, access_subject, access_entry_id
  );
END;
$$;
CREATE OR REPLACE FUNCTION clockgrove.record_inspection_outcome(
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

CREATE FUNCTION clockgrove.retire_world_inspections() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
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

-- Past deletion times are unavailable. Give orphaned evidence a full grace period.
UPDATE clockgrove.inspector_accesses a SET space_id = '[redacted]', expires_at = statement_timestamp() + interval '90 days'
  WHERE NOT EXISTS (SELECT FROM clockgrove.worlds w WHERE (w.tenant_id,w.world_id)=(a.tenant_id,a.world_id));
UPDATE clockgrove.inspection_outcomes a
  SET expires_at = (CASE WHEN world_id IS NULL THEN accessed_at ELSE statement_timestamp() END) + interval '90 days'
  WHERE NOT EXISTS (SELECT FROM clockgrove.worlds w WHERE (w.tenant_id,w.world_id)=(a.tenant_id,a.world_id));
