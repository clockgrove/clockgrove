ALTER TABLE clockgrove.usage_reservations ADD COLUMN referee_ceiling_microusd bigint;

CREATE FUNCTION clockgrove.admit_referee_usage(t text,w text,tl text,p text,s text,m text,v text,
  charge bigint,invocation uuid,screen text)
RETURNS TABLE(decision text,cause text,hook_id text,hook_url text,principal_id text,persona_id text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  answer text;
BEGIN
  IF invocation IS NULL OR charge IS NULL OR clockgrove.has_runtime_context(t) IS NOT TRUE THEN
    RAISE EXCEPTION 'referee admission refused' USING ERRCODE='42501';
  END IF;
  PERFORM clockgrove.usage_admission_lock(t,w);
  IF screen IS NULL THEN
    answer := clockgrove.reserve_referee_model_call_result(t,w,tl,p,s,m,v,charge);
    IF answer <> 'admitted' THEN
      decision := 'skipped';
      cause := answer;
      RETURN QUERY SELECT decision,cause,hook_id,hook_url,principal_id,persona_id;
      RETURN;
    END IF;
  ELSE
    answer := clockgrove.claim_hint(t,w,tl,p,s,m,v,screen,invocation,charge);
    IF answer <> 'claimed' OR NOT EXISTS (
      SELECT FROM clockgrove.hint_rulings h
      WHERE (h.tenant_id,h.town_id,h.principal_id,h.screen,h.claim)=
        (t,clockgrove.governing_world(t,w),clockgrove.runtime_principal_id(),admit_referee_usage.screen,invocation)
        AND h.ruling IS NULL) THEN
      decision := 'skipped';
      cause := answer;
      RETURN QUERY SELECT decision,cause,hook_id,hook_url,principal_id,persona_id;
      RETURN;
    END IF;
  END IF;

  -- Space admission tolerates duplicate keys. Never attach a new charge to an existing hold.
  IF EXISTS (SELECT FROM clockgrove.usage_reservations r WHERE r.tenant_id=t
    AND r.session_id='private_referee:' || invocation::text
    AND r.category='model_call' AND r.source='private_referee') THEN
    RAISE EXCEPTION 'duplicate referee invocation' USING ERRCODE='23505';
  END IF;
  SELECT a.* INTO STRICT decision,cause,hook_id,hook_url,principal_id,persona_id
    FROM clockgrove.admit_space_usage(t,w,tl,s,'private_referee',invocation::text) a;
  IF decision='refused' THEN
    -- Roll back the claim and budget debit while retaining the admission result.
    RAISE EXCEPTION 'referee usage refused' USING ERRCODE='CG065';
  END IF;
  UPDATE clockgrove.usage_reservations r SET referee_ceiling_microusd=charge
    WHERE r.tenant_id=t AND r.session_id='private_referee:' || invocation::text
      AND r.category='model_call' AND r.source='private_referee'
      AND r.world_id=w AND r.timeline_id=tl AND r.space_id=s
      AND r.principal_id=clockgrove.runtime_principal_id() AND r.referee_ceiling_microusd IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'missing referee hold'; END IF;
  RETURN QUERY SELECT decision,cause,hook_id,hook_url,principal_id,persona_id;
EXCEPTION WHEN SQLSTATE 'CG065' THEN
  RETURN QUERY SELECT decision,cause,hook_id,hook_url,principal_id,persona_id;
END $$;

CREATE FUNCTION clockgrove.settle_referee_usage(t text,w text,tl text,s text,invocation uuid,
  c bigint,i bigint,o bigint,actual bigint)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  held bigint;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE OR actual < 0 OR c < 0 OR i < 0 OR o < 0 THEN
    RAISE EXCEPTION 'referee settlement refused' USING ERRCODE='42501';
  END IF;
  PERFORM clockgrove.usage_admission_lock(t,w);
  SELECT r.referee_ceiling_microusd INTO held FROM clockgrove.usage_reservations r
    WHERE r.tenant_id=t AND r.session_id='private_referee:' || invocation::text
      AND r.category='model_call' AND r.source='private_referee'
      AND r.world_id=w AND r.timeline_id=tl AND r.space_id=s
      AND r.principal_id=clockgrove.runtime_principal_id() FOR UPDATE;
  IF held IS NULL THEN RETURN; END IF;
  PERFORM clockgrove.settle_space_usage(t,w,tl,s,'private_referee',invocation::text,c,i,o);
  IF actual < held THEN
    UPDATE clockgrove.referee_budgets SET spent_microusd=spent_microusd-(held-actual)
      WHERE tenant_id=t AND world_id=clockgrove.governing_world(t,w);
  END IF;
END $$;

REVOKE ALL ON FUNCTION
  clockgrove.admit_referee_usage(text,text,text,text,text,text,text,bigint,uuid,text),
  clockgrove.settle_referee_usage(text,text,text,text,uuid,bigint,bigint,bigint,bigint)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  clockgrove.admit_referee_usage(text,text,text,text,text,text,text,bigint,uuid,text),
  clockgrove.settle_referee_usage(text,text,text,text,uuid,bigint,bigint,bigint,bigint)
  TO clockgrove_runtime;
