CREATE FUNCTION clockgrove.reserve_referee_model_call_result(
  t text,w text,tl text,p text,s text,membership text,persona text,charge bigint
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE budget clockgrove.referee_budgets%ROWTYPE;
BEGIN
  IF charge IS NULL OR charge NOT BETWEEN 1 AND 9007199254740991
    OR clockgrove.runtime_can_access(t,'public_scene') IS NOT TRUE
    OR NOT EXISTS (SELECT FROM clockgrove.timelines
      WHERE tenant_id=t AND world_id=w AND timeline_id=tl AND kind='live')
    OR clockgrove.visitor_authorized(t,w,tl,p,s,membership,persona) IS NOT TRUE THEN
    RETURN 'unavailable';
  END IF;
  SELECT * INTO budget FROM clockgrove.referee_budgets
    WHERE tenant_id=t AND world_id=w FOR UPDATE;
  IF NOT FOUND OR NOT budget.enabled THEN RETURN 'referee-off'; END IF;
  IF charge>budget.limit_microusd-budget.spent_microusd THEN RETURN 'referee-budget'; END IF;
  UPDATE clockgrove.referee_budgets SET spent_microusd=spent_microusd+charge
    WHERE tenant_id=t AND world_id=w;
  RETURN 'admitted';
END $$;
REVOKE ALL ON FUNCTION clockgrove.reserve_referee_model_call_result(text,text,text,text,text,text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.reserve_referee_model_call_result(text,text,text,text,text,text,text,bigint) TO clockgrove_runtime;

CREATE OR REPLACE FUNCTION clockgrove.reserve_referee_model_call(
  t text,w text,tl text,p text,s text,membership text,persona text,charge bigint
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  RETURN clockgrove.reserve_referee_model_call_result(t,w,tl,p,s,membership,persona,charge)='admitted';
END $$;
REVOKE ALL ON FUNCTION clockgrove.reserve_referee_model_call(text,text,text,text,text,text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.reserve_referee_model_call(text,text,text,text,text,text,text,bigint) TO clockgrove_runtime;
