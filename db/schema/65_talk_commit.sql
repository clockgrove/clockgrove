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
