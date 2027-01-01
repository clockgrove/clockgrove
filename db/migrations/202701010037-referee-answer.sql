-- One implicit transaction. The visitor owns the hold and receipt. Only the
-- content-free call record is written as the world's evidence principal.
CREATE FUNCTION clockgrove.finish_referee_call(ctx jsonb, charge jsonb, entry jsonb,
  receipt jsonb, request_bytes bytea)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog AS $$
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
  IF NOT FOUND THEN RETURN; END IF;

  PERFORM set_config('app.principal_id',who,true),
    set_config('app.privacy_ceiling',ctx->>'privacyCeiling',true),
    set_config('app.caller_kind','person',true), set_config('app.authentication_method','issuer-token',true);
  IF receipt->>'kind' = 'hint' THEN
    PERFORM clockgrove.record_hint(t,w,tl,ctx->>'partitionId',s,ctx->>'worldMembershipId',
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
END $$;

REVOKE ALL ON FUNCTION clockgrove.finish_referee_call(jsonb,jsonb,jsonb,jsonb,bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.finish_referee_call(jsonb,jsonb,jsonb,jsonb,bytea) TO clockgrove_runtime;
