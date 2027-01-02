-- A candidate supplies the artifact associated data before the hearing event exists.
-- Nothing is written until the binding is resolved under the thread lock in talk_begin.
CREATE FUNCTION clockgrove.talk_load(
  t text,w text,tl text,space text,principal text,persona text,candidate text,
  actor text,voice text,ch text,thread text
) RETURNS TABLE (snapshot jsonb,key_version integer,kek_id text,wrapped_key bytea)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO pg_catalog AS $$
  SELECT jsonb_build_object(
    'tenant_id',t,'world_id',w,'timeline_id',tl,'session_id',coalesce(s.session_id,candidate),
    'actor_id',coalesce(s.actor_id,actor),'channel',ch,'voice_mode',coalesce(s.voice_mode,voice),
    'space_id',coalesce(s.space_id,space),'partition_id',coalesce(s.partition_id,p.partition_id),
    'thread_id',thread,'ai_disclosure',clockgrove.world_ai_disclosure(t,w),
    'participants',coalesce((SELECT jsonb_agg(jsonb_build_object('principalId',m.principal_id,
      'personaId',m.persona_id) ORDER BY m.principal_id) FROM clockgrove.conversation_participants m
      WHERE (m.tenant_id,m.session_id)=(t,s.session_id)),
      jsonb_build_array(jsonb_build_object('principalId',principal,'personaId',persona)))
  ),k.key_version,k.kek_id,k.wrapped_key
  FROM (SELECT 1) seed
  LEFT JOIN clockgrove.channel_bindings b ON
    (b.tenant_id,b.world_id,b.timeline_id,b.principal_id,b.channel,b.thread_id)=(t,w,tl,principal,ch,thread)
  LEFT JOIN clockgrove.conversation_sessions s USING (tenant_id,world_id,timeline_id,session_id)
  LEFT JOIN clockgrove.timeline_partitions p ON s.session_id IS NULL AND
    (p.tenant_id,p.world_id,p.timeline_id,p.space_id)=(t,w,tl,space)
  LEFT JOIN LATERAL (
    SELECT d.key_version,d.kek_id,d.wrapped_key FROM clockgrove.artifact_data_keys d
      WHERE (d.tenant_id,d.world_id,d.privacy_class)=(t,w,'conversation')
      ORDER BY d.key_version DESC LIMIT 1
  ) k ON true
  WHERE coalesce(s.partition_id,p.partition_id) IS NOT NULL LIMIT 1
$$;
REVOKE ALL ON FUNCTION clockgrove.talk_load(text,text,text,text,text,text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.talk_load(text,text,text,text,text,text,text,text,text,text,text) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.talk_begin(
  t text, w text, tl text, sess text, msg text, principal text, persona text, holder text,
  conveys boolean, fixture text, scene boolean, maximum integer, sealed jsonb, guest jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog AS $$
DECLARE
  session_row clockgrove.conversation_sessions%ROWTYPE;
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
  SELECT max(k.key_version) INTO version FROM clockgrove.artifact_data_keys k
    WHERE (k.tenant_id,k.world_id,k.privacy_class)=(t,w,'conversation');
  IF version IS NULL OR EXISTS (SELECT FROM jsonb_array_elements(sealed) a
    WHERE (a->>'dataKeyVersion')::integer IS DISTINCT FROM version) THEN
    RETURN jsonb_build_object('error','stale_key');
  END IF;

  INSERT INTO clockgrove.artifact_references(
    tenant_id,world_id,timeline_id,partition_id,space_id,artifact_id,content_hash,media_type,
    inline_content,byte_length,privacy_class,retention_class,encryption,data_key_version,storage_key)
    SELECT t,w,tl,session_row.partition_id,session_row.space_id,a->>'artifactId',a->>'contentHash',
      a->>'mediaType',decode(a->>'content','hex'),(a->>'byteLength')::bigint,
      'conversation','durable','aes-256-gcm-v1',version,a->>'storageKey'
    FROM jsonb_array_elements(sealed) a;

  -- Check mute in the insert statement. A refusal rolls back both private references.
  INSERT INTO clockgrove.conversation_turn_fibers(
    tenant_id,session_id,message_id,world_id,timeline_id,actor_id,principal_id,persona_id,
    input_artifact_id,inbound_artifact_id,preview_fixture_run_key)
    SELECT t,sess,msg,w,tl,session_row.actor_id,principal,persona,input_id,inbound_id,fixture
      WHERE NOT clockgrove.actor_muted(t,w,tl,session_row.actor_id,sess)
    RETURNING * INTO fiber;
  IF NOT FOUND THEN RAISE EXCEPTION 'muted' USING ERRCODE='CGM01'; END IF;
  IF holder IS NOT NULL THEN
    UPDATE clockgrove.conversation_turn_fibers f SET lease_epoch=1,lease_holder=holder
      WHERE (f.tenant_id,f.session_id,f.message_id)=(t,sess,msg)
      RETURNING * INTO STRICT fiber;
  END IF;
  RETURN jsonb_build_object('fiber',to_jsonb(fiber),'session',opened,'message_count',session_row.message_count,
    'epoch',clockgrove.prompt_epoch(t,w)::text,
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

REVOKE ALL ON FUNCTION clockgrove.talk_begin(text,text,text,text,text,text,text,text,boolean,text,boolean,integer,jsonb,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.talk_begin(text,text,text,text,text,text,text,text,boolean,text,boolean,integer,jsonb,jsonb) TO clockgrove_runtime;
