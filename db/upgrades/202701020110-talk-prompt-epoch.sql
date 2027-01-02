DROP FUNCTION clockgrove.talk_ready(text,text,text,text,text,bigint,text,integer,bigint,bigint,boolean,boolean);
-- The claim opened a model attempt with its prompt. Reserve and admit that attempt
-- under one life and lease fence. A tool continuation needs its own prompt instead.
CREATE FUNCTION clockgrove.talk_ready(
  t text, w text, tl text, sess text, msg text, epoch bigint, run text,
  max_steps integer, max_cost bigint, reserve_cost bigint, withheld boolean, audit boolean, seen bigint
) RETURNS TABLE(reservation text, admission jsonb)
LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog AS $$
DECLARE
  session_state text;
BEGIN
  -- The prompt already belongs to a run. Only an unclaimed artifact can be
  -- erased here, so pass no artifact id. Take media and undo locks before life.
  IF clockgrove.prompt_outdated(t,w,seen,NULL) THEN
    RETURN QUERY SELECT 'outdated'::text, NULL::jsonb;
    RETURN;
  END IF;
  -- As in sessionActorDead, lock heads before states and read life after waiting.
  PERFORM fenced FROM clockgrove.conversation_sessions s
    CROSS JOIN LATERAL clockgrove.lock_partition_states(s.tenant_id,s.world_id,s.timeline_id,ARRAY(
      SELECT p.partition_id FROM clockgrove.partition_states p
      WHERE (p.tenant_id,p.world_id,p.timeline_id)=(s.tenant_id,s.world_id,s.timeline_id)
        AND (p.partition_id=s.partition_id
          OR p.partition_id IN (SELECT clockgrove.partitions_holding(s.tenant_id,s.world_id,s.timeline_id,s.actor_id)))
    )) AS fenced
    WHERE s.tenant_id=t AND s.session_id=sess;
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
