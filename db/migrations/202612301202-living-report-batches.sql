ALTER TABLE clockgrove.living_reports
  ADD COLUMN appended uuid[] NOT NULL DEFAULT '{}',
  DROP CONSTRAINT living_reports_operation_check,
  ADD CONSTRAINT living_reports_operation_check CHECK (operation IN ('not-understood','carried-on') OR operation ~ '^(play|shared)_[a-z0-9_]+$');

-- Passage changes the token's space but keeps the same world and timeline.
CREATE INDEX living_reports_append ON clockgrove.living_reports
  (tenant_id,world_id,timeline_id,principal_id,report_id);

-- Serialize concurrent batches on the original receipt. Only the caller's own
-- client evidence can change, without granting reads of operator evidence.
CREATE FUNCTION clockgrove.append_living_calls(w text, tl text, s text, persona text, report uuid, batch uuid, calls jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  t text := clockgrove.runtime_tenant_id();
  batches uuid[];
  origin text;
BEGIN
  BEGIN
    SELECT space_id, appended INTO STRICT origin, batches FROM clockgrove.living_reports
      WHERE clockgrove.has_runtime_context(t)
        AND (tenant_id,world_id,timeline_id,principal_id,report_id)
          = (t,w,tl,clockgrove.runtime_principal_id(),report)
        AND persona_id=persona AND operation <> 'carried-on'
      FOR UPDATE;
  EXCEPTION WHEN no_data_found OR too_many_rows THEN
    RETURN false;
  END;
  IF origin <> s AND NOT EXISTS (
    SELECT 1 FROM clockgrove.world_memberships m
      WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.principal_id,m.persona_id)
        = (t,w,tl,origin,clockgrove.runtime_principal_id(),persona)
        AND clockgrove.membership_in_force(m)
        AND 'runtime:world-command' = ANY(m.grants)
  ) THEN RETURN false; END IF;
  IF NOT batch = ANY(batches) THEN
    -- Bound owner reads to four request payloads per receipt, including the original.
    IF cardinality(batches) >= 3 THEN RETURN false; END IF;
    UPDATE clockgrove.living_reports
      SET receipt=jsonb_set(receipt,'{modelCalls}',(receipt->'modelCalls') || calls),
          appended=array_append(appended,batch)
      WHERE (tenant_id,world_id,timeline_id,space_id,principal_id,report_id)
        = (t,w,tl,origin,clockgrove.runtime_principal_id(),report);
  END IF;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.append_living_calls(text,text,text,text,uuid,uuid,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.append_living_calls(text,text,text,text,uuid,uuid,jsonb) TO clockgrove_runtime;
