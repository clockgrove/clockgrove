-- Only the world accounting principal handles these opaque command frames. The runtime
-- resolves the player and moment, and checks current entitlement before releasing bytes.
CREATE TABLE clockgrove.world_media (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  budget_world text NOT NULL,
  dispatch uuid NOT NULL,
  holder text NOT NULL,
  medium text NOT NULL CHECK (medium IN ('picture','sound')),
  moment text NOT NULL,
  ceiling bigint NOT NULL CHECK (ceiling BETWEEN 1 AND 9007199254740991),
  pending boolean NOT NULL DEFAULT true,
  superseded boolean NOT NULL DEFAULT false,
  frame bytea CHECK (octet_length(frame) BETWEEN 1 AND 33554432), -- factory frameLimit
  spent bigint CHECK (spent BETWEEN 0 AND ceiling),
  -- One current result or attempt marker per moment. Only replaced attempts expire,
  -- leaving time for a late settlement after the replacement was dispatched.
  expires_at timestamptz,
  reserved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id,world_id,dispatch),
  FOREIGN KEY (tenant_id,world_id) REFERENCES clockgrove.worlds
);
ALTER TABLE clockgrove.world_media ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.world_media FORCE ROW LEVEL SECURITY;
CREATE INDEX world_media_expiry ON clockgrove.world_media (tenant_id,world_id,expires_at) WHERE expires_at IS NOT NULL;
CREATE UNIQUE INDEX world_media_attempt ON clockgrove.world_media (tenant_id,world_id,holder,medium,moment)
  WHERE expires_at IS NULL;
CREATE UNIQUE INDEX world_media_pending ON clockgrove.world_media (tenant_id,world_id,holder,medium)
  WHERE pending AND NOT superseded;

CREATE FUNCTION clockgrove.begin_world_media(t text,w text,player text,kind text,m text,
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
REVOKE ALL ON FUNCTION clockgrove.begin_world_media(text,text,text,text,text,uuid,bigint,bigint,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.begin_world_media(text,text,text,text,text,uuid,bigint,bigint,boolean) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.finish_world_media(t text,w text,job uuid,cost bigint,answer bytea)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE held bigint; dropped boolean; town text;
BEGIN
  IF clockgrove.runtime_can_access(t,'operator_evidence') IS NOT TRUE
     OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w THEN
    RAISE EXCEPTION 'world media refused' USING ERRCODE='42501';
  END IF;
  -- Lock in admission order. Consume the hold once, even when another request won delivery.
  SELECT budget_world INTO town FROM clockgrove.world_media WHERE tenant_id=t AND world_id=w AND dispatch=job;
  PERFORM FROM clockgrove.rerun_budgets WHERE tenant_id=t AND world_id=town AND purpose='media' FOR UPDATE;
  UPDATE clockgrove.world_media SET pending=false,spent=CASE WHEN cost BETWEEN 0 AND ceiling THEN cost ELSE ceiling END,
    frame=CASE WHEN NOT superseded THEN answer END
    WHERE tenant_id=t AND world_id=w AND dispatch=job AND pending AND (expires_at IS NULL OR expires_at>now())
    RETURNING ceiling,superseded INTO held,dropped;
  IF NOT FOUND THEN RETURN false; END IF;
  IF cost BETWEEN 0 AND held THEN
    UPDATE clockgrove.rerun_budgets SET charged_microusd=charged_microusd-(held-cost)
      WHERE tenant_id=t AND world_id=town AND purpose='media';
  END IF;
  RETURN NOT dropped;
END $$;
REVOKE ALL ON FUNCTION clockgrove.finish_world_media(text,text,uuid,bigint,bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.finish_world_media(text,text,uuid,bigint,bytea) TO clockgrove_runtime;
