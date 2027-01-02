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
