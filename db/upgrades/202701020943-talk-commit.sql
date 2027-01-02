-- Publish only a fresh guest lease. Recovery may already have an answer, command
-- or tool checkpoint and must reconcile the previous run before replacing it.
CREATE OR REPLACE FUNCTION clockgrove.talk_ready(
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
  PERFORM fenced FROM clockgrove.conversation_sessions c
    CROSS JOIN LATERAL clockgrove.lock_partition_states(c.tenant_id,c.world_id,c.timeline_id,ARRAY(
      SELECT p.partition_id FROM clockgrove.partition_states p
      WHERE (p.tenant_id,p.world_id,p.timeline_id)=(c.tenant_id,c.world_id,c.timeline_id)
        AND (p.partition_id=c.partition_id
          OR p.partition_id IN (SELECT clockgrove.partitions_holding(t,w,tl,c.actor_id)))
    )) AS fenced
    WHERE (c.tenant_id,c.world_id,c.timeline_id,c.session_id)=(t,w,tl,sess);
  IF clockgrove.prompt_outdated(t,w,seen,NULL) THEN RETURN '"outdated"'; END IF;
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
-- The turn owner already holds the life, session and fiber locks. A solicited
-- reply spends that pair's single allowance, never proactive consent.
CREATE FUNCTION clockgrove.talk_delivery(t text, sess text, msg text, artifact text)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog AS $$
DECLARE
  p text := clockgrove.runtime_principal_id();
  target record;
  w text;
  tl text;
  actor text;
  destination text;
  response_key text;
  requested jsonb;
  prior jsonb;
  draft jsonb;
  units bigint;
  verdict text;
  outcome text;
  admitted boolean;
BEGIN
  SELECT s.world_id,s.timeline_id,s.actor_id,s.space_id,s.state,b.channel,b.thread_id
    INTO target FROM clockgrove.conversation_sessions s
    JOIN clockgrove.channel_bindings b ON b.tenant_id=s.tenant_id
      AND b.session_id=COALESCE(s.wake_of,s.session_id)
    WHERE s.tenant_id=t AND s.session_id=sess AND b.principal_id=p
      AND NOT EXISTS (SELECT 1 FROM clockgrove.actor_activations aa
        WHERE aa.tenant_id=t AND aa.session_id=sess AND aa.message_id=msg);
  IF NOT FOUND THEN RETURN; END IF;

  w := target.world_id;
  tl := target.timeline_id;
  actor := target.actor_id;
  SELECT CASE WHEN l.retired_at IS NOT NULL THEN 'retired'
              WHEN l.kind='live' THEN 'fake' ELSE 'preview' END
    INTO destination FROM clockgrove.timelines l
    WHERE (l.tenant_id,l.world_id,l.timeline_id)=(t,w,tl)
      AND clockgrove.runtime_delivery_authorized(t,w,tl,target.space_id,p,actor)
    FOR SHARE;
  IF NOT FOUND OR target.state='deleted' THEN RAISE EXCEPTION 'delivery_target_invalid'; END IF;
  -- Match validateRequest's bounded IDs. The binding further limits channel
  -- size and deliveries_request_check bounds the whole serialized request.
  IF EXISTS (SELECT 1 FROM unnest(ARRAY[t,w,tl,target.space_id,actor,sess,p,
      target.channel,target.thread_id,msg,artifact]) AS ids(id)
    WHERE id IS NULL OR octet_length(id) NOT BETWEEN 1 AND 1024 OR id ~ '^[[:space:]]|[[:space:]]$')
  THEN RAISE EXCEPTION 'delivery_policy_invalid'; END IF;

  response_key := 'response:'||encode(sha256(convert_to(
    octet_length(sess)::text||':'||sess||msg,'UTF8')),'hex');
  requested := jsonb_build_object(
    'type','DeliveryRequested','version',1,
    'scope',jsonb_build_object('tenantId',t,'worldId',w,'timelineId',tl,'spaceId',target.space_id),
    'actorId',actor,'sessionId',sess,'recipientPrincipalId',p,
    'channelBinding',jsonb_build_object('channel',target.channel,'threadId',target.thread_id),
    'reason',jsonb_build_object('kind','response','id',msg),
    'urgency','normal','contentArtifactId',artifact,'privacyClass','conversation',
    'consentVersion',0,'policyVersion','delivery-policy-v1','dedupeKey',response_key,
    'quietHoursBehavior','reject','budgetReservation',jsonb_build_object('id',response_key,'units',1));

  -- Use the same PostgreSQL JSONB lock key in PostgreSqlGovernedDelivery.
  PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array(t,w,tl,actor,p,response_key)::text,0));
  SELECT d.request INTO prior FROM clockgrove.deliveries d
    WHERE (d.tenant_id,d.world_id,d.timeline_id,d.actor_id,d.principal_id,d.dedupe_key)
      =(t,w,tl,actor,p,response_key);
  admitted := destination='fake' OR (destination='preview' AND clockgrove.admit_preview_activity(t,w,tl));
  IF prior IS NOT NULL THEN
    IF prior<>requested THEN RAISE EXCEPTION 'delivery_key_reused'; END IF;
    IF admitted THEN
      UPDATE clockgrove.deliveries d SET retry_count=LEAST(d.retry_count+1,9007199254740991),
        last_retry_at=clock_timestamp()
        WHERE (d.tenant_id,d.world_id,d.timeline_id,d.actor_id,d.principal_id,d.dedupe_key)
          =(t,w,tl,actor,p,response_key);
    END IF;
    RETURN;
  END IF;
  IF destination='retired' THEN RAISE EXCEPTION 'delivery_target_invalid'; END IF;
  IF NOT admitted THEN RAISE EXCEPTION 'branch_stopped'; END IF;

  PERFORM 1 FROM clockgrove.delivery_consent c
    WHERE (c.tenant_id,c.world_id,c.timeline_id,c.actor_id,c.principal_id)=(t,w,tl,actor,p)
    FOR UPDATE;
  draft := jsonb_build_object('status','reserved','reason','allowed','effectiveUrgency','normal',
    'request',requested,'evaluatedAt',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'reservedUnits',0,'sink',NULL);
  -- guard_delivery_record verifies the encrypted message pair and sets reserved_units.
  INSERT INTO clockgrove.deliveries
    (tenant_id,world_id,timeline_id,actor_id,principal_id,space_id,session_id,dedupe_key,
     reservation_id,reserved_units,content_artifact_id,request,receipt,status)
    VALUES (t,w,tl,actor,p,target.space_id,sess,response_key,response_key,0,artifact,requested,draft,'reserved')
    RETURNING reserved_units INTO units;
  verdict := CASE
    WHEN target.state='locked' OR NOT clockgrove.runtime_actor_memory_reader(t,w,tl,actor) THEN 'actor_dead'
    WHEN units=0 THEN 'budget_exhausted'
    WHEN clockgrove.actor_muted(t,w,tl,actor,sess) THEN 'actor_muted'
    ELSE 'allowed' END;
  outcome := CASE WHEN verdict='allowed' THEN 'approved' ELSE 'rejected' END;
  IF outcome='rejected' THEN destination := NULL; END IF;
  UPDATE clockgrove.deliveries d SET status=outcome,
    receipt=d.receipt||jsonb_build_object('status',outcome,'reason',verdict,'sink',destination)
    WHERE (d.tenant_id,d.world_id,d.timeline_id,d.actor_id,d.principal_id,d.dedupe_key)
      =(t,w,tl,actor,p,response_key);
  IF destination IS NOT NULL THEN
    INSERT INTO clockgrove.delivery_sink_receipts
      (tenant_id,world_id,timeline_id,actor_id,principal_id,space_id,dedupe_key,sink,content_artifact_id)
      VALUES (t,w,tl,actor,p,target.space_id,response_key,destination,artifact);
  END IF;
