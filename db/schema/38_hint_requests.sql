-- A kept world restarts under a fresh id. Only the opaque screen key and ruling
-- belong to its governing town. A player has a new public id in each world, so a
-- ruling names only their principal. The town retains no candidate or knowledge list.
CREATE TABLE clockgrove.hint_rulings (
  tenant_id text NOT NULL,
  town_id text NOT NULL,
  principal_id text NOT NULL,
  screen text NOT NULL,
  claim uuid NOT NULL,
  ruling text,
  PRIMARY KEY (tenant_id,town_id,principal_id,screen),
  FOREIGN KEY (tenant_id,town_id) REFERENCES clockgrove.worlds ON DELETE CASCADE
);
ALTER TABLE clockgrove.hint_rulings ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.hint_rulings FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.hint_requests (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  principal_id text NOT NULL,
  persona_id text NOT NULL,
  position bigint GENERATED ALWAYS AS IDENTITY,
  game_id text,
  level text CHECK (level IN ('nudge','pointer','answer')),
  words text NOT NULL,
  cost integer NOT NULL CHECK (cost >= 0),
  outcome text NOT NULL CHECK (outcome IN ('given','quoted','withheld','refused')),
  ruling text NOT NULL,
  progress jsonb,
  PRIMARY KEY (tenant_id,world_id,timeline_id,position),
  FOREIGN KEY (tenant_id,world_id,timeline_id) REFERENCES clockgrove.timelines(tenant_id,world_id,timeline_id) ON DELETE CASCADE
);
CREATE INDEX hint_player_page ON clockgrove.hint_requests
  (tenant_id,world_id,timeline_id,principal_id,persona_id,position);
CREATE INDEX hint_last_given ON clockgrove.hint_requests
  (tenant_id,world_id,timeline_id,principal_id,persona_id,game_id,position)
  WHERE progress IS NOT NULL;
ALTER TABLE clockgrove.hint_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.hint_requests FORCE ROW LEVEL SECURITY;

-- Claim and reserve together before dispatch. A crash after dispatch cannot
-- safely be retried. An unfinished claim therefore withholds.
CREATE FUNCTION clockgrove.claim_hint(t text,w text,tl text,p text,s text,m text,v text,
  key_hash text, ticket uuid, charge bigint)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  town text := clockgrove.governing_world(t,w);
  who text := clockgrove.runtime_principal_id();
  answer text;
BEGIN
  IF clockgrove.runtime_can_access(t,'public_scene') IS NOT TRUE
    OR clockgrove.visitor_authorized(t,w,tl,p,s,m,v) IS NOT TRUE THEN
    RAISE EXCEPTION 'hint refused' USING ERRCODE='42501';
  END IF;
  IF charge IS NOT NULL AND NOT EXISTS (SELECT FROM clockgrove.referee_budgets
    WHERE tenant_id=t AND world_id=town AND enabled) THEN RETURN 'referee-off'; END IF;
  INSERT INTO clockgrove.hint_rulings VALUES (t,town,who,key_hash,ticket,NULL)
    ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN
    SELECT ruling INTO answer FROM clockgrove.hint_rulings
      WHERE (tenant_id,town_id,principal_id,screen)=(t,town,who,key_hash);
    RETURN coalesce(answer,'pending');
  END IF;
  IF charge IS NOT NULL THEN
    answer := clockgrove.reserve_referee_model_call_result(t,w,tl,p,s,m,v,charge);
    IF answer <> 'admitted' THEN
      DELETE FROM clockgrove.hint_rulings
        WHERE (tenant_id,town_id,principal_id,screen)=(t,town,who,key_hash);
      RETURN answer;
    END IF;
  END IF;
  RETURN 'claimed';
END $$;

