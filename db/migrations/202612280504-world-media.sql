ALTER TABLE clockgrove.rerun_budgets ADD COLUMN purpose text NOT NULL DEFAULT 'rerun' CHECK (purpose IN ('rerun','media'));
ALTER TABLE clockgrove.rerun_budgets DROP CONSTRAINT rerun_budgets_pkey,
  ADD PRIMARY KEY (tenant_id,world_id,purpose);

CREATE OR REPLACE FUNCTION clockgrove.configure_reruns(t text,w text,tl text,s text,allowance bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE OR NOT clockgrove.world_is_ready(t,w)
    OR NOT EXISTS (
      SELECT FROM clockgrove.world_memberships m
      WHERE m.tenant_id=t AND m.world_id=w AND m.timeline_id=tl AND m.space_id=s
        AND m.principal_id=clockgrove.runtime_principal_id() AND m.principal_id NOT LIKE 'system:%'
        AND 'owner'=ANY(m.roles) AND NOT ('actor'=ANY(m.roles)) AND clockgrove.membership_in_force(m)
      FOR SHARE OF m
    ) THEN RETURN false;
  END IF;
  INSERT INTO clockgrove.rerun_budgets(tenant_id,world_id,limit_microusd)
    VALUES (t,w,allowance)
    ON CONFLICT (tenant_id,world_id,purpose) DO UPDATE SET limit_microusd=excluded.limit_microusd;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION clockgrove.configure_reruns(text,text,text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.configure_reruns(text,text,text,text,bigint) TO clockgrove_runtime;

-- The world accounting principal reserves before dispatch. An interrupted batch keeps its hold.
CREATE OR REPLACE FUNCTION clockgrove.charge_reruns(t text,w text,charge bigint,settling boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.runtime_can_access(t,'operator_evidence') IS NOT TRUE
    OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w THEN RETURN false;
  END IF;
  UPDATE clockgrove.rerun_budgets SET charged_microusd=charged_microusd+charge
    WHERE tenant_id=t AND world_id=w
      AND purpose='rerun' AND CASE WHEN settling THEN charge<0 AND charge>=-charged_microusd
               ELSE charge>0 AND charge<=limit_microusd-charged_microusd END;
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION clockgrove.charge_reruns(text,text,bigint,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.charge_reruns(text,text,bigint,boolean) TO clockgrove_runtime;

-- Only the world accounting principal handles these opaque command frames. The runtime
-- resolves the player and moment, and checks current entitlement before releasing bytes.
CREATE TABLE clockgrove.world_media (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  purpose text NOT NULL DEFAULT 'media' CHECK (purpose='media'),
  dispatch uuid NOT NULL,
  holder text NOT NULL,
  medium text NOT NULL CHECK (medium IN ('picture','sound')),
  moment text NOT NULL,
  ceiling bigint NOT NULL CHECK (ceiling BETWEEN 1 AND 9007199254740991),
  pending boolean NOT NULL DEFAULT true,
  superseded boolean NOT NULL DEFAULT false,
  frame bytea CHECK (octet_length(frame) BETWEEN 1 AND 33554432), -- factory frameLimit
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '24 hours'),
  PRIMARY KEY (tenant_id,world_id,dispatch),
  FOREIGN KEY (tenant_id,world_id,purpose) REFERENCES clockgrove.rerun_budgets ON DELETE CASCADE
);
ALTER TABLE clockgrove.world_media ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.world_media FORCE ROW LEVEL SECURITY;
CREATE INDEX world_media_expiry ON clockgrove.world_media (tenant_id,world_id,expires_at);
CREATE INDEX world_media_attempt ON clockgrove.world_media (tenant_id,world_id,holder,medium,moment);
CREATE UNIQUE INDEX world_media_pending ON clockgrove.world_media (tenant_id,world_id,holder,medium)
  WHERE pending AND NOT superseded;
CREATE UNIQUE INDEX world_media_finished ON clockgrove.world_media (tenant_id,world_id,holder,medium,moment)
  WHERE frame IS NOT NULL;

CREATE FUNCTION clockgrove.begin_world_media(t text,w text,player text,kind text,m text,
  job uuid,allowance bigint,reserve bigint,automatic boolean)
RETURNS TABLE(status text, result bytea) LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.runtime_can_access(t,'operator_evidence') IS NOT TRUE
     OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w
     OR clockgrove.world_is_ready(t,w) IS NOT TRUE THEN
    RAISE EXCEPTION 'world media refused' USING ERRCODE='42501';
  END IF;
  -- The upsert locks this world's media account through lookup and admission.
  INSERT INTO clockgrove.rerun_budgets(tenant_id,world_id,purpose,limit_microusd)
    VALUES(t,w,'media',allowance)
    ON CONFLICT (tenant_id,world_id,purpose) DO UPDATE SET limit_microusd=excluded.limit_microusd;
  DELETE FROM clockgrove.world_media WHERE tenant_id=t AND world_id=w AND expires_at<=now();
  UPDATE clockgrove.world_media SET superseded=true
    WHERE tenant_id=t AND world_id=w AND holder=player AND medium=kind AND pending AND NOT superseded;
  SELECT frame INTO result FROM clockgrove.world_media
    WHERE tenant_id=t AND world_id=w AND holder=player AND medium=kind AND moment=m AND frame IS NOT NULL;
  IF FOUND THEN
    status := 'kept';
  ELSIF automatic AND EXISTS (SELECT FROM clockgrove.world_media
    WHERE tenant_id=t AND world_id=w AND holder=player AND medium=kind AND moment=m) THEN
    status := 'attempted';
  ELSE
    UPDATE clockgrove.rerun_budgets SET charged_microusd=charged_microusd+reserve
      WHERE tenant_id=t AND world_id=w AND purpose='media'
        AND reserve>0 AND reserve<=limit_microusd-charged_microusd;
    IF FOUND THEN
      INSERT INTO clockgrove.world_media(tenant_id,world_id,dispatch,holder,medium,moment,ceiling)
        VALUES(t,w,job,player,kind,m,reserve);
      status := 'reserved';
    ELSE
      status := 'spent';
    END IF;
  END IF;
  RETURN NEXT;
END $$;
REVOKE ALL ON FUNCTION clockgrove.begin_world_media(text,text,text,text,text,uuid,bigint,bigint,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.begin_world_media(text,text,text,text,text,uuid,bigint,bigint,boolean) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.finish_world_media(t text,w text,job uuid,cost bigint,answer bytea)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE held bigint; dropped boolean;
BEGIN
  IF clockgrove.runtime_can_access(t,'operator_evidence') IS NOT TRUE
     OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w THEN
    RAISE EXCEPTION 'world media refused' USING ERRCODE='42501';
  END IF;
  -- Lock in admission order. Consume the hold once, even when another request won delivery.
  PERFORM FROM clockgrove.rerun_budgets WHERE tenant_id=t AND world_id=w AND purpose='media' FOR UPDATE;
  UPDATE clockgrove.world_media SET pending=false,frame=CASE WHEN NOT superseded THEN answer END
    WHERE tenant_id=t AND world_id=w AND dispatch=job AND pending AND expires_at>now()
    RETURNING ceiling,superseded INTO held,dropped;
  IF NOT FOUND THEN RETURN false; END IF;
  IF cost BETWEEN 0 AND held THEN
    UPDATE clockgrove.rerun_budgets SET charged_microusd=charged_microusd-(held-cost)
      WHERE tenant_id=t AND world_id=w AND purpose='media';
  END IF;
  RETURN NOT dropped;
END $$;
REVOKE ALL ON FUNCTION clockgrove.finish_world_media(text,text,uuid,bigint,bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.finish_world_media(text,text,uuid,bigint,bytea) TO clockgrove_runtime;