END $$;
REVOKE ALL ON FUNCTION clockgrove.talk_delivery(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.talk_delivery(text,text,text,text) TO clockgrove_runtime;
-- The model step is still running when its reservation is settled. Only a
-- proposal needs a checkpoint between that settlement and publication.
CREATE FUNCTION clockgrove.talk_commit(t text,w text,tl text,sess text,msg text,epoch bigint,run text,a jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog AS $$
DECLARE
  s clockgrove.conversation_sessions%ROWTYPE;
  f clockgrove.conversation_turn_fibers%ROWTYPE;
  ceiling jsonb := current_setting('app.privacy_ceiling')::jsonb;
  privacy text;
  item jsonb;
  u jsonb := a->'usage';
  code text := a->>'outcome';
  reply text := a->>'reply';
  rid text := a->>'replyId';
  n integer;
  stamp text := to_char(statement_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"');
  disclosure jsonb;
  moderation jsonb;
  evidence_error text;
  initialized boolean := false;
BEGIN
  PERFORM fenced FROM clockgrove.conversation_sessions c
    CROSS JOIN LATERAL clockgrove.lock_partition_states(c.tenant_id,c.world_id,c.timeline_id,ARRAY(
      SELECT p.partition_id FROM clockgrove.partition_states p
      WHERE (p.tenant_id,p.world_id,p.timeline_id)=(c.tenant_id,c.world_id,c.timeline_id)
        AND (p.partition_id=c.partition_id
          OR p.partition_id IN (SELECT clockgrove.partitions_holding(t,w,tl,c.actor_id)))
    )) AS fenced
    WHERE (c.tenant_id,c.world_id,c.timeline_id,c.session_id)=(t,w,tl,sess);
  -- Withdrawal takes the media lock in its event trigger, after locking the place.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('brought-media/' || t || '/' || w, 1930));
  SELECT * INTO s FROM clockgrove.conversation_sessions c
    WHERE (c.tenant_id,c.world_id,c.timeline_id,c.session_id)=(t,w,tl,sess) FOR UPDATE;
  IF NOT FOUND OR s.state='deleted' THEN RETURN '"conversation_not_found"'; END IF;
  IF s.state<>'active' OR NOT clockgrove.runtime_actor_memory_reader(t,w,tl,s.actor_id)
    OR clockgrove.conversation_taken_back(t,tl,sess) THEN RETURN '"conversation_not_active"'; END IF;
  SELECT * INTO f FROM clockgrove.conversation_turn_fibers x
    WHERE (x.tenant_id,x.session_id,x.message_id)=(t,sess,msg)
      AND x.principal_id=clockgrove.runtime_principal_id() AND x.lease_epoch=epoch
      AND x.run_id=run AND x.phase=a->>'phase' AND x.phase IN ('model_running','committing')
    FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF f.input_revision IS DISTINCT FROM s.message_count THEN RETURN '"conversation_busy"'; END IF;
  IF f.phase='model_running' THEN
    FOR item IN SELECT value FROM jsonb_array_elements(a->'calls') LOOP
      -- Inspection evidence is best effort. The bill on the model step below
      -- remains mandatory, even if the evidence sink refuses the update.
      BEGIN
        PERFORM clockgrove.settle_model_call(t,sess,run,item->>'callId',item->'record');
      EXCEPTION WHEN OTHERS THEN evidence_error := SQLSTATE;
      END;
    END LOOP;
    PERFORM clockgrove.settle_turn_model_step(t,sess,msg,epoch,(a->>'cost')::bigint);
    FOR item IN SELECT value FROM jsonb_array_elements(a->'artifacts') LOOP
      privacy := item->>'privacy';
      IF privacy NOT IN ('conversation','private_cognition') OR privacy IS NULL THEN
        RAISE EXCEPTION 'invalid answer class';
      END IF;
      IF privacy='private_cognition' AND NOT (ceiling->'allowedCategories' ? privacy) THEN
        PERFORM set_config('app.privacy_ceiling',jsonb_set(ceiling,'{allowedCategories}',
          (ceiling->'allowedCategories') || jsonb_build_array(privacy))::text,true);
      END IF;
      IF privacy='private_cognition' AND item ? 'initialKey' AND NOT initialized THEN
        INSERT INTO clockgrove.artifact_data_keys(tenant_id,world_id,privacy_class,key_version,kek_id,wrapped_key)
          VALUES(t,w,privacy,1,item#>>'{initialKey,kekId}',decode(item#>>'{initialKey,wrapped}','hex'))
          ON CONFLICT DO NOTHING;
        IF NOT FOUND THEN RAISE EXCEPTION 'answer key changed' USING ERRCODE='CGK01'; END IF;
        initialized := true;
      END IF;
      IF (item->>'dataKeyVersion')::integer IS DISTINCT FROM
        (SELECT max(k.key_version) FROM clockgrove.artifact_data_keys k
          WHERE (k.tenant_id,k.world_id,k.privacy_class)=(t,w,privacy)) THEN
        RAISE EXCEPTION 'answer key changed' USING ERRCODE='CGK01';
      END IF;
      INSERT INTO clockgrove.artifact_references(
        tenant_id,world_id,timeline_id,partition_id,space_id,artifact_id,content_hash,media_type,
        inline_content,byte_length,privacy_class,retention_class,encryption,data_key_version,storage_key)
        VALUES(t,w,tl,s.partition_id,s.space_id,item->>'artifactId',item->>'contentHash',
          item->>'mediaType',decode(item->>'content','hex'),(item->>'byteLength')::bigint,
          privacy,'durable','aes-256-gcm-v1',(item->>'dataKeyVersion')::integer,item->>'storageKey');
      PERFORM set_config('app.privacy_ceiling',ceiling::text,true);
    END LOOP;
    IF a->>'evaluationId' IS NOT NULL THEN
      IF NOT EXISTS (SELECT FROM clockgrove.run_steps st JOIN clockgrove.agent_runs r USING (tenant_id,run_id)
        WHERE st.tenant_id=t AND st.evaluation_id=a->>'evaluationId' AND st.kind='policy_evaluation'
          AND st.outcome_code='evaluated' AND r.actor_id=s.actor_id AND r.principal_id=f.principal_id
          AND r.session_id=sess) THEN RAISE EXCEPTION 'policy answer evidence unavailable'; END IF;
    ELSE
      UPDATE clockgrove.run_steps SET status=CASE WHEN code IS NULL THEN 'succeeded' ELSE 'failed' END,
        output_artifact_id=CASE WHEN code IS NULL THEN reply END,outcome_code=code,
        cost_microusd=(u->>'costMicrousd')::bigint,input_tokens=(u->>'inputTokens')::integer,
        output_tokens=(u->>'outputTokens')::integer,cached_input_tokens=(u->>'cachedInputTokens')::integer,
        cache_write_input_tokens=(u->>'cacheWriteInputTokens')::integer,
        reasoning_tokens=(u->>'reasoningTokens')::integer,model_calls=(u->>'calls')::integer,
        summary=CASE WHEN code IS NULL THEN 'Model answered'
          ELSE coalesce(a->>'summary','Model unavailable or research bound reached') END
        WHERE tenant_id=t AND run_id=run AND kind='model_attempt' AND status='running';
      IF code IS NOT NULL THEN
        INSERT INTO clockgrove.run_steps(tenant_id,run_id,session_id,step,kind,status,outcome_code,summary)
          SELECT t,run,sess,max(step)+1,'validation','failed',code,'System disposition; no actor behavior claimed'
          FROM clockgrove.run_steps WHERE tenant_id=t AND run_id=run;
      END IF;
    END IF;
    UPDATE clockgrove.conversation_turn_fibers SET
      research_known_cost_microusd=research_known_cost_microusd+coalesce((a->>'cost')::bigint,0),
      research_unknown_cost_count=research_unknown_cost_count+(a->>'unknown')::integer,
      research_model_answers=research_model_answers+CASE WHEN research_model_steps>research_model_answers
        THEN (a->>'answered')::integer ELSE 0 END,
      spoken_sentences=(a->'spoken'->>'sentences')::integer,
      spoken_claims=CASE WHEN a ? 'spoken' THEN ARRAY(SELECT jsonb_array_elements_text(a->'spoken'->'claims')::integer) END,
      answer_grounding=answer_grounding || (a->'grounding'),
      reply_artifact_id=reply,proposal_artifact_id=a->>'proposal',outcome_code=coalesce(code,outcome_code),
      phase=CASE WHEN (a->>'checkpoint')::boolean THEN 'proposal_validating' ELSE phase END
      WHERE tenant_id=t AND session_id=sess AND message_id=msg RETURNING * INTO f;
    IF f.phase='proposal_validating' THEN
      IF a ? 'guide' THEN
        PERFORM set_config('app.principal_id','system:world:'||w,true);
        PERFORM clockgrove.bind_field_guide_proposal(t,sess,msg,f.proposal_artifact_id,a->'guide',
          a->'binding'->>'commandId',a->'binding'->'payload',a->'binding'->>'payloadHash');
        PERFORM set_config('app.principal_id',f.principal_id,true);
      END IF;
      RETURN jsonb_build_object('evidenceError',evidence_error,'fiber',to_jsonb(f));
    END IF;
  END IF;
  n := s.message_count+1;
  INSERT INTO clockgrove.conversation_messages(tenant_id,session_id,principal_id,sequence,message_id,
      role,author_id,voice_mode,content_artifact_id,grounding)
    VALUES(t,sess,f.principal_id,n,msg,'caretaker',f.persona_id,NULL,sess||':message:'||msg,NULL),
      (t,sess,NULL,n+1,rid,'actor',s.actor_id,s.voice_mode,f.reply_artifact_id,f.answer_grounding);
  INSERT INTO clockgrove.conversation_turns(tenant_id,session_id,principal_id,turn,input_sequence,output_sequence,model,state)
    VALUES(t,sess,f.principal_id,(n+1)/2,n,n+1,a->>'model','completed');
  UPDATE clockgrove.conversation_sessions SET message_count=n+1,updated_at=statement_timestamp()
    WHERE tenant_id=t AND session_id=sess;
  INSERT INTO clockgrove.run_steps(tenant_id,run_id,session_id,step,kind,status,output_message_id,summary)
    SELECT t,run,sess,max(step)+1,'commit','succeeded',rid,'Committed turn '||((n+1)/2)
      FROM clockgrove.run_steps WHERE tenant_id=t AND run_id=run;
  UPDATE clockgrove.agent_runs SET status=CASE WHEN f.outcome_code IS NULL THEN 'completed' ELSE 'failed' END,
    turn=CASE WHEN f.outcome_code IS NULL THEN (n+1)/2 END,outcome_code=f.outcome_code
    WHERE tenant_id=t AND run_id=run AND status='running';
  IF NOT FOUND THEN RAISE EXCEPTION 'run closed' USING ERRCODE='CG020'; END IF;
  UPDATE clockgrove.conversation_turn_fibers SET phase='completed',lease_holder=NULL
    WHERE tenant_id=t AND session_id=sess AND message_id=msg RETURNING * INTO f;
  PERFORM clockgrove.talk_delivery(t,sess,msg,f.reply_artifact_id);
  SELECT q.record INTO moderation FROM clockgrove.moderation_shadow q
    WHERE q.tenant_id=t AND q.session_id=sess AND q.message_id=msg;
  -- Same disclosure window as conversation history.
  IF statement_timestamp()>=s.created_at+interval '10800 seconds' AND NOT EXISTS (
    SELECT FROM clockgrove.conversation_messages e WHERE e.tenant_id=t AND e.session_id=sess
      AND e.role='actor' AND e.sequence<n+1 AND floor(extract(epoch FROM e.created_at-s.created_at)/10800)
        =floor(extract(epoch FROM statement_timestamp()-s.created_at)/10800)) THEN
    disclosure := to_jsonb(clockgrove.world_ai_disclosure(t,w));
  END IF;
  RETURN jsonb_build_object('evidenceError',evidence_error,'fiber',to_jsonb(f),'sequence',n,'stamp',stamp,'moderation',moderation,'disclosure',disclosure);
END $$;
REVOKE ALL ON FUNCTION clockgrove.talk_commit(text,text,text,text,text,bigint,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.talk_commit(text,text,text,text,text,bigint,text,jsonb) TO clockgrove_runtime;

-- The claim opened a model attempt with its prompt. Reserve and admit that attempt
-- under one life and lease fence. A tool continuation needs its own prompt instead.
CREATE OR REPLACE FUNCTION clockgrove.talk_ready(
  t text, w text, tl text, sess text, msg text, epoch bigint, run text,
  max_steps integer, max_cost bigint, reserve_cost bigint, withheld boolean, audit boolean, seen bigint
) RETURNS TABLE(reservation text, admission jsonb)
LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog AS $$
DECLARE
  session_state text;
BEGIN
  -- As in sessionActorDead, lock heads before states and read life after waiting.
  PERFORM fenced FROM clockgrove.conversation_sessions s
    CROSS JOIN LATERAL clockgrove.lock_partition_states(s.tenant_id,s.world_id,s.timeline_id,ARRAY(
      SELECT p.partition_id FROM clockgrove.partition_states p
      WHERE (p.tenant_id,p.world_id,p.timeline_id)=(s.tenant_id,s.world_id,s.timeline_id)
        AND (p.partition_id=s.partition_id
          OR p.partition_id IN (SELECT clockgrove.partitions_holding(s.tenant_id,s.world_id,s.timeline_id,s.actor_id)))
    )) AS fenced
    WHERE s.tenant_id=t AND s.session_id=sess;
  -- The prompt already belongs to a run. Only an unclaimed artifact can be
  -- erased here, so pass no artifact id.
  IF clockgrove.prompt_outdated(t,w,seen,NULL) THEN
    RETURN QUERY SELECT 'outdated'::text, NULL::jsonb;
    RETURN;
  END IF;
  SELECT s.state INTO session_state FROM clockgrove.conversation_sessions s
    WHERE s.tenant_id=t AND s.world_id=w AND s.timeline_id=tl AND s.session_id=sess
      AND clockgrove.runtime_actor_memory_reader(t,w,tl,s.actor_id)
    FOR UPDATE;
  IF NOT FOUND OR session_state IN ('deleted','locked') THEN
    RETURN QUERY SELECT 'inactive'::text, NULL::jsonb;
    RETURN;
  END IF;
  PERFORM 1 FROM clockgrove.conversation_turn_fibers f
    WHERE f.tenant_id=t AND f.session_id=sess AND f.message_id=msg
      AND f.principal_id=clockgrove.runtime_principal_id()
      AND f.run_id=run AND f.lease_epoch=epoch AND f.phase='model_running'
      AND f.research_artifact_id IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'fenced'::text, NULL::jsonb;
    RETURN;
  END IF;
  reservation := clockgrove.reserve_turn_model_step(t,sess,msg,epoch,max_steps,max_cost,reserve_cost);
  IF reservation='reserved' THEN
    SELECT to_jsonb(a) INTO STRICT admission
      FROM clockgrove.admit_usage(t,sess,msg,'model_call',NULL,'run_step',withheld,audit) a;
  END IF;
  RETURN QUERY SELECT reservation, admission;
END $$;

REVOKE ALL ON FUNCTION clockgrove.talk_ready(text,text,text,text,text,bigint,text,integer,bigint,bigint,boolean,boolean,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.talk_ready(text,text,text,text,text,bigint,text,integer,bigint,bigint,boolean,boolean,bigint) TO clockgrove_runtime;