-- The owner history view never includes the player's pending step.
CREATE FUNCTION clockgrove.previous_hint(t text,w text,tl text,p text,s text,m text,v text,game text)
RETURNS TABLE (strength text, progress jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.runtime_can_access(t,'public_scene') IS NOT TRUE
    OR clockgrove.visitor_authorized(t,w,tl,p,s,m,v) IS NOT TRUE THEN
    RAISE EXCEPTION 'hint refused' USING ERRCODE='42501';
  END IF;
  RETURN QUERY SELECT r.level,r.progress FROM clockgrove.hint_requests r
    WHERE (r.tenant_id,r.world_id,r.timeline_id,r.principal_id,r.persona_id,r.game_id)=
      (t,w,tl,clockgrove.runtime_principal_id(),v,game) AND r.progress IS NOT NULL
    ORDER BY r.position DESC LIMIT 1;
END $$;

CREATE FUNCTION clockgrove.record_hint(t text,w text,tl text,p text,s text,m text,v text,
  game text, strength text, reply text, price integer, result text, decision text,
  key_hash text, ticket uuid, step jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  who text := clockgrove.runtime_principal_id();
BEGIN
  IF clockgrove.runtime_can_access(t,'public_scene') IS NOT TRUE
    OR clockgrove.visitor_authorized(t,w,tl,p,s,m,v) IS NOT TRUE THEN
    RETURN false;
  END IF;
  IF ticket IS NOT NULL THEN
    -- A failed call belongs in history but leaves no verdict to reuse.
    IF decision IN ('failed','invalid','referee-budget') OR decision ~ '^(usage_|world_mode_)' THEN
      DELETE FROM clockgrove.hint_rulings
        WHERE (tenant_id,town_id,principal_id,screen,claim)=
          (t,clockgrove.governing_world(t,w),who,key_hash,ticket) AND ruling IS NULL;
    ELSE
      UPDATE clockgrove.hint_rulings SET ruling=decision
        WHERE (tenant_id,town_id,principal_id,screen,claim)=
          (t,clockgrove.governing_world(t,w),who,key_hash,ticket) AND ruling IS NULL;
    END IF;
    IF NOT FOUND THEN RAISE EXCEPTION 'missing hint claim'; END IF;
  END IF;
  INSERT INTO clockgrove.hint_requests
    (tenant_id,world_id,timeline_id,principal_id,persona_id,game_id,level,words,cost,outcome,ruling,progress)
    VALUES (t,w,tl,who,v,game,strength,reply,price,result,decision,step);
  RETURN true;
END $$;

CREATE FUNCTION clockgrove.hint_history(t text,w text,tl text,s text,m text,v text,prior bigint)
RETURNS TABLE ("position" text, "personaId" text, "gameId" text, level text, "text" text,
  cost integer, outcome text, ruling text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  who text := clockgrove.runtime_principal_id();
  owns boolean;
  see_all boolean;
BEGIN
  IF clockgrove.runtime_can_access(t,'public_scene') IS NOT TRUE OR NOT EXISTS (
    SELECT FROM clockgrove.timeline_partitions h WHERE (h.tenant_id,h.world_id,h.timeline_id,h.space_id)=(t,w,tl,s)
      AND clockgrove.visitor_authorized(t,w,tl,h.partition_id,s,m,v,NULL,NULL,'runtime:world-observe')
  ) THEN RAISE EXCEPTION 'hint history refused' USING ERRCODE='42501'; END IF;
  owns := EXISTS (
    SELECT FROM clockgrove.world_memberships a
      WHERE (a.tenant_id,a.world_id,a.timeline_id,a.membership_id,a.principal_id,a.persona_id)=(t,w,tl,m,who,v)
        AND 'owner'=ANY(a.roles) AND clockgrove.membership_in_force(a));
  see_all := owns OR w=ANY(clockgrove.my_kept_worlds(t));
  -- A ruling tells why a hint was held back, which would itself be a hint to whoever plays here.
  RETURN QUERY SELECT r.position::text,r.persona_id,r.game_id,r.level,r.words,r.cost,r.outcome,
      CASE WHEN owns THEN r.ruling END
    FROM clockgrove.hint_requests r
    WHERE (r.tenant_id,r.world_id,r.timeline_id)=(t,w,tl)
      AND (see_all OR (r.principal_id,r.persona_id)=(who,v))
      AND (prior IS NULL OR r.position < prior)
    ORDER BY r.position DESC LIMIT 51; -- 50 replies plus one to detect an earlier page
END $$;

REVOKE ALL ON FUNCTION
  clockgrove.claim_hint(text,text,text,text,text,text,text,text,uuid,bigint),
  clockgrove.record_hint(text,text,text,text,text,text,text,text,text,text,integer,text,text,text,uuid,jsonb),
  clockgrove.previous_hint(text,text,text,text,text,text,text,text),
  clockgrove.hint_history(text,text,text,text,text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  clockgrove.claim_hint(text,text,text,text,text,text,text,text,uuid,bigint),
  clockgrove.record_hint(text,text,text,text,text,text,text,text,text,text,integer,text,text,text,uuid,jsonb),
  clockgrove.previous_hint(text,text,text,text,text,text,text,text),
  clockgrove.hint_history(text,text,text,text,text,text,bigint) TO clockgrove_runtime;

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

-- One implicit transaction. The visitor owns the hold and receipt. Only the
-- content-free call record is written as the world's evidence principal.
CREATE FUNCTION clockgrove.finish_referee_call(ctx jsonb, charge jsonb, entry jsonb,
  receipt jsonb, request_bytes bytea)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog AS $$
DECLARE
  t text := ctx->>'tenantId';
  w text := ctx->>'worldId';
  tl text := ctx->>'timelineId';
  s text := ctx->>'spaceId';
  who text := ctx->>'principalId';
  invocation uuid := (charge->>'invocation')::uuid;
  answer jsonb := receipt->'answer';
BEGIN
  PERFORM set_config('app.tenant_id',t,true), set_config('app.principal_id',who,true),
    set_config('app.privacy_ceiling',ctx->>'privacyCeiling',true),
    set_config('app.caller_kind','person',true), set_config('app.authentication_method','issuer-token',true),
    set_config('app.world_step','',true), set_config('app.world_step_timeline','',true);
  PERFORM clockgrove.settle_referee_usage(t,w,tl,s,invocation,(charge->>'calls')::bigint,
    (charge->>'inputTokens')::bigint,(charge->>'outputTokens')::bigint,(charge->>'cost')::bigint);

  PERFORM set_config('app.principal_id','system:world:' || w,true),
    set_config('app.privacy_ceiling','{"version":1,"allowedCategories":["operator_evidence"]}',true),
    set_config('app.caller_kind','',true), set_config('app.authentication_method','',true);
  INSERT INTO clockgrove.feature_model_calls
    (tenant_id,world_id,timeline_id,space_id,session_id,run_id,actor_id,
     call_id,trace_id,command_id,evidence,invocation_id)
  VALUES (t,w,tl,s,entry->>'sessionId',entry->>'runId',entry->>'actorId',
    entry->>'callId',entry->>'traceId',entry->>'commandId',(entry->>'evidence')::jsonb,
    (entry->>'invocationId')::uuid)
  ON CONFLICT (invocation_id) DO NOTHING;
  -- An acknowledgement lost after commit must not append the hint twice.
  -- The call row alone cannot prove that a hint was authorized.
  IF NOT FOUND THEN RETURN receipt->>'kind' <> 'hint'; END IF;

  PERFORM set_config('app.principal_id',who,true),
    set_config('app.privacy_ceiling',ctx->>'privacyCeiling',true),
    set_config('app.caller_kind','person',true), set_config('app.authentication_method','issuer-token',true);
  IF receipt->>'kind' = 'hint' THEN
    -- Revocation during inference blocks delivery, but the owner still paid.
    RETURN clockgrove.record_hint(t,w,tl,ctx->>'partitionId',s,ctx->>'worldMembershipId',
      ctx->>'personaId',answer->>'gameId',answer->>'level',answer->>'text',(answer->>'cost')::integer,
      answer->>'outcome',answer->>'ruling',receipt->>'screen',invocation,answer->'progress');
  ELSE
    -- A choice still needing operands is not a complete ruling. Its record
    -- lives on the pending receipt until the terminal result takes its place.
    UPDATE clockgrove.command_receipts SET
      result = CASE WHEN receipt->>'kind' = 'choice' THEN answer ELSE result END,
      referee_answer = CASE WHEN receipt->>'kind' = 'answer' THEN answer END
    WHERE tenant_id=t AND command_id=receipt->>'commandId' AND command_bytes=request_bytes
      AND status='pending' AND referee_dispatch->>'principalId'=who AND referee_answer IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'missing referee dispatch'; END IF;
  END IF;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION clockgrove.finish_referee_call(jsonb,jsonb,jsonb,jsonb,bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.finish_referee_call(jsonb,jsonb,jsonb,jsonb,bytea) TO clockgrove_runtime;

-- The claim lives outside the admission subtransaction so a refusal still owns the key.
CREATE FUNCTION clockgrove.claim_referee_usage(ctx jsonb, ceiling bigint, invocation uuid,
  screen text, request jsonb, dispatch jsonb, request_bytes bytea)
RETURNS TABLE(decision text,cause text,hook_id text,hook_url text,principal_id text,persona_id text,replay jsonb)
LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog AS $$
DECLARE
  t text := ctx->>'tenantId';
  w text := ctx->>'worldId';
  tl text := ctx->>'timelineId';
  who text := ctx->>'principalId';
  attribution jsonb := request->'attribution';
  digest text := 'sha256:' || encode(sha256(request_bytes),'hex');
  stored clockgrove.command_receipts%ROWTYPE;
  line bigint;
BEGIN
  PERFORM set_config('app.tenant_id',t,true), set_config('app.principal_id',who,true),
    set_config('app.privacy_ceiling',ctx->>'privacyCeiling',true),
    set_config('app.caller_kind','person',true), set_config('app.authentication_method','issuer-token',true),
    set_config('app.world_step','',true), set_config('app.world_step_timeline','',true);

  IF request IS NOT NULL THEN
    IF screen IS NOT NULL OR request_bytes IS NULL
       OR request#>>'{target,tenantId}' IS DISTINCT FROM t
       OR request#>>'{target,worldId}' IS DISTINCT FROM w
       OR request#>>'{target,timelineId}' IS DISTINCT FROM tl
       OR request#>>'{route,partitionId}' IS DISTINCT FROM ctx->>'partitionId'
       OR request#>>'{route,spaceId}' IS DISTINCT FROM ctx->>'spaceId'
       OR attribution->>'principalId' IS DISTINCT FROM who
       OR attribution->>'worldMembershipId' IS DISTINCT FROM ctx->>'worldMembershipId'
       OR attribution->>'personaId' IS DISTINCT FROM ctx->>'personaId'
       OR dispatch->>'principalId' IS DISTINCT FROM who
       OR dispatch->'route' IS DISTINCT FROM request->'route'
       OR dispatch->>'authorityDecisionId' IS DISTINCT FROM request#>>'{authorityDecision,authorityDecisionId}'
       OR request#>>'{authorityDecision,outcome}' IS DISTINCT FROM 'allow'
       OR clockgrove.runtime_can_access(t,'public_scene') IS NOT TRUE
       OR clockgrove.visitor_authorized(t,w,tl,ctx->>'partitionId',ctx->>'spaceId',
         ctx->>'worldMembershipId',ctx->>'personaId') IS NOT TRUE THEN
      RAISE EXCEPTION 'referee dispatch scope mismatch' USING ERRCODE='42501';
    END IF;
    line := clockgrove.lock_undo_line(t,tl,request_bytes);
    IF request ? 'undoLine' AND (request->>'undoLine')::bigint IS DISTINCT FROM line THEN
      RAISE EXCEPTION 'the world was taken back since' USING ERRCODE='CG009';
    END IF;
    INSERT INTO clockgrove.command_receipts (
      tenant_id, command_id, request_hash, command_bytes, target_address, status, provenance,
      attribution, action_id, correlation_id, causation_id, expected, routed_space_id, referee_dispatch
    ) VALUES (
      t, request->>'commandId', digest, request_bytes, request->'target', 'pending', 'attributed',
      attribution, attribution->>'causalRootActionId', request->>'correlationId',
      request->>'causationId', request->'expected', request#>>'{route,spaceId}', dispatch
    ) ON CONFLICT ON CONSTRAINT command_receipts_pkey DO NOTHING;
    IF NOT FOUND THEN
      SELECT * INTO STRICT stored FROM clockgrove.command_receipts r
        WHERE r.tenant_id=t AND r.command_id=request->>'commandId' FOR UPDATE;
      IF stored.command_bytes IS DISTINCT FROM request_bytes OR stored.request_hash IS DISTINCT FROM digest
         OR stored.referee_dispatch->>'principalId' IS DISTINCT FROM who
         OR stored.referee_dispatch->'route' IS DISTINCT FROM request->'route'
         OR stored.attribution->>'worldMembershipId' IS DISTINCT FROM ctx->>'worldMembershipId'
         OR stored.attribution->>'personaId' IS DISTINCT FROM ctx->>'personaId' THEN
        RAISE EXCEPTION 'command ID reused by another request' USING ERRCODE='CG001';
      END IF;
      replay := jsonb_build_object('status',stored.status,'result',stored.result,
        'prepared',stored.referee_dispatch->'prepared','answer',stored.referee_answer);
      RETURN QUERY SELECT NULL::text,NULL::text,NULL::text,NULL::text,NULL::text,NULL::text,replay;
      RETURN;
    END IF;
  END IF;

  RETURN QUERY SELECT a.*,NULL::jsonb FROM clockgrove.admit_referee_usage(t,w,tl,
    ctx->>'partitionId',ctx->>'spaceId',ctx->>'worldMembershipId',ctx->>'personaId',
    ceiling,invocation,screen) a;
END $$;

CREATE FUNCTION clockgrove.settle_referee_usage(ctx jsonb, charge jsonb)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog AS $$
BEGIN
  PERFORM set_config('app.tenant_id',ctx->>'tenantId',true), set_config('app.principal_id',ctx->>'principalId',true),
    set_config('app.privacy_ceiling',ctx->>'privacyCeiling',true),
    set_config('app.caller_kind','person',true), set_config('app.authentication_method','issuer-token',true),
    set_config('app.world_step','',true), set_config('app.world_step_timeline','',true);
  PERFORM clockgrove.settle_referee_usage(ctx->>'tenantId',ctx->>'worldId',ctx->>'timelineId',
    ctx->>'spaceId',(charge->>'invocation')::uuid,(charge->>'calls')::bigint,
    (charge->>'inputTokens')::bigint,(charge->>'outputTokens')::bigint,(charge->>'cost')::bigint);
END $$;

REVOKE ALL ON FUNCTION
  clockgrove.claim_referee_usage(jsonb,bigint,uuid,text,jsonb,jsonb,bytea),
  clockgrove.settle_referee_usage(jsonb,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  clockgrove.claim_referee_usage(jsonb,bigint,uuid,text,jsonb,jsonb,bytea),
  clockgrove.settle_referee_usage(jsonb,jsonb) TO clockgrove_runtime;
