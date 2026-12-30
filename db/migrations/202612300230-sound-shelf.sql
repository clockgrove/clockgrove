ALTER TABLE clockgrove.media_shelf
  DROP CONSTRAINT media_shelf_kind_check,
  DROP CONSTRAINT media_shelf_shape,
  ADD CHECK (kind IN ('painting','reader','sound')),
  ADD COLUMN sound_name text,
  ADD COLUMN sound_model text,
  ADD COLUMN sound_type text,
  ADD CONSTRAINT media_shelf_shape CHECK (
    (kind='painting' AND state<>'qualified' AND dispatch IS NOT NULL AND ceiling IS NOT NULL
      AND place IS NOT NULL AND light IS NOT NULL AND scene IS NOT NULL)
    OR (kind='sound' AND state='kept' AND dispatch IS NULL AND ceiling IS NULL AND spent=0
      AND origin_world=world_id AND budget_world=world_id AND holder IS NULL
      AND sound_name IS NOT NULL AND sound_model IS NOT NULL AND sound_type IS NOT NULL
      AND place IS NULL AND light IS NULL AND scene IS NULL)
    OR (kind='reader' AND state='qualified' AND dispatch IS NULL AND ceiling IS NULL AND spent=0
      AND origin_world=world_id AND budget_world=world_id AND holder IS NULL
      AND place IS NULL AND light IS NULL AND scene IS NULL)
  );

-- Only an admitted sound dispatch can use its budget town's recordings.
CREATE FUNCTION clockgrove.read_media_sounds(t text,w text,job uuid,model text,held jsonb)
RETURNS TABLE(town text,name text,recording bytea)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.runtime_can_access(t,'operator_evidence') IS NOT TRUE
     OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w THEN
    RAISE EXCEPTION 'sound shelf refused' USING ERRCODE='42501';
  END IF;
  -- Always identify the town, even when the caller already holds every recording.
  RETURN QUERY SELECT m.budget_world,s.sound_name,s.frame
    FROM clockgrove.world_media m LEFT JOIN clockgrove.media_shelf s
      ON s.tenant_id=m.tenant_id AND s.world_id=m.budget_world
      AND s.kind='sound' AND s.sound_model=model
      AND NOT coalesce((held->m.budget_world) ? s.sound_name,false)
    WHERE m.tenant_id=t AND m.world_id=w AND m.dispatch=job AND m.medium='sound' AND m.pending;
END $$;
REVOKE ALL ON FUNCTION clockgrove.read_media_sounds(text,text,uuid,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.read_media_sounds(text,text,uuid,text,jsonb) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.keep_media_sounds(t text,w text,job uuid,model text,made jsonb)
RETURNS TABLE(name text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.runtime_can_access(t,'operator_evidence') IS NOT TRUE
     OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w THEN
    RAISE EXCEPTION 'sound shelf refused' USING ERRCODE='42501';
  END IF;
  RETURN QUERY INSERT INTO clockgrove.media_shelf
    (tenant_id,world_id,kind,key,origin_world,budget_world,state,spent,frame,personas,things,
     sound_name,sound_model,sound_type)
    SELECT t,m.budget_world,'sound',r->>'key',m.budget_world,m.budget_world,'kept',0,
      decode(r->>'data','base64'),'{}','{}',r->>'name',model,r->>'type'
    FROM clockgrove.world_media m CROSS JOIN jsonb_array_elements(made) r
    WHERE m.tenant_id=t AND m.world_id=w AND m.dispatch=job AND m.medium='sound' AND m.pending
    ORDER BY r->>'key'
    ON CONFLICT (tenant_id,world_id,kind,key) DO NOTHING RETURNING sound_name;
END $$;
REVOKE ALL ON FUNCTION clockgrove.keep_media_sounds(text,text,uuid,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.keep_media_sounds(text,text,uuid,text,jsonb) TO clockgrove_runtime;
