-- What an owner follows is counted apart from what the owner reads.
ALTER TABLE clockgrove.inspector_accesses ADD COLUMN event_check boolean DEFAULT false NOT NULL;

CREATE FUNCTION clockgrove.inspector_allowance_spent(tenant text, principal text) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  -- Subscriptions repeat their check every 15 seconds. They spend an allowance of their own, 3,000 an
  -- hour (twelve followed kinds), so what an owner follows never stops the owner's own reading.
  SELECT (SELECT count(*) FROM (
            SELECT 1 FROM clockgrove.inspector_accesses AS recent
             WHERE recent.tenant_id = tenant AND recent.principal_id = principal
               AND recent.event_check = asked.event_check
               AND recent.accessed_at > statement_timestamp() - interval '1 hour'
             LIMIT asked.allowance
          ) AS window_rows) >= asked.allowance
    FROM (SELECT checking AS event_check, CASE WHEN checking THEN 3000 ELSE 300 END AS allowance
            FROM (SELECT coalesce(current_setting('app.inspector_event_check', true) = 'on', false) AS checking) AS setting
         ) AS asked;
$$;
REVOKE ALL ON FUNCTION clockgrove.inspector_allowance_spent(text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION clockgrove.inspector_access_admitted() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT NOT clockgrove.has_runtime_context(clockgrove.runtime_tenant_id())
      OR NOT clockgrove.inspector_allowance_spent(clockgrove.runtime_tenant_id(), clockgrove.runtime_principal_id());
$$;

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
  IF clockgrove.inspector_allowance_spent(tenant, principal) THEN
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
    subject, entry_id, event_check
  ) VALUES (
    tenant, principal, access_world_id, access_timeline_id, access_space_id, access_command_id,
    access_decision, access_reason_code, access_subject, access_entry_id,
    coalesce(current_setting('app.inspector_event_check', true) = 'on', false)
  );
  DELETE FROM clockgrove.inspector_accesses AS expired
   WHERE expired.tenant_id = tenant
     AND expired.access_id IN (
       SELECT candidate.access_id FROM clockgrove.inspector_accesses AS candidate
        WHERE candidate.tenant_id = tenant
          AND candidate.accessed_at < statement_timestamp() - interval '90 days'
        ORDER BY candidate.accessed_at
        LIMIT 100
        FOR UPDATE SKIP LOCKED
     );
END;
$$;
