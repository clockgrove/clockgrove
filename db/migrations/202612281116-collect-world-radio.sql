CREATE OR REPLACE FUNCTION clockgrove.begin_world_media(t text,w text,player text,kind text,m text,
  job uuid,allowance bigint,reserve bigint,automatic boolean)
RETURNS TABLE(status text, result bytea) LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE town text := clockgrove.governing_world(t,w); active boolean;
BEGIN
  IF clockgrove.runtime_can_access(t,'operator_evidence') IS NOT TRUE
     OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w
     OR clockgrove.world_is_ready(t,w) IS NOT TRUE THEN
    RAISE EXCEPTION 'world media refused' USING ERRCODE='42501';
  END IF;
  -- A collection cannot reserve, supersede or extend the lifetime of a job.
  IF job IS NULL THEN
    SELECT frame, pending AND NOT superseded AND reserved_at > clock_timestamp() - interval '5 minutes'
      INTO result, active FROM clockgrove.world_media
      WHERE tenant_id=t AND world_id=w AND holder=player AND medium=kind AND moment=m AND expires_at IS NULL;
    status := CASE WHEN result IS NOT NULL THEN 'kept' WHEN active THEN 'pending' ELSE 'refused' END;
    RETURN QUERY SELECT status, result;
    RETURN;
  END IF;
  -- The upsert locks this world's media account through lookup and admission.
  INSERT INTO clockgrove.rerun_budgets(tenant_id,world_id,purpose,limit_microusd)
    VALUES(t,town,'media',allowance)
    ON CONFLICT (tenant_id,world_id,purpose) DO UPDATE SET limit_microusd=excluded.limit_microusd;
  DELETE FROM clockgrove.world_media WHERE tenant_id=t AND world_id=w AND expires_at<=now();
  -- Cover the 190s factory deadline plus startup and settlement. A lost host
  -- must not prevent an explicit retry forever or permit an automatic retry.
  SELECT frame, pending AND NOT superseded AND reserved_at > clock_timestamp() - interval '5 minutes'
    INTO result, active FROM clockgrove.world_media
    WHERE tenant_id=t AND world_id=w AND holder=player AND medium=kind AND moment=m AND expires_at IS NULL;
  IF FOUND AND result IS NULL AND (automatic OR active) THEN
    status := CASE WHEN automatic THEN 'attempted' ELSE 'pending' END;
    RETURN QUERY SELECT status, result;
    RETURN;
  END IF;
  UPDATE clockgrove.world_media SET superseded=true
    WHERE tenant_id=t AND world_id=w AND holder=player AND medium=kind AND pending AND NOT superseded;
  IF result IS NOT NULL THEN
    status := 'kept';
  ELSE
    UPDATE clockgrove.rerun_budgets SET charged_microusd=charged_microusd+reserve
      WHERE tenant_id=t AND world_id=town AND purpose='media'
        AND reserve>0 AND reserve<=limit_microusd-charged_microusd;
    IF FOUND THEN
      UPDATE clockgrove.world_media SET expires_at=now()+interval '24 hours'
        WHERE tenant_id=t AND world_id=w AND holder=player AND medium=kind AND moment=m AND expires_at IS NULL;
      INSERT INTO clockgrove.world_media(tenant_id,world_id,dispatch,holder,medium,moment,ceiling,budget_world)
        VALUES(t,w,job,player,kind,m,reserve,town);
      status := 'reserved';
    ELSE
      status := 'spent';
    END IF;
  END IF;
  RETURN QUERY SELECT status, result;
END $$;
