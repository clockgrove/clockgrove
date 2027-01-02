-- Resolve a thread and return its participant-visible session in the same transaction.
CREATE FUNCTION clockgrove.talk_open(
  t text, w text, tl text, space text, principal text, persona text, candidate text,
  actor text, voice text, ch text, thread text, lock_key text
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog AS $$
DECLARE
  sess text;
  created boolean := false;
  result jsonb;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext(lock_key));
  SELECT b.session_id INTO sess
    FROM clockgrove.channel_bindings b
    JOIN clockgrove.conversation_sessions s USING (tenant_id, world_id, timeline_id, session_id)
    WHERE (b.tenant_id,b.world_id,b.timeline_id,b.principal_id,b.channel,b.thread_id)
        = (t,w,tl,principal,ch,thread);
  IF NOT FOUND THEN
    created := true;
    sess := candidate;
    -- The session insert policy reads the participant.
    INSERT INTO clockgrove.conversation_participants(tenant_id,session_id,principal_id,persona_id)
      VALUES (t,sess,principal,persona);
    INSERT INTO clockgrove.conversation_sessions(
      tenant_id,session_id,world_id,timeline_id,partition_id,space_id,actor_id,voice_mode,channel)
      SELECT tenant_id,sess,world_id,timeline_id,partition_id,space_id,actor,voice,ch
        FROM clockgrove.timeline_partitions
        WHERE (tenant_id,world_id,timeline_id,space_id)=(t,w,tl,space) LIMIT 1;
    IF NOT FOUND THEN RAISE EXCEPTION 'partition not found' USING ERRCODE='P0002'; END IF;
    IF clockgrove.admit_preview_activity(t,w,tl) IS NOT TRUE THEN
      RAISE EXCEPTION 'branch stopped' USING ERRCODE='CGB01';
    END IF;
    INSERT INTO clockgrove.channel_bindings(
      tenant_id,world_id,timeline_id,principal_id,session_id,channel,thread_id)
      VALUES (t,w,tl,principal,sess,ch,thread);
  END IF;
  SELECT jsonb_build_object(
    'created',created,'session_id',s.session_id,'tenant_id',t,'world_id',w,'timeline_id',tl,
    'partition_id',s.partition_id,'space_id',s.space_id,'actor_id',s.actor_id,
    'channel',s.channel,'voice_mode',s.voice_mode,'state',s.state,'thread_id',thread,
    'title_artifact_id',s.title_artifact_id,'message_count',s.message_count,
    'created_at',to_char(s.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'updated_at',to_char(s.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'ai_disclosure',clockgrove.world_ai_disclosure(t,w),
    'participants',(SELECT jsonb_agg(jsonb_build_object('principalId',p.principal_id,
      'personaId',p.persona_id) ORDER BY p.principal_id)
      FROM clockgrove.conversation_participants p WHERE p.tenant_id=t AND p.session_id=sess)
  ) INTO STRICT result FROM clockgrove.conversation_sessions s
    WHERE (s.tenant_id,s.world_id,s.timeline_id,s.session_id)=(t,w,tl,sess);
  RETURN result;
END $$;

REVOKE ALL ON FUNCTION clockgrove.talk_open(text,text,text,text,text,text,text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.talk_open(text,text,text,text,text,text,text,text,text,text,text,text) TO clockgrove_runtime;
