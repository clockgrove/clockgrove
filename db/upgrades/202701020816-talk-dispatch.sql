CREATE OR REPLACE FUNCTION clockgrove.talk_begin(
  t text, w text, tl text, sess text, msg text, principal text, persona text, holder text,
  conveys boolean, fixture text, scene boolean, maximum integer, sealed jsonb, guest jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog AS $$
DECLARE
  session_row clockgrove.conversation_sessions%ROWTYPE;
  seen text;
  context jsonb;
  declarations jsonb;
  stance_fields jsonb := '[]';
  forgotten text[];
  fiber clockgrove.conversation_turn_fibers%ROWTYPE;
  opened jsonb;
  sanction text;
  version integer;
  inbound_id text := sess || ':inbound:' || msg;
  input_id text := sess || ':message:' || msg;
BEGIN
  -- talk_open re-enters the thread lock. Its session insert trigger already locks
  -- partitions, so both advisory locks must precede the call.
  IF guest IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext(guest->>'lock'));
  END IF;
  -- Serialize competing deliveries before a new warning can be consumed by a replay.
  PERFORM pg_advisory_xact_lock(hashtext('principal-sanction:'||t||':'||w||':'||clockgrove.runtime_principal_id()));
  IF guest IS NOT NULL THEN
    BEGIN
      opened := clockgrove.talk_open(t,w,tl,guest->>'space',principal,persona,sess,
        guest->>'actor',guest->>'voice',guest->>'channel',guest->>'thread',guest->>'lock');
    EXCEPTION
      -- Undo can free the binding while the owner still has the archived ID.
      WHEN SQLSTATE 'CG020' THEN RETURN jsonb_build_object('stale_thread',true);
      WHEN unique_violation THEN RETURN jsonb_build_object('error','channel_thread_reused');
      WHEN SQLSTATE 'CG021' THEN RETURN jsonb_build_object('error','conversation_limit_reached');
      WHEN SQLSTATE 'CG023' THEN RETURN jsonb_build_object('error','conversation_not_active');
      WHEN SQLSTATE 'CGB01' THEN RETURN jsonb_build_object('error','branch_stopped');
      WHEN no_data_found THEN RETURN jsonb_build_object('error','conversation_not_found');
    END;
    IF opened->>'session_id' <> sess THEN
      RETURN jsonb_build_object('stale_thread',true);
    END IF;
    IF opened->>'actor_id' <> guest->>'actor'
      OR opened->>'partition_id' <> guest->>'partition' OR opened->>'state'='deleted'
      OR opened->'participants' IS DISTINCT FROM guest->'participants' THEN
      RETURN jsonb_build_object('error','channel_thread_reused');
    END IF;
  END IF;
  IF EXISTS (SELECT FROM clockgrove.conversation_turn_fibers f
    WHERE (f.tenant_id,f.world_id,f.timeline_id,f.session_id,f.message_id)=(t,w,tl,sess,msg)) THEN
    RETURN jsonb_build_object('existing',true);
  END IF;
  sanction := clockgrove.principal_turn_sanction(t,w,sess,msg,conveys AND fixture IS NULL);
  IF sanction IS NOT NULL THEN
    RETURN jsonb_build_object('error','principal_' || sanction);
  END IF;

  PERFORM fenced FROM clockgrove.conversation_sessions s
    CROSS JOIN LATERAL clockgrove.lock_partition_states(t,w,tl,ARRAY(
      SELECT p.partition_id FROM clockgrove.partition_states p
      WHERE (p.tenant_id,p.world_id,p.timeline_id)=(t,w,tl)
        AND (p.partition_id=s.partition_id
          OR p.partition_id IN (SELECT clockgrove.partitions_holding(t,w,tl,s.actor_id)))
    )) AS fenced
    WHERE (s.tenant_id,s.world_id,s.timeline_id,s.session_id)=(t,w,tl,sess);
  SELECT s.* INTO session_row FROM clockgrove.conversation_sessions s
    WHERE (s.tenant_id,s.world_id,s.timeline_id,s.session_id)=(t,w,tl,sess) FOR UPDATE;
  IF NOT FOUND OR session_row.state='deleted' THEN
    RETURN jsonb_build_object('error','conversation_not_found');
  END IF;
  PERFORM 1 FROM clockgrove.conversation_turn_fibers f
    WHERE (f.tenant_id,f.session_id,f.message_id)=(t,sess,msg) FOR UPDATE;
  IF FOUND THEN RETURN jsonb_build_object('existing',true); END IF;
  IF session_row.voice_mode='canonical' THEN
    RETURN jsonb_build_object('error','canonical_talk_use_why');
  END IF;
  IF session_row.state<>'active'
    OR clockgrove.runtime_actor_memory_reader(t,w,tl,session_row.actor_id) IS NOT TRUE
    OR clockgrove.talk_taken_back(t,msg) THEN
    RETURN jsonb_build_object('error','conversation_not_active');
  END IF;
  IF session_row.message_count+2 > maximum THEN
    RETURN jsonb_build_object('error','conversation_full');
  END IF;
  IF fixture IS NULL AND (scene AND clockgrove.runtime_personality_scene_authorized(
      t,w,tl,session_row.space_id)) IS NOT TRUE AND EXISTS (
    SELECT FROM clockgrove.partition_states p
      JOIN clockgrove.partition_state_rows e USING (tenant_id,timeline_id,partition_id)
      CROSS JOIN LATERAL jsonb_array_elements(e.value->1) component
    WHERE (p.tenant_id,p.world_id,p.timeline_id,p.partition_id,p.space_id)
      =(t,w,tl,session_row.partition_id,session_row.space_id)
      AND e.collection='thing' AND e.row_key=session_row.actor_id
      AND component->>0='scriptedConversationLines'
  ) THEN RETURN jsonb_build_object('error','conversation_not_found'); END IF;
  IF EXISTS (SELECT FROM clockgrove.world_mode(t,w,tl,session_row.space_id)
             WHERE mode IN ('read_only','paused')) THEN
    RETURN jsonb_build_object('error','world_mode_refused');
  END IF;
  IF clockgrove.admit_preview_activity(t,w,tl) IS NOT TRUE THEN
    RETURN jsonb_build_object('error','branch_stopped');
  END IF;
  IF fixture IS NOT NULL THEN
    PERFORM clockgrove.require_paired_fixture(t,w,tl,sess,session_row.actor_id,principal,fixture);
  END IF;

  IF jsonb_array_length(sealed) IS DISTINCT FROM 2 OR NOT (
    sealed @> jsonb_build_array(jsonb_build_object('artifactId',inbound_id),
                                jsonb_build_object('artifactId',input_id))
  ) THEN RETURN jsonb_build_object('error','message_id_reused'); END IF;
  -- A version alone cannot distinguish two creators of the first key.
  IF sealed->0 ? 'initialKey' THEN
    BEGIN
      INSERT INTO clockgrove.artifact_data_keys
        (tenant_id,world_id,privacy_class,key_version,kek_id,wrapped_key)
        VALUES (t,w,'conversation',1,sealed#>>'{0,initialKey,kekId}',
                decode(sealed#>>'{0,initialKey,wrapped}','hex'))
        ON CONFLICT DO NOTHING;
      IF NOT FOUND THEN RETURN jsonb_build_object('error','stale_key'); END IF;
    EXCEPTION
      WHEN insufficient_privilege THEN RAISE EXCEPTION 'artifact write refused' USING ERRCODE='CGA01';
      WHEN foreign_key_violation THEN RAISE EXCEPTION 'unknown artifact partition' USING ERRCODE='CGA02';
    END;
  END IF;
  SELECT max(k.key_version) INTO version FROM clockgrove.artifact_data_keys k
    WHERE (k.tenant_id,k.world_id,k.privacy_class)=(t,w,'conversation');
  IF version IS NULL OR EXISTS (SELECT FROM jsonb_array_elements(sealed) a
    WHERE (a->>'dataKeyVersion')::integer IS DISTINCT FROM version) THEN
    RETURN jsonb_build_object('error','stale_key');
  END IF;

  -- Only an artifact insert refusal belongs to the artifact store.
  BEGIN
    INSERT INTO clockgrove.artifact_references(
      tenant_id,world_id,timeline_id,partition_id,space_id,artifact_id,content_hash,media_type,
      inline_content,byte_length,privacy_class,retention_class,encryption,data_key_version,storage_key)
      SELECT t,w,tl,session_row.partition_id,session_row.space_id,a->>'artifactId',a->>'contentHash',
        a->>'mediaType',decode(a->>'content','hex'),(a->>'byteLength')::bigint,
        'conversation','durable','aes-256-gcm-v1',version,a->>'storageKey'
      FROM jsonb_array_elements(sealed) a;
  EXCEPTION
    WHEN insufficient_privilege THEN RAISE EXCEPTION 'artifact write refused' USING ERRCODE='CGA01';
    WHEN foreign_key_violation THEN RAISE EXCEPTION 'unknown artifact partition' USING ERRCODE='CGA02';
  END;

  -- Check mute in the insert statement. A refusal rolls back both private references.
  INSERT INTO clockgrove.conversation_turn_fibers(
    tenant_id,session_id,message_id,world_id,timeline_id,actor_id,principal_id,persona_id,
    input_artifact_id,inbound_artifact_id,preview_fixture_run_key)
    SELECT t,sess,msg,w,tl,session_row.actor_id,principal,persona,input_id,inbound_id,fixture
      WHERE NOT clockgrove.actor_muted(t,w,tl,session_row.actor_id,sess)
    RETURNING * INTO fiber;
  IF NOT FOUND THEN RAISE EXCEPTION 'muted' USING ERRCODE='CGM01'; END IF;
  IF holder IS NOT NULL THEN
    UPDATE clockgrove.conversation_turn_fibers f SET lease_epoch=1,lease_holder=holder,
      referral_dispatched=(guest IS NOT NULL AND fixture IS NULL)
      WHERE (f.tenant_id,f.session_id,f.message_id)=(t,sess,msg)
      RETURNING * INTO STRICT fiber;
  END IF;
  -- Only a newly leased guest turn consumes this snapshot. Recovery re-reads under
  -- its own caller. Read the invalidation epoch before any prompt source.
  seen := clockgrove.prompt_epoch(t,w)::text;
  IF guest IS NOT NULL AND holder IS NOT NULL AND fixture IS NULL THEN
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'policy',d.policy->'policy'->'stances',
      'manner',(SELECT member->'manner' FROM jsonb_array_elements(d.policy->'entities') member
        WHERE member->>'id'=session_row.actor_id AND member ? 'manner' LIMIT 1),
      'disclosure',CASE WHEN d.policy->>'type'=guest->>'disclosureType' THEN d.policy END
    )), '[]') INTO declarations
    FROM clockgrove_birth.pack_installations i
    JOIN clockgrove_birth.pack_artifact_resources r USING (tenant_id,pack_id,pack_version)
    CROSS JOIN LATERAL (SELECT convert_from(r.content,'UTF8')::jsonb AS policy) d
    WHERE i.tenant_id=t AND i.world_id=w AND r.resource_kind='policies'
      AND (d.policy->'policy' ? 'stances' OR d.policy->>'type' IN
        ('clockgrove.visitor-policy',guest->>'disclosureType'));

    IF EXISTS (SELECT FROM jsonb_array_elements(declarations) d
               WHERE d->>'policy' IS NOT NULL OR d->'manner'->>'promise' IS NOT NULL) THEN
      SELECT coalesce(jsonb_agg(field),'[]') INTO stance_fields
      FROM clockgrove.partition_states p
      CROSS JOIN LATERAL jsonb_array_elements(p.document->1) header
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN header->>0='header' THEN header->1->1 END) state
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN state->>0='state' THEN state->1->1 END) field
      WHERE (p.tenant_id,p.world_id,p.timeline_id)=(t,w,tl)
        AND field->>0 IN ('stances','keptPromises');
    END IF;

    SELECT ARRAY(SELECT clockgrove.media_forgotten_replies(t,sess)) INTO forgotten;
    context := jsonb_build_object(
      'configurations',coalesce((SELECT p.configurations FROM clockgrove.actor_activation_policies p
        WHERE (p.tenant_id,p.world_id,p.timeline_id,p.actor_id)=(t,w,tl,session_row.actor_id)), '[]'),
      'results',coalesce((SELECT jsonb_agg(to_jsonb(recent)) FROM (
        SELECT st.tool,st.status,st.outcome_code,st.capability_evidence->'result' AS result
        FROM clockgrove.run_steps st JOIN clockgrove.agent_runs ar USING (tenant_id,run_id)
        WHERE st.tenant_id=t AND st.session_id=sess AND st.kind='world_command_proposal'
          AND st.capability_evidence IS NOT NULL AND ar.status='completed'
          AND st.tool IN (SELECT jsonb_array_elements_text(guest->'selfCapabilities'))
        ORDER BY st.started_at DESC,st.run_id DESC LIMIT (guest->>'resultLimit')::integer
      ) recent),'[]'),
      'revoked',coalesce((SELECT p.revoked_capabilities
        FROM clockgrove.actor_capability_policy(t,w,tl,session_row.actor_id) p),ARRAY[]::text[]),
      'recall',clockgrove.memory_recall_state(t,sess,msg,fiber.lease_epoch),
      'quiet',ARRAY(SELECT component->1
        FROM clockgrove.partition_state_rows e
        CROSS JOIN LATERAL jsonb_array_elements(e.value->1) component
        WHERE (e.tenant_id,e.timeline_id,e.partition_id)=(t,tl,session_row.partition_id)
          AND e.collection='thing' AND e.row_key=session_row.actor_id AND component->>0='quietFor'),
      'runs',(SELECT count(*) FROM clockgrove.agent_runs r WHERE r.tenant_id=t AND r.session_id=sess),
      'declarations',declarations,'stances',stance_fields,
      'fields',coalesce((SELECT jsonb_object_agg(component->>0,component->1)
        FROM clockgrove.partition_states p
        JOIN clockgrove.partition_state_rows e USING (tenant_id,timeline_id,partition_id)
        CROSS JOIN LATERAL jsonb_array_elements(e.value->1) component
        WHERE (p.tenant_id,p.world_id,p.timeline_id,p.partition_id,p.space_id)
          =(t,w,tl,session_row.partition_id,session_row.space_id)
          AND e.collection='thing' AND e.row_key=session_row.actor_id
          AND component->>0 IN ('personality','scriptedConversationLines')
          AND scene AND clockgrove.runtime_personality_scene_authorized(t,w,tl,session_row.space_id)), '{}'),
      'documents',ARRAY(SELECT to_jsonb(c) FROM clockgrove.actor_context_candidates(t,sess) c),
      'guides',ARRAY(SELECT to_jsonb(g) FROM clockgrove.shared_guide_context(t,sess) g),
      'messages',ARRAY(
        SELECT jsonb_build_object('sequence',m.sequence,'message_id',m.message_id,'role',m.role,
          'content_artifact_id',m.content_artifact_id,'artifact',
          CASE WHEN a.inline_content IS NOT NULL THEN jsonb_build_object(
            'tenant_id',t,'world_id',w,'timeline_id',tl,'partition_id',a.partition_id,
            'space_id',a.space_id,'artifact_id',a.artifact_id,'content_hash',a.content_hash,
            'media_type',a.media_type,'byte_length',a.byte_length,'privacy_class',a.privacy_class,
            'retention_class',a.retention_class,'encryption',a.encryption,
            'data_key_version',a.data_key_version,'content',encode(a.inline_content,'base64')) END)
        FROM clockgrove.conversation_messages m
        LEFT JOIN clockgrove.artifact_references a ON
          (a.tenant_id,a.world_id,a.timeline_id,a.partition_id,a.space_id,a.artifact_id)
          =(t,w,tl,session_row.partition_id,session_row.space_id,m.content_artifact_id)
          AND a.privacy_class='conversation' AND a.data_key_version=version
          AND a.erased_at IS NULL AND NOT EXISTS (SELECT FROM clockgrove.artifact_tombstones x
            WHERE x.tenant_id=t AND x.artifact_id=a.artifact_id)
        WHERE m.tenant_id=t AND m.session_id=sess AND m.sequence<=session_row.message_count
          AND m.sequence>session_row.message_count-(guest->>'historyWindow')::integer
          AND m.message_id<>ALL(forgotten) ORDER BY m.sequence),
      'spoken',(SELECT jsonb_build_object('content_artifact_id',m.content_artifact_id,
            'message_id',m.message_id,'heard',aloud.heard,
            'sources',CASE WHEN a.inline_content IS NOT NULL AND a.data_key_version=version
              AND a.privacy_class='conversation'
              AND (a.world_id,a.timeline_id,a.partition_id,a.space_id)
                =(w,tl,session_row.partition_id,session_row.space_id)
              AND NOT EXISTS (SELECT FROM clockgrove.artifact_tombstones x
                WHERE x.tenant_id=t AND x.artifact_id=a.artifact_id)
              THEN jsonb_build_object('tenant_id',t,'world_id',w,'timeline_id',tl,
                'partition_id',a.partition_id,'space_id',a.space_id,'artifact_id',a.artifact_id,
                'content_hash',a.content_hash,'media_type',a.media_type,'byte_length',a.byte_length,
                'privacy_class',a.privacy_class,'retention_class',a.retention_class,
                'encryption',a.encryption,'data_key_version',a.data_key_version,
                'content',encode(a.inline_content,'base64')) END)
        FROM clockgrove.conversation_messages m
        JOIN clockgrove.artifact_references a ON a.tenant_id=m.tenant_id AND a.erased_at IS NULL
          AND a.artifact_id=m.content_artifact_id||(guest->>'sourcesSuffix')
        LEFT JOIN LATERAL (
          SELECT CASE WHEN f.spoken_sentences=0 THEN 0 ELSE coalesce(f.spoken_claims[(
            SELECT count(*) FROM clockgrove.command_receipts l WHERE l.tenant_id=t
              AND l.status='committed' AND l.command_id=ANY(ARRAY(
                SELECT f.message_id||':'||(guest->>'linePrefix')||(n-1)
                FROM generate_series(1,cardinality(f.spoken_claims)) n)))],0) END AS heard
          FROM clockgrove.conversation_turn_fibers f
          WHERE f.tenant_id=t AND f.session_id=sess AND f.spoken_sentences IS NOT NULL
            AND f.message_id=left(m.message_id,-length(guest->>'replySuffix'))) aloud ON true
        WHERE m.tenant_id=t AND m.session_id=sess AND m.role='actor'
          AND m.message_id<>ALL(forgotten) AND aloud.heard IS DISTINCT FROM 0
        ORDER BY m.sequence DESC LIMIT 1));
  END IF;
  RETURN jsonb_build_object('context',context,'fiber',to_jsonb(fiber),'session',opened,'message_count',session_row.message_count,
    'epoch',seen,
    'revision',coalesce((SELECT p.revision FROM clockgrove.partition_states p
      WHERE (p.tenant_id,p.world_id,p.timeline_id,p.partition_id)=(t,w,tl,session_row.partition_id)),0),
    'taken_back',clockgrove.conversation_taken_back(t,tl,sess));
EXCEPTION
  WHEN SQLSTATE 'CGM01' THEN RETURN jsonb_build_object('error','conversation_muted');
  WHEN SQLSTATE 'CG021' THEN RETURN jsonb_build_object('error','conversation_full');
  WHEN unique_violation THEN
    IF EXISTS (SELECT FROM clockgrove.artifact_references a
      WHERE a.tenant_id=t AND a.artifact_id IN (inbound_id,input_id)) THEN
      RETURN jsonb_build_object('error','message_id_reused');
    END IF;
    RETURN jsonb_build_object('error','conversation_busy');
END $$;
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
    referral_checked=publication ? 'referral',
    referral=nullif(publication->'referral','null'::jsonb),
    said_message_id=publication->>'said',phase='model_running'
    WHERE (x.tenant_id,x.session_id,x.message_id)=(t,sess,msg) RETURNING * INTO STRICT f;
  IF spending IS NULL THEN RETURN to_jsonb(f); END IF;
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
  RETURN to_jsonb(f) || jsonb_build_object('reservation',reservation,'admission',admission,'bound_step',bound_step);
END $$;
