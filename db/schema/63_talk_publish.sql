-- Publish only a fresh guest lease. Recovery may already have an answer, command
-- or tool checkpoint and must reconcile the previous run before replacing it.
CREATE FUNCTION clockgrove.talk_ready(
  t text,w text,tl text,sess text,msg text,epoch bigint,holder text,seen bigint,
  capability bigint,publication jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog AS $$
DECLARE
  s clockgrove.conversation_sessions%ROWTYPE;
  f clockgrove.conversation_turn_fibers%ROWTYPE;
  a jsonb := publication->'sealed';
  r jsonb := publication->'run';
  manifest jsonb := publication->'manifest';
  run text := r->>'runId';
  privacy text := r->>'promptPrivacyClass';
  ceiling jsonb := current_setting('app.privacy_ceiling')::jsonb;
  version integer;
  spending jsonb := publication->'spending';
  reservation text;
  admission jsonb;
  binding jsonb := spending->'call';
  bound_step jsonb;
  answer_key jsonb;
BEGIN
  IF clockgrove.prompt_outdated(t,w,seen,NULL) THEN RETURN '"outdated"'; END IF;
  PERFORM fenced FROM clockgrove.conversation_sessions c
    CROSS JOIN LATERAL clockgrove.lock_partition_states(c.tenant_id,c.world_id,c.timeline_id,ARRAY(
      SELECT p.partition_id FROM clockgrove.partition_states p
      WHERE (p.tenant_id,p.world_id,p.timeline_id)=(c.tenant_id,c.world_id,c.timeline_id)
        AND (p.partition_id=c.partition_id
          OR p.partition_id IN (SELECT clockgrove.partitions_holding(t,w,tl,c.actor_id)))
    )) AS fenced
    WHERE (c.tenant_id,c.world_id,c.timeline_id,c.session_id)=(t,w,tl,sess);
  SELECT * INTO s FROM clockgrove.conversation_sessions c
    WHERE (c.tenant_id,c.world_id,c.timeline_id,c.session_id)=(t,w,tl,sess) FOR UPDATE;
  IF NOT FOUND OR s.state='deleted' THEN RETURN '"conversation_not_found"'; END IF;
  IF s.state='locked' OR NOT clockgrove.runtime_actor_memory_reader(t,w,tl,s.actor_id)
    OR clockgrove.conversation_taken_back(t,tl,sess) THEN RETURN '"conversation_not_active"'; END IF;
  SELECT * INTO f FROM clockgrove.conversation_turn_fibers x
    WHERE (x.tenant_id,x.session_id,x.message_id)=(t,sess,msg)
      AND x.principal_id=clockgrove.runtime_principal_id()
      AND x.lease_epoch=epoch AND x.lease_holder=holder AND x.phase='accepted'
      AND x.run_id IS NULL AND x.reply_artifact_id IS NULL FOR UPDATE;
  IF NOT FOUND OR s.message_count IS DISTINCT FROM (manifest->>'inputRevision')::bigint THEN
    RETURN NULL;
  END IF;
  -- A selector can settle without advancing the lease.
  IF f.memory_selection IS NOT NULL AND (
    f.memory_selection->>'callId' IS DISTINCT FROM publication->>'selectionCallId'
    OR coalesce((f.memory_selection->>'selected')::boolean,false)
      IS DISTINCT FROM (publication->>'selectionSucceeded')::boolean
  ) THEN RETURN NULL; END IF;
  IF clockgrove.actor_muted(t,w,tl,s.actor_id,sess) THEN RETURN '"conversation_muted"'; END IF;

  IF privacy NOT IN ('conversation','private_cognition') OR privacy IS NULL THEN
    RAISE EXCEPTION 'invalid prompt class';
  END IF;
  IF privacy='private_cognition' AND NOT (ceiling->'allowedCategories' ? privacy) THEN
    PERFORM set_config('app.privacy_ceiling',jsonb_set(ceiling,'{allowedCategories}',
      (ceiling->'allowedCategories') || jsonb_build_array(privacy))::text,true);
  END IF;
  SELECT max(k.key_version) INTO version FROM clockgrove.artifact_data_keys k
    WHERE (k.tenant_id,k.world_id,k.privacy_class)=(t,w,privacy);
  IF version IS NULL OR version IS DISTINCT FROM (a->>'dataKeyVersion')::integer THEN
    PERFORM set_config('app.privacy_ceiling',ceiling::text,true);
    RETURN '"outdated"';
  END IF;
  -- Only an artifact insert refusal belongs to the artifact store.
  BEGIN
    INSERT INTO clockgrove.artifact_references(
      tenant_id,world_id,timeline_id,partition_id,space_id,artifact_id,content_hash,media_type,
      inline_content,byte_length,privacy_class,retention_class,encryption,data_key_version,storage_key)
      VALUES(t,w,tl,s.partition_id,s.space_id,a->>'artifactId',a->>'contentHash',
        a->>'mediaType',decode(a->>'content','hex'),(a->>'byteLength')::bigint,
        privacy,'durable','aes-256-gcm-v1',version,a->>'storageKey');
  EXCEPTION
    WHEN insufficient_privilege THEN RAISE EXCEPTION 'artifact write refused' USING ERRCODE='CGA01';
    WHEN foreign_key_violation THEN RAISE EXCEPTION 'unknown artifact partition' USING ERRCODE='CGA02';
  END;
  PERFORM set_config('app.privacy_ceiling',ceiling::text,true);

  INSERT INTO clockgrove.agent_runs(
    tenant_id,run_id,world_id,timeline_id,partition_id,space_id,session_id,actor_id,
    principal_id,persona_id,activation,input_message_id,root_run_id,model,prompt_version,
    input_revision,summary,prompt_artifact_id,prompt_privacy_class)
    VALUES(t,run,w,tl,s.partition_id,s.space_id,sess,s.actor_id,f.principal_id,f.persona_id,
      'conversation_message',msg,run,r->>'model',publication->>'promptVersion',s.message_count,
      'Reply to Caretaker message '||(r->>'caretakerMessages'),a->>'artifactId',privacy);
  INSERT INTO clockgrove.run_steps(tenant_id,run_id,session_id,step,kind,status,summary)
    VALUES(t,run,sess,1,'context_retrieval','succeeded',r->>'contextSummary');
  IF NOT (r->>'deferModelAttempt')::boolean THEN
    INSERT INTO clockgrove.run_steps(tenant_id,run_id,session_id,step,kind,model,
      input_artifact_id,input_privacy_class,summary)
      VALUES(t,run,sess,2,'model_attempt',r->>'model',a->>'artifactId',privacy,'Model attempt');
  END IF;
  INSERT INTO clockgrove.context_manifests(tenant_id,run_id,session_id,world_id,timeline_id,
    space_id,actor_id,input_message_id,input_revision,token_budget,tokens_used,manifest_hash,entries)
    VALUES(t,run,sess,w,tl,s.space_id,s.actor_id,msg,s.message_count,
      (manifest->>'tokenBudget')::integer,(manifest->>'tokensUsed')::integer,
      manifest->>'manifestHash',manifest->'entries');
  UPDATE clockgrove.conversation_turn_fibers x SET
    lease_epoch=x.lease_epoch+1,attempt=x.attempt+1,run_id=run,capability_revision=capability,
    answer_grounding=(publication->>'grounding')::jsonb,input_revision=s.message_count,
    referral_dispatched=publication ? 'referral',
    referral_checked=publication ? 'referral',
    referral=nullif(publication->'referral','null'::jsonb),
    said_message_id=publication->>'said',phase='model_running'
    WHERE (x.tenant_id,x.session_id,x.message_id)=(t,sess,msg) RETURNING * INTO STRICT f;
  -- A verdict or proposal is private cognition. Bring its wrapped write key
  -- with the lease so the answer needs no separate key lookup.
  PERFORM set_config('app.privacy_ceiling',jsonb_set(ceiling,'{allowedCategories}',
    (ceiling->'allowedCategories') || jsonb_build_array('private_cognition'))::text,true);
  SELECT jsonb_build_object('key_version',k.key_version,'kek_id',k.kek_id,'wrapped',encode(k.wrapped_key,'base64'))
    INTO answer_key FROM clockgrove.artifact_data_keys k
    WHERE (k.tenant_id,k.world_id,k.privacy_class)=(t,w,'private_cognition') ORDER BY k.key_version DESC LIMIT 1;
  PERFORM set_config('app.privacy_ceiling',ceiling::text,true);
  IF spending IS NULL THEN RETURN to_jsonb(f) || jsonb_build_object('answer_key',answer_key); END IF;
  reservation := clockgrove.reserve_turn_model_step(t,sess,msg,f.lease_epoch,
    (spending->>'maxModelSteps')::integer,(spending->>'maxCostMicrousd')::bigint,
    (spending->>'reserveMicrousd')::bigint);
  IF reservation='reserved' THEN
    SELECT to_jsonb(grant_row) INTO STRICT admission
      FROM clockgrove.admit_usage(t,sess,msg,'model_call',NULL,'run_step',
        (spending->>'withheld')::boolean,(spending->>'audit')::boolean) grant_row;
    -- A webhook can still refuse. Only bind here when database admission is final.
    IF binding IS NOT NULL AND admission->>'decision'='admitted' AND admission->>'hook_id' IS NULL THEN
      INSERT INTO clockgrove.model_calls(tenant_id,world_id,session_id,run_id,actor_id,call_id,trace_id,command_id)
        VALUES(t,w,sess,run,s.actor_id,binding->>'callId',binding->>'traceId',binding->>'commandId');
      bound_step := jsonb_build_object('step',2,'partition_id',s.partition_id,'input_privacy_class',privacy);
    END IF;
  END IF;
  RETURN to_jsonb(f) || jsonb_build_object('answer_key',answer_key,'reservation',reservation,'admission',admission,'bound_step',bound_step);
END $$;
REVOKE ALL ON FUNCTION clockgrove.talk_ready(text,text,text,text,text,bigint,text,bigint,bigint,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.talk_ready(text,text,text,text,text,bigint,text,bigint,bigint,jsonb) TO clockgrove_runtime;
