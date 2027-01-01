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
