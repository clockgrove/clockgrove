CREATE TABLE clockgrove.referee_budgets (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  enabled boolean NOT NULL,
  -- Money crosses the TypeScript boundary as safe integer microdollars.
  limit_microusd bigint NOT NULL CHECK (limit_microusd BETWEEN 0 AND 9007199254740991),
  spent_microusd bigint NOT NULL DEFAULT 0 CHECK (spent_microusd BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY (tenant_id, world_id),
  FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove.worlds
);
ALTER TABLE clockgrove.referee_budgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.referee_budgets FORCE ROW LEVEL SECURITY;

CREATE FUNCTION clockgrove.configure_referee(t text,w text,active boolean,allowance bigint)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE OR NOT clockgrove.world_is_ready(t,w)
    OR NOT EXISTS (
      SELECT FROM clockgrove.world_memberships m
      JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
      WHERE m.tenant_id=t AND m.world_id=w AND l.kind='live' AND l.state='active'
        AND m.principal_id=clockgrove.runtime_principal_id() AND m.principal_id NOT LIKE 'system:%'
        AND 'owner'=ANY(m.roles) AND NOT ('actor'=ANY(m.roles)) AND clockgrove.membership_in_force(m)
      FOR SHARE OF m
    )
    -- A private world's referee spends the town's allowance, so it is set there.
    OR clockgrove.governing_world(t,w)<>w THEN
    RAISE EXCEPTION 'referee configuration refused' USING ERRCODE='42501';
  END IF;
  INSERT INTO clockgrove.referee_budgets(tenant_id,world_id,enabled,limit_microusd)
    VALUES (t,w,active,allowance)
    ON CONFLICT (tenant_id,world_id) DO UPDATE
      SET enabled=excluded.enabled,limit_microusd=excluded.limit_microusd;
END $$;
REVOKE ALL ON FUNCTION clockgrove.configure_referee(text,text,boolean,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.configure_referee(text,text,boolean,bigint) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.reserve_referee_model_call_result(
  t text,w text,tl text,p text,s text,membership text,persona text,charge bigint
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  budget clockgrove.referee_budgets%ROWTYPE;
  town text := clockgrove.governing_world(t,w);
BEGIN
  IF charge IS NULL OR charge NOT BETWEEN 1 AND 9007199254740991
    OR clockgrove.runtime_can_access(t,'public_scene') IS NOT TRUE
    OR clockgrove.visitor_authorized(t,w,tl,p,s,membership,persona) IS NOT TRUE THEN
    RETURN 'unavailable';
  END IF;
  -- A copy never spends the allowance, so its words are off rather than failing for now.
  IF NOT EXISTS (SELECT FROM clockgrove.timelines
      WHERE tenant_id=t AND world_id=w AND timeline_id=tl AND kind='live') THEN
    RETURN 'referee-off';
  END IF;
  SELECT * INTO budget FROM clockgrove.referee_budgets
    WHERE tenant_id=t AND world_id=town FOR UPDATE;
  IF NOT FOUND OR NOT budget.enabled THEN RETURN 'referee-off'; END IF;
  IF charge>budget.limit_microusd-budget.spent_microusd THEN RETURN 'referee-budget'; END IF;
  UPDATE clockgrove.referee_budgets SET spent_microusd=spent_microusd+charge
    WHERE tenant_id=t AND world_id=town;
  RETURN 'admitted';
END $$;
REVOKE ALL ON FUNCTION clockgrove.reserve_referee_model_call_result(text,text,text,text,text,text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.reserve_referee_model_call_result(text,text,text,text,text,text,text,bigint) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.reserve_referee_model_call(
  t text,w text,tl text,p text,s text,membership text,persona text,charge bigint
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  RETURN clockgrove.reserve_referee_model_call_result(t,w,tl,p,s,membership,persona,charge)='admitted';
END $$;
REVOKE ALL ON FUNCTION clockgrove.reserve_referee_model_call(text,text,text,text,text,text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.reserve_referee_model_call(text,text,text,text,text,text,text,bigint) TO clockgrove_runtime;
