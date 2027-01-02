-- The runtime resolves the player's opaque citation against their own
-- perception history. Only the resolved journal id ever reaches this function.
CREATE OR REPLACE FUNCTION clockgrove.report_visitor(t text,w text,persona text,chosen text,words text,observed jsonb,request_key text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  caller text := clockgrove.runtime_principal_id();
  subject text;
  next_id bigint;
  previous clockgrove.visitor_reviews;
BEGIN
  -- Hosted deployments log in as the schema owner. Local installations
  -- use a login with SET ROLE instead. Never receipt an orphaned inbox.
  IF NOT EXISTS (
    SELECT FROM pg_roles p
    WHERE p.rolcanlogin AND has_database_privilege(p.oid,current_database(),'CONNECT')
      AND pg_has_role(p.oid,'clockgrove_migrator','SET'))
    OR has_function_privilege('clockgrove_migrator',
      to_regprocedure('clockgrove.operator_reports(text,bigint,boolean)'),'EXECUTE') IS NOT TRUE
    OR current_setting('app.caller_kind',true) IS DISTINCT FROM 'person'
    OR clockgrove.runtime_can_access(t,'public_scene') IS NOT TRUE
    OR length(words)>500 OR request_key IS NULL OR length(request_key) NOT BETWEEN 1 AND 64
    OR observed->>'personId' IS DISTINCT FROM persona
    OR NOT EXISTS (SELECT FROM clockgrove.world_memberships m
      WHERE (m.tenant_id,m.world_id,m.principal_id)=(t,w,caller) AND clockgrove.membership_in_force(m)
        AND NOT ('actor'=ANY(m.roles)) AND m.privacy_ceiling->'allowedCategories' ? 'public_scene')
  THEN RAISE EXCEPTION 'visitor report refused' USING ERRCODE='42501'; END IF;

  INSERT INTO clockgrove.visitor_moderation_settings(tenant_id,world_id,last_id) VALUES(t,w,1)
    ON CONFLICT (tenant_id,world_id) DO UPDATE SET last_id=clockgrove.visitor_moderation_settings.last_id+1
    RETURNING last_id INTO next_id;
  SELECT * INTO previous FROM clockgrove.visitor_reviews
    WHERE (tenant_id,world_id,reporter,request_id)=(t,w,caller,request_key) AND reopens IS NULL;
  IF FOUND THEN
    IF (previous.evidence->>'personId',previous.event_id,previous.note) IS DISTINCT FROM (persona,chosen,words)
    THEN RAISE EXCEPTION 'visitor report refused' USING ERRCODE='42501'; END IF;
    RETURN 'duplicate:' || previous.review_id::text;
  END IF;

  subject := (SELECT DISTINCT m.principal_id FROM clockgrove.world_memberships m
    WHERE m.tenant_id=t AND m.world_id=w AND m.persona_id=persona
      AND clockgrove.membership_in_force(m) AND NOT ('actor'=ANY(m.roles))
      AND m.principal_id NOT LIKE 'system:%');
  IF subject IS NULL OR subject=ANY(clockgrove.visitor_principals(t,w,caller)) OR (chosen IS NOT NULL AND NOT EXISTS (
    SELECT FROM clockgrove.journal_events e WHERE (e.tenant_id,e.world_id,e.event_id,e.principal_id)=(t,w,chosen,subject)))
  THEN RAISE EXCEPTION 'visitor report refused' USING ERRCODE='42501'; END IF;

  -- Never copy erasable playback into permanent evidence. A visible writing
  -- can be read with the report only while its own words still exist.
  IF observed ? 'readLater' THEN
    IF EXISTS (SELECT FROM clockgrove.journal_events e JOIN clockgrove.media_writings m
      ON (m.tenant_id,m.world_id,m.writing_id)=(t,w,e.payload->>'writingId')
      WHERE (e.tenant_id,e.world_id,e.event_id,e.event_type)=(t,w,chosen,'visitor.written')
        AND strpos(observed#>>'{readLater,text}',m.words)>0) THEN
      observed := jsonb_set(observed,'{readLater}',(observed->'readLater') - 'text');
    ELSE
      observed := observed - 'readLater';
    END IF;
  END IF;
  INSERT INTO clockgrove.visitor_reviews
    (tenant_id,world_id,review_id,event_id,speaker,targets,flagged,reporter,note,evidence,request_id)
    VALUES(t,w,next_id,chosen,subject,'{}',false,caller,words,observed,request_key);
  RETURN next_id::text;
END $$;
REVOKE ALL ON FUNCTION clockgrove.report_visitor(text,text,text,text,text,jsonb,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.report_visitor(text,text,text,text,text,jsonb,text) TO clockgrove_runtime;

CREATE TABLE clockgrove.visitor_report_reads (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  review_id bigint NOT NULL,
  reader text NOT NULL,
  read_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  FOREIGN KEY (tenant_id,world_id,review_id) REFERENCES clockgrove.visitor_reviews
);
CREATE INDEX visitor_report_reads_by_review ON clockgrove.visitor_report_reads (tenant_id,world_id,review_id);
ALTER TABLE clockgrove.visitor_report_reads ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.visitor_report_reads FORCE ROW LEVEL SECURITY;
CREATE TRIGGER visitor_report_reads_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON clockgrove.visitor_report_reads
  FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

-- Only the deployment role can call the operator functions. The name
-- distinguishes people sharing the deployment login, never authorizes them.
CREATE OR REPLACE FUNCTION clockgrove.report_operator(who text) RETURNS text
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  IF who IS NULL OR btrim(who)='' OR who ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'operator name required';
  END IF;
  RETURN 'operator:' || current_setting('session_authorization') || ':' || btrim(who);
END $$;
REVOKE ALL ON FUNCTION clockgrove.report_operator(text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION clockgrove.read_visitor_report(r clockgrove.visitor_reviews,
  a clockgrove.visitor_moderator_actions, actor text) RETURNS jsonb
LANGUAGE sql SET search_path TO pg_catalog AS $$
  INSERT INTO clockgrove.visitor_report_reads(tenant_id,world_id,review_id,reader)
    VALUES (r.tenant_id,r.world_id,r.review_id,actor);
  SELECT jsonb_build_object('id',r.review_id::text,'speaker',r.speaker,'eventId',r.event_id,
    'reporter',r.reporter,'note',r.note,'reportedAt',r.reported_at,'evidence',r.evidence,
    'targets',r.targets,'flagged',false,'text',coalesce(CASE WHEN r.evidence ? 'readLater' THEN
      (SELECT m.words FROM clockgrove.journal_events e JOIN clockgrove.media_writings m
        ON (m.tenant_id,m.world_id,m.writing_id)=(r.tenant_id,r.world_id,e.payload->>'writingId')
        WHERE (e.tenant_id,e.world_id,e.event_id)=(r.tenant_id,r.world_id,r.event_id)) END,
      r.evidence#>>'{moment,text}',''),
    'context',ARRAY(SELECT m->>'text' FROM jsonb_array_elements(r.evidence->'before') m),
    'action',a.action,'moderator',a.moderator,'reopens',r.reopens::text,
    'reopenedBy',r.reopened_by,'reopenedAt',r.reopened_at,'reason',a.reason,'decidedAt',a.recorded_at)
$$;
REVOKE ALL ON FUNCTION clockgrove.read_visitor_report(clockgrove.visitor_reviews,clockgrove.visitor_moderator_actions,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION clockgrove.operator_reports(who text,skip bigint DEFAULT 0,history boolean DEFAULT false)
RETURNS SETOF jsonb LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
DECLARE
  actor text := clockgrove.report_operator(who);
BEGIN
  RETURN QUERY
    SELECT jsonb_build_object('tenantId',(page.r).tenant_id,'worldId',(page.r).world_id)
      || clockgrove.read_visitor_report(page.r,page.a,actor)
    FROM (
      SELECT r,a FROM clockgrove.visitor_reviews r
      LEFT JOIN clockgrove.visitor_moderator_actions a USING (tenant_id,world_id,review_id)
      WHERE r.reporter IS NOT NULL AND (history OR a.action IS NULL)
      ORDER BY r.reported_at,r.tenant_id,r.world_id,r.review_id LIMIT 50 OFFSET skip
    ) page ORDER BY (page.r).reported_at,(page.r).tenant_id,(page.r).world_id,(page.r).review_id;
END $$;
REVOKE ALL ON FUNCTION clockgrove.operator_reports(text,bigint,boolean) FROM PUBLIC;

CREATE OR REPLACE FUNCTION clockgrove.visitor_reports(t text,w text,after_id bigint,open_only boolean)
RETURNS SETOF jsonb LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT clockgrove.read_visitor_report(r,a,clockgrove.runtime_principal_id())
  FROM clockgrove.visitor_reviews r LEFT JOIN clockgrove.visitor_moderator_actions a USING (tenant_id,world_id,review_id)
  WHERE r.tenant_id=t AND r.world_id=w AND r.review_id>after_id AND r.reporter IS NOT NULL
    AND (NOT open_only OR a.action IS NULL)
    AND clockgrove.visitor_reviewer(t,w) AND r.speaker<>ALL(clockgrove.visitor_principals(t,w,clockgrove.runtime_principal_id()))
  ORDER BY r.review_id LIMIT 50
$$;
REVOKE ALL ON FUNCTION clockgrove.visitor_reports(text,text,bigint,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.visitor_reports(text,text,bigint,boolean) TO clockgrove_runtime;

CREATE OR REPLACE FUNCTION clockgrove.visitor_moderation_queue(t text,w text,after_id bigint)
RETURNS SETOF jsonb LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT CASE WHEN r.reporter IS NOT NULL THEN
    clockgrove.read_visitor_report(r::clockgrove.visitor_reviews,a,clockgrove.runtime_principal_id())
  ELSE jsonb_build_object(
    'id',r.review_id::text,'eventId',r.event_id,'speaker',r.speaker,'targets',r.targets,
    -- Empty once the thing it was written on is erased. Words an undo took back are set aside.
    'text',CASE WHEN e.event_type='visitor.commons' THEN coalesce((SELECT words FROM clockgrove.game_writings
      WHERE (tenant_id,event_id)=(t,r.event_id)),'') WHEN e.event_type='visitor.written' THEN coalesce((SELECT words FROM clockgrove.media_writings
      WHERE (tenant_id,world_id,writing_id)=(t,w,e.payload->>'writingId')),(SELECT held->>'words' FROM clockgrove.taken_back_rows
      WHERE (tenant_id,world_id,timeline_id,store)=(t,w,e.timeline_id,'media_writings') AND held->>'writing_id'=e.payload->>'writingId' LIMIT 1),'') ELSE e.payload->>'text' END,'flagged',r.flagged,'action',a.action,'moderator',a.moderator,
    'context',ARRAY(SELECT prior.line FROM (
      SELECT c.payload->>'text' AS line,c.partition_sequence
      FROM clockgrove.journal_events c
      WHERE c.tenant_id=t AND c.world_id=w AND c.partition_id=e.partition_id
        AND (c.timeline_id=e.timeline_id OR EXISTS (
          SELECT FROM clockgrove.public_graph_fork_cut(t,w,e.timeline_id) cut
          WHERE cut.partition_id=e.partition_id AND c.timeline_id=cut.parent_timeline_id
            AND c.partition_sequence<=cut.head_sequence))
        AND c.space_id=e.space_id AND c.payload->>'spaceId'=e.payload->>'spaceId'
        AND c.partition_sequence<e.partition_sequence
        AND c.event_type='VisitorSpeech' AND c.payload->>'kind' IN ('say','emote')
      ORDER BY c.partition_sequence DESC LIMIT 3
    ) prior ORDER BY prior.partition_sequence)) END
  FROM (
    SELECT v.* FROM clockgrove.visitor_reviews v
    WHERE v.tenant_id=t AND v.world_id=w AND v.review_id>after_id
      AND clockgrove.visitor_reviewer(t,w)
      AND CASE WHEN v.reporter IS NULL THEN v.event_id IS NOT NULL
        ELSE v.speaker<>ALL(clockgrove.visitor_principals(t,w,clockgrove.runtime_principal_id())) END
    ORDER BY v.review_id LIMIT 50
  ) r
  LEFT JOIN clockgrove.journal_events e ON r.reporter IS NULL AND (e.tenant_id,e.event_id)=(t,r.event_id)
  LEFT JOIN clockgrove.visitor_moderator_actions a ON
    (a.tenant_id,a.world_id,a.review_id)=(t,w,r.review_id)
  ORDER BY r.review_id
$$;
REVOKE ALL ON FUNCTION clockgrove.visitor_moderation_queue(text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.visitor_moderation_queue(text,text,bigint) TO clockgrove_runtime;

CREATE OR REPLACE FUNCTION clockgrove.record_visitor_decision(actor text,t text,w text,id bigint,action text,reason text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
DECLARE
  subject text;
  people text[];
  next_id bigint;
BEGIN
  IF length(reason)>500
     OR action IS NULL OR action NOT IN ('dismiss','warn','mute','remove') THEN
    RAISE EXCEPTION 'visitor action refused' USING ERRCODE='42501';
  END IF;
  SELECT speaker INTO subject FROM clockgrove.visitor_reviews
    WHERE tenant_id=t AND world_id=w AND review_id=id AND (flagged OR reporter IS NOT NULL);
  people := clockgrove.visitor_principals(t,w,subject);
  IF subject IS NULL OR subject=ANY(clockgrove.visitor_principals(t,w,actor))
    OR (action IN ('mute','remove') AND EXISTS (
      SELECT FROM clockgrove.world_memberships m WHERE m.tenant_id=t AND m.world_id=w
        AND m.principal_id=ANY(people)
        AND clockgrove.membership_in_force(m) AND 'owner'=ANY(m.roles)))
  THEN RAISE EXCEPTION 'visitor action refused' USING ERRCODE='42501'; END IF;
  IF action='remove' THEN
    PERFORM clockgrove.lock_visitor_admission(t,w,subject);
    PERFORM FROM clockgrove.world_memberships m WHERE m.tenant_id=t AND m.world_id=w
      AND m.principal_id=ANY(people)
      AND clockgrove.membership_in_force(m) FOR UPDATE;
  END IF;
  UPDATE clockgrove.visitor_moderation_settings SET last_id=last_id+1
    WHERE tenant_id=t AND world_id=w RETURNING last_id INTO next_id;
  INSERT INTO clockgrove.visitor_moderator_actions
    (tenant_id,world_id,review_id,action_id,moderator,speaker,action,reason)
    VALUES(t,w,id,next_id,actor,subject,action,reason)
    ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RAISE EXCEPTION 'visitor action refused' USING ERRCODE='42501'; END IF;
  IF action='remove' THEN PERFORM clockgrove.suspend_visitor(t,w,subject); END IF;
END $$;
REVOKE ALL ON FUNCTION clockgrove.record_visitor_decision(text,text,text,bigint,text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION clockgrove.act_on_visitor_flag(t text,w text,id bigint,action text,reason text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.visitor_reviewer(t,w) IS NOT TRUE THEN
    RAISE EXCEPTION 'visitor action refused' USING ERRCODE='42501';
  END IF;
  PERFORM clockgrove.record_visitor_decision(clockgrove.runtime_principal_id(),t,w,id,action,reason);
END $$;
REVOKE ALL ON FUNCTION clockgrove.act_on_visitor_flag(text,text,bigint,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.act_on_visitor_flag(text,text,bigint,text,text) TO clockgrove_runtime;

CREATE OR REPLACE FUNCTION clockgrove.operator_decide(who text,t text,w text,id bigint,action text,reason text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM clockgrove.visitor_reviews
    WHERE (tenant_id,world_id,review_id)=(t,w,id) AND reporter IS NOT NULL)
  THEN RAISE EXCEPTION 'unknown player report'; END IF;
  PERFORM clockgrove.record_visitor_decision(clockgrove.report_operator(who),t,w,id,action,reason);
END $$;
REVOKE ALL ON FUNCTION clockgrove.operator_decide(text,text,text,bigint,text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION clockgrove.reverse_visitor_decision(actor text,t text,w text,id bigint)
RETURNS void LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
DECLARE
  decision clockgrove.visitor_moderator_actions;
  next_id bigint;
BEGIN
  SELECT * INTO decision FROM clockgrove.visitor_moderator_actions
    WHERE tenant_id=t AND world_id=w AND review_id=id;
  IF NOT FOUND THEN RAISE EXCEPTION 'visitor undo refused' USING ERRCODE='42501'; END IF;
  IF decision.action='remove' THEN PERFORM clockgrove.lock_visitor_admission(t,w,decision.speaker); END IF;
  UPDATE clockgrove.visitor_moderation_settings SET last_id=last_id+1
    WHERE tenant_id=t AND world_id=w RETURNING last_id INTO next_id;
  INSERT INTO clockgrove.visitor_reviews
    (tenant_id,world_id,review_id,event_id,speaker,targets,flagged,reporter,note,evidence,request_id,reported_at,reopens,reopened_by,reopened_at)
    SELECT t,w,next_id,event_id,speaker,targets,flagged,reporter,note,evidence,request_id,reported_at,id,
      actor,statement_timestamp()
    FROM clockgrove.visitor_reviews WHERE (tenant_id,world_id,review_id)=(t,w,id)
    ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RAISE EXCEPTION 'visitor undo refused' USING ERRCODE='42501'; END IF;
  IF decision.action='remove' THEN PERFORM clockgrove.restore_visitor(t,w,decision.speaker); END IF;
END $$;
REVOKE ALL ON FUNCTION clockgrove.reverse_visitor_decision(text,text,text,bigint) FROM PUBLIC;

CREATE OR REPLACE FUNCTION clockgrove.undo_visitor_action(t text,w text,id bigint)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.visitor_reviewer(t,w) IS NOT TRUE OR clockgrove.runtime_moderation_operator(t,w) IS NOT TRUE THEN
    RAISE EXCEPTION 'visitor undo refused' USING ERRCODE='42501';
  END IF;
  PERFORM clockgrove.reverse_visitor_decision(clockgrove.runtime_principal_id(),t,w,id);
END $$;
REVOKE ALL ON FUNCTION clockgrove.undo_visitor_action(text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.undo_visitor_action(text,text,bigint) TO clockgrove_runtime;

CREATE OR REPLACE FUNCTION clockgrove.operator_undo(who text,t text,w text,id bigint)
RETURNS void LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM clockgrove.visitor_reviews
    WHERE (tenant_id,world_id,review_id)=(t,w,id) AND reporter IS NOT NULL)
  THEN RAISE EXCEPTION 'unknown player report'; END IF;
  PERFORM clockgrove.reverse_visitor_decision(clockgrove.report_operator(who),t,w,id);
END $$;
REVOKE ALL ON FUNCTION clockgrove.operator_undo(text,text,text,bigint) FROM PUBLIC;

CREATE OR REPLACE FUNCTION clockgrove.delete_kept_worlds(t text, doomed text[]) RETURNS void
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
DECLARE
  guests text[];
  towns text[];
BEGIN
  -- Wait for in-flight foreign key references before taking the deletion snapshot.
  PERFORM 1 FROM clockgrove.worlds WHERE tenant_id = t AND world_id = ANY (doomed) FOR UPDATE;
  PERFORM clockgrove.queue_expired_owners(t, doomed);
  SELECT array_agg(DISTINCT k.town_world_id) FILTER (WHERE k.town_world_id IS NOT NULL)
    INTO towns FROM clockgrove_birth.kept_worlds k WHERE k.tenant_id = t AND k.world_id = ANY (doomed);
  SELECT array_agg(DISTINCT departing.principal_id) INTO guests FROM clockgrove.world_memberships departing
    WHERE departing.tenant_id = t AND departing.world_id = ANY (doomed) AND departing.principal_id LIKE 'guest:%';
  -- Serialize two last-world sweeps and wait for in-flight admissions and account links.
  PERFORM FROM clockgrove_management.principals p WHERE p.principal_id = ANY (guests)
    ORDER BY p.principal_id FOR UPDATE;
  PERFORM FROM clockgrove.tenant_principals p WHERE p.tenant_id = t AND p.principal_id = ANY (guests)
    ORDER BY p.principal_id FOR UPDATE;
  WITH d1 AS (DELETE FROM clockgrove.actor_activation_policies WHERE tenant_id = t AND world_id = ANY (doomed)),
  d2 AS (DELETE FROM clockgrove.actor_activations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d3 AS (DELETE FROM clockgrove.actor_beliefs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d4 AS (DELETE FROM clockgrove.actor_document_versions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d5 AS (DELETE FROM clockgrove.actor_documents WHERE tenant_id = t AND world_id = ANY (doomed)),
  d6 AS (DELETE FROM clockgrove.actor_mute_changes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d7 AS (DELETE FROM clockgrove.actor_mutes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d8 AS (DELETE FROM clockgrove.actor_policy_bindings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d9 AS (DELETE FROM clockgrove.actor_policy_retirements WHERE tenant_id = t AND world_id = ANY (doomed)),
  d10 AS (DELETE FROM clockgrove.actor_process_segments WHERE tenant_id = t AND process_id IN (SELECT process_id FROM clockgrove.actor_processes WHERE tenant_id = t AND world_id = ANY (doomed))),
  d11 AS (DELETE FROM clockgrove.actor_processes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d12 AS (DELETE FROM clockgrove.actor_relationships WHERE tenant_id = t AND world_id = ANY (doomed)),
  d13 AS (DELETE FROM clockgrove.actor_reply_shadow WHERE tenant_id = t AND world_id = ANY (doomed)),
  d14 AS (DELETE FROM clockgrove.agent_runs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d15 AS (DELETE FROM clockgrove.artifact_data_keys WHERE tenant_id = t AND world_id = ANY (doomed)),
  d16 AS (DELETE FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed)),
  d17 AS (DELETE FROM clockgrove.artifact_tombstones WHERE tenant_id = t AND world_id = ANY (doomed)),
  d18 AS (DELETE FROM clockgrove.authoring_workflow_events WHERE tenant_id = t AND authority_decision_id IN (SELECT authority_decision_id FROM clockgrove.authority_decisions WHERE tenant_id = t AND world_id = ANY (doomed))),
  d19 AS (DELETE FROM clockgrove.authoring_workflow_transitions WHERE tenant_id = t AND run_id IN (SELECT run_id FROM clockgrove.authoring_workflows WHERE tenant_id = t AND world_id = ANY (doomed))),
  d20 AS (DELETE FROM clockgrove.authoring_workflows WHERE tenant_id = t AND world_id = ANY (doomed)),
  d21 AS (DELETE FROM clockgrove.authority_decisions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d22 AS (DELETE FROM clockgrove.changeset_applications WHERE tenant_id = t AND (branch_timeline_id, changeset_id) IN (SELECT branch_timeline_id, changeset_id FROM clockgrove.changesets WHERE tenant_id = t AND world_id = ANY (doomed))),
  d23 AS (DELETE FROM clockgrove.changesets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d24 AS (DELETE FROM clockgrove.channel_bindings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d25 AS (DELETE FROM clockgrove.clock_admissions WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d26 AS (DELETE FROM clockgrove.cognitive_embeddings WHERE tenant_id = t AND world_id = ANY (doomed)),
  recall AS (DELETE FROM clockgrove.resident_recall WHERE tenant_id = t AND world_id = ANY (doomed)),
  d27 AS (DELETE FROM clockgrove.cognitive_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d28 AS (DELETE FROM clockgrove.cognitive_search WHERE tenant_id = t AND world_id = ANY (doomed)),
  d29 AS (DELETE FROM clockgrove.command_receipts WHERE tenant_id = t AND target_address ->> 'worldId' = ANY (doomed)),
  d30 AS (DELETE FROM clockgrove.compiled_policy_artifacts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d31 AS (DELETE FROM clockgrove.consolidation_jobs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d32 AS (DELETE FROM clockgrove.consolidation_wake_inputs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d33 AS (DELETE FROM clockgrove.context_manifests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d34 AS (DELETE FROM clockgrove.conversation_messages WHERE tenant_id = t AND (content_artifact_id, privacy_class) IN (SELECT artifact_id, privacy_class FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed))),
  d35 AS (DELETE FROM clockgrove.conversation_participants WHERE tenant_id = t AND session_id IN (SELECT session_id FROM clockgrove.conversation_sessions WHERE tenant_id = t AND world_id = ANY (doomed))),
  d36 AS (DELETE FROM clockgrove.conversation_sessions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d37 AS (DELETE FROM clockgrove.conversation_turn_fibers WHERE tenant_id = t AND world_id = ANY (doomed)),
  d38 AS (DELETE FROM clockgrove.conversation_turns WHERE tenant_id = t AND (session_id, input_sequence) IN (SELECT session_id, sequence FROM clockgrove.conversation_messages WHERE tenant_id = t AND (content_artifact_id, privacy_class) IN (SELECT artifact_id, privacy_class FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed)))),
  d39 AS (DELETE FROM clockgrove.decision_call_recoveries WHERE tenant_id = t AND world_id = ANY (doomed)),
  d40 AS (DELETE FROM clockgrove.decision_calls WHERE tenant_id = t AND world_id = ANY (doomed)),
  d41 AS (DELETE FROM clockgrove.decision_cognition_reads WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d42 AS (DELETE FROM clockgrove.decision_utility_inputs WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d43 AS (DELETE FROM clockgrove.deliveries WHERE tenant_id = t AND world_id = ANY (doomed)),
  d44 AS (DELETE FROM clockgrove.delivery_consent WHERE tenant_id = t AND world_id = ANY (doomed)),
  d45 AS (DELETE FROM clockgrove.delivery_sink_receipts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d46 AS (DELETE FROM clockgrove.document_change_sets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_earlier_places AS (DELETE FROM clockgrove.earlier_places WHERE tenant_id = t AND world_id = ANY (doomed)),
  d47 AS (DELETE FROM clockgrove.effect_approvals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d48 AS (DELETE FROM clockgrove.effect_attempts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d49 AS (DELETE FROM clockgrove.effect_intents WHERE tenant_id = t AND world_id = ANY (doomed)),
  d50 AS (DELETE FROM clockgrove.effect_resolutions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d51 AS (DELETE FROM clockgrove.embedding_routes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d52 AS (DELETE FROM clockgrove.embedding_sweeps WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_taken_back AS (DELETE FROM clockgrove.taken_back WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_taken_back_rows AS (DELETE FROM clockgrove.taken_back_rows WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_undo_images AS (DELETE FROM clockgrove.undo_images WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d_undo_lines AS (DELETE FROM clockgrove.undo_lines WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_undo_points AS (DELETE FROM clockgrove.undo_points WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_undo_requests AS (DELETE FROM clockgrove.undo_requests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d53 AS (DELETE FROM clockgrove.event_dispatches WHERE tenant_id = t AND world_id = ANY (doomed)),
  d54 AS (DELETE FROM clockgrove.journal_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d55 AS (DELETE FROM clockgrove.feature_model_calls WHERE tenant_id = t AND world_id = ANY (doomed)),
  d56 AS (DELETE FROM clockgrove.field_guide_operations WHERE tenant_id = t AND proposal_artifact_id IN (SELECT artifact_id FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed))),
  d_fork_points AS (DELETE FROM clockgrove.fork_points WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_fork_rows AS (DELETE FROM clockgrove.fork_row_changes WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d_fork_decay AS (DELETE FROM clockgrove.fork_relationship_decay WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d57 AS (DELETE FROM clockgrove.fork_manifests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d58 AS (DELETE FROM clockgrove.graph_claims WHERE tenant_id = t AND world_id = ANY (doomed)),
  d59 AS (DELETE FROM clockgrove.graph_edges WHERE tenant_id = t AND world_id = ANY (doomed)),
  d60 AS (DELETE FROM clockgrove.graph_evidence WHERE tenant_id = t AND world_id = ANY (doomed)),
  d61 AS (DELETE FROM clockgrove.graph_nodes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d62 AS (DELETE FROM clockgrove.graph_proposal_decisions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d63 AS (DELETE FROM clockgrove.graph_proposals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d64 AS (DELETE FROM clockgrove.graph_provider_refusals WHERE tenant_id = t AND request_id IN (SELECT request_id FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed))),
  d_player_attempt_words AS (DELETE FROM clockgrove.player_attempt_words WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_pending_player_erasures AS (DELETE FROM clockgrove.pending_player_erasures WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_player_history AS (DELETE FROM clockgrove.player_history WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_player_journal_keys AS (DELETE FROM clockgrove.player_journal_keys WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_player_mutes AS (DELETE FROM clockgrove.player_mutes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_hint_requests AS (DELETE FROM clockgrove.hint_requests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_hint_rulings AS (DELETE FROM clockgrove.hint_rulings WHERE tenant_id = t AND town_id = ANY (doomed)),
  d65 AS (DELETE FROM clockgrove.ingestion_chunks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d66 AS (DELETE FROM clockgrove.ingestion_deletions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d67 AS (DELETE FROM clockgrove.ingestion_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d68 AS (DELETE FROM clockgrove.ingestion_reconcile_picks WHERE tenant_id = t AND request_id IN (SELECT request_id FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed))),
  d69 AS (DELETE FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d70_words AS (DELETE FROM clockgrove.living_report_words WHERE tenant_id = t AND world_id = ANY (doomed)),
  d70_reports AS (DELETE FROM clockgrove.living_reports WHERE tenant_id = t AND world_id = ANY (doomed)),
  d71 AS (DELETE FROM clockgrove.mcp_bindings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d72 AS (DELETE FROM clockgrove.mcp_installations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d73 AS (DELETE FROM clockgrove.mcp_read_admissions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d74 AS (DELETE FROM clockgrove.mcp_read_retry_refusals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d75 AS (DELETE FROM clockgrove.mcp_read_switches WHERE tenant_id = t AND world_id = ANY (doomed)),
  d76 AS (DELETE FROM clockgrove.mcp_read_turn_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d77 AS (DELETE FROM clockgrove.media_deletions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d78 AS (DELETE FROM clockgrove.media_consents WHERE tenant_id = t AND world_id = ANY (doomed)),
  d79_gone AS (DELETE FROM clockgrove.media_gone WHERE tenant_id = t AND world_id = ANY (doomed)),
  d79 AS (DELETE FROM clockgrove.media_items WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80 AS (DELETE FROM clockgrove.media_uploads WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_addresses AS (DELETE FROM clockgrove.member_news_addresses WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_news AS (DELETE FROM clockgrove.member_news WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_places AS (DELETE FROM clockgrove.member_news_places WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_signals AS (DELETE FROM clockgrove.member_news_signals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d81 AS (DELETE FROM clockgrove.media_forgettings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d82 AS (DELETE FROM clockgrove.media_forgotten_runs WHERE tenant_id = t AND world_id = ANY (doomed)),
  game_writings AS (DELETE FROM clockgrove.game_writings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d82_writings AS (DELETE FROM clockgrove.media_writings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d83 AS (DELETE FROM clockgrove.member_feed_cursors WHERE tenant_id = t AND world_id = ANY (doomed)),
  d84 AS (DELETE FROM clockgrove.model_breaker_transitions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d85 AS (DELETE FROM clockgrove.model_calls WHERE tenant_id = t AND world_id = ANY (doomed)),
  d86 AS (DELETE FROM clockgrove.model_delivery_heads WHERE tenant_id = t AND world_id = ANY (doomed)),
  d87 AS (DELETE FROM clockgrove.moderation_case_audit WHERE tenant_id = t AND world_id = ANY (doomed)),
  d88 AS (DELETE FROM clockgrove.moderation_case_evidence WHERE tenant_id = t AND world_id = ANY (doomed)),
  d89 AS (DELETE FROM clockgrove.moderation_case_grants WHERE tenant_id = t AND world_id = ANY (doomed)),
  d90 AS (DELETE FROM clockgrove.moderation_case_keys WHERE tenant_id = t AND world_id = ANY (doomed)),
  d91 AS (DELETE FROM clockgrove.moderation_case_widenings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d92 AS (DELETE FROM clockgrove.moderation_cases WHERE tenant_id = t AND world_id = ANY (doomed)),
  d93 AS (DELETE FROM clockgrove.moderation_eval_label_settings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d94 AS (DELETE FROM clockgrove.moderation_eval_labels WHERE tenant_id = t AND world_id = ANY (doomed)),
  d95 AS (DELETE FROM clockgrove.moderation_legal_holds WHERE tenant_id = t AND world_id = ANY (doomed)),
  d96 AS (DELETE FROM clockgrove.moderation_shadow WHERE tenant_id = t AND world_id = ANY (doomed)),
  d97 AS (DELETE FROM clockgrove.offer_presentations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d97_owners AS (DELETE FROM clockgrove.owner_placements WHERE tenant_id = t AND world_id = ANY (doomed)),
  d98 AS (DELETE FROM clockgrove.partition_cognition WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d99 AS (DELETE FROM clockgrove.partition_schedules WHERE tenant_id = t AND world_id = ANY (doomed)),
  d100 AS (DELETE FROM clockgrove.partition_state_rows WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d101 AS (DELETE FROM clockgrove.partition_states WHERE tenant_id = t AND world_id = ANY (doomed)),
  d102 AS (DELETE FROM clockgrove.perception_cursors WHERE tenant_id = t AND world_id = ANY (doomed)),
  d103 AS (DELETE FROM clockgrove.pilot_turn_budgets WHERE tenant_id = t AND session_id IN (SELECT session_id FROM clockgrove.conversation_sessions WHERE tenant_id = t AND world_id = ANY (doomed))),
  d104 AS (DELETE FROM clockgrove.pilot_world_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d105 AS (DELETE FROM clockgrove.preview_activity_receipts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d106 AS (DELETE FROM clockgrove.preview_installation_denials WHERE tenant_id = t AND world_id = ANY (doomed)),
  d107 AS (DELETE FROM clockgrove.preview_model_binding_denials WHERE tenant_id = t AND world_id = ANY (doomed)),
  d108 AS (DELETE FROM clockgrove.principal_sanction_journal WHERE tenant_id = t AND world_id = ANY (doomed)),
  d109 AS (DELETE FROM clockgrove.principal_sanction_statements WHERE tenant_id = t AND world_id = ANY (doomed)),
  d110 AS (DELETE FROM clockgrove.principal_sanctions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d111 AS (DELETE FROM clockgrove.promotions WHERE tenant_id = t AND authority_decision_id IN (SELECT authority_decision_id FROM clockgrove.authority_decisions WHERE tenant_id = t AND world_id = ANY (doomed))),
  d112 AS (DELETE FROM clockgrove.referee_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d113 AS (DELETE FROM clockgrove.rerun_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d114 AS (DELETE FROM clockgrove.retrieval_cache WHERE tenant_id = t AND world_id = ANY (doomed)),
  d115 AS (DELETE FROM clockgrove.rule_firings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d116 AS (DELETE FROM clockgrove.rule_pass_cursors WHERE tenant_id = t AND world_id = ANY (doomed)),
  d117 AS (DELETE FROM clockgrove.run_steps WHERE tenant_id = t AND run_id IN (SELECT run_id FROM clockgrove.agent_runs WHERE tenant_id = t AND world_id = ANY (doomed))),
  d118 AS (DELETE FROM clockgrove.runtime_operator_actions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d119 AS (DELETE FROM clockgrove.snapshot_cognition WHERE tenant_id = t AND snapshot_id IN (SELECT snapshot_id FROM clockgrove.snapshots WHERE tenant_id = t AND world_id = ANY (doomed))),
  d120 AS (DELETE FROM clockgrove.snapshots WHERE tenant_id = t AND world_id = ANY (doomed)),
  d121 AS (DELETE FROM clockgrove.streams WHERE tenant_id = t AND world_id = ANY (doomed)),
  d122 AS (DELETE FROM clockgrove.tenant_principals WHERE tenant_id = t AND system_world_id = ANY (doomed)),
  chains AS (DELETE FROM clockgrove.journal_chains WHERE tenant_id = t AND world_id = ANY (doomed)),
  d123 AS (DELETE FROM clockgrove.timeline_partitions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d124 AS (DELETE FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed)),
  d124_choices AS (DELETE FROM clockgrove.turn_choices WHERE tenant_id = t AND world_id = ANY (doomed)),
  d125 AS (DELETE FROM clockgrove.turn_memory_selections WHERE tenant_id = t AND (session_id, message_id) IN (SELECT session_id, message_id FROM clockgrove.conversation_turn_fibers WHERE tenant_id = t AND world_id = ANY (doomed))),
  d126 AS (DELETE FROM clockgrove.usage_admission_hooks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d127 AS (DELETE FROM clockgrove.usage_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d128 AS (DELETE FROM clockgrove.usage_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d129 AS (DELETE FROM clockgrove.usage_reservations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d130 AS (DELETE FROM clockgrove.usage_tallies WHERE tenant_id = t AND world_id = ANY (doomed)),
  d131 AS (DELETE FROM clockgrove.usage_webhooks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d132 AS (DELETE FROM clockgrove.visitor_moderation_settings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d133 AS (DELETE FROM clockgrove.visitor_moderator_actions WHERE tenant_id = t AND world_id = ANY (doomed)),
  report_reads AS (DELETE FROM clockgrove.visitor_report_reads WHERE tenant_id = t AND world_id = ANY (doomed)),
  d134 AS (DELETE FROM clockgrove.visitor_reviews WHERE tenant_id = t AND world_id = ANY (doomed)),
  d134_waiting AS (DELETE FROM clockgrove.waiting_acts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135 AS (DELETE FROM clockgrove.wake_triage WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_checks AS (DELETE FROM clockgrove.player_media_checks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_counters AS (DELETE FROM clockgrove.media_counters WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_counts AS (DELETE FROM clockgrove.player_media_counts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_media AS (DELETE FROM clockgrove.world_media WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_shelf_withdrawals AS (DELETE FROM clockgrove.media_shelf_withdrawals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_shelf AS (DELETE FROM clockgrove.media_shelf WHERE tenant_id = t AND world_id = ANY (doomed)),
  d136 AS (DELETE FROM clockgrove.world_memberships WHERE tenant_id = t AND world_id = ANY (doomed)),
  d137 AS (DELETE FROM clockgrove.world_modes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d138 AS (DELETE FROM clockgrove.world_offers WHERE tenant_id = t AND world_id = ANY (doomed)),
  d139 AS (DELETE FROM clockgrove_birth.birth_cognitive_seed_refs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d140 AS (DELETE FROM clockgrove_birth.birth_random_streams WHERE tenant_id = t AND world_id = ANY (doomed)),
  d141 AS (DELETE FROM clockgrove_birth.birth_schedules WHERE tenant_id = t AND world_id = ANY (doomed)),
  d142 AS (DELETE FROM clockgrove_birth.birth_space_state WHERE tenant_id = t AND world_id = ANY (doomed)),
  d143 AS (DELETE FROM clockgrove_birth.birth_state_sections WHERE tenant_id = t AND world_id = ANY (doomed)),
  owner_history AS (DELETE FROM clockgrove_birth.owner_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d144 AS (DELETE FROM clockgrove_birth.pack_installations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d145 AS (DELETE FROM clockgrove_birth.provisioning_cases WHERE tenant_id = t AND world_id = ANY (doomed)),
  d146 AS (DELETE FROM clockgrove_birth.world_birth_states WHERE tenant_id = t AND world_id = ANY (doomed)),
  guest_claims AS (DELETE FROM clockgrove_management.guest_claims WHERE tenant_id = t AND world_id = ANY (doomed)),
  guest_places AS (DELETE FROM clockgrove_management.guest_places WHERE tenant_id = t AND world_id = ANY (doomed)),
  d147 AS (DELETE FROM clockgrove_mcp.credentials WHERE tenant_id = t AND world_id = ANY (doomed)),
  d148 AS (DELETE FROM clockgrove_birth.world_invitations WHERE tenant_id = t AND world_id = ANY (doomed))
  DELETE FROM clockgrove.worlds WHERE tenant_id = t AND world_id = ANY (doomed);

  -- Private entry creates a town membership even when the guest never joined shared play.
  -- Keep an actual shared stay, any other private world and anyone linked to an account.
  SELECT array_agg(p.principal_id) INTO guests FROM clockgrove_management.principals p
    WHERE p.principal_id = ANY (guests)
      AND EXISTS (SELECT FROM clockgrove_management.identity_links l WHERE l.principal_id = p.principal_id
        AND l.external_identity_id = 'identity-guest-' || substr(p.principal_id, 7))
      AND NOT EXISTS (SELECT FROM clockgrove_management.identity_links l WHERE l.principal_id = p.principal_id
        AND l.external_identity_id <> 'identity-guest-' || substr(p.principal_id, 7))
      AND NOT EXISTS (SELECT FROM clockgrove_management.workspace_memberships a WHERE a.principal_id = p.principal_id)
      AND NOT EXISTS (SELECT FROM clockgrove_birth.kept_worlds k WHERE k.tenant_id = t AND k.person_id = p.principal_id)
      AND NOT EXISTS (SELECT FROM clockgrove.world_memberships remaining
        WHERE remaining.tenant_id = t AND remaining.principal_id = p.principal_id
          AND ((remaining.world_id = ANY (towns)) IS NOT TRUE OR EXISTS (
            SELECT FROM clockgrove.journal_events e
             WHERE (e.tenant_id,e.timeline_id,e.principal_id) = (remaining.tenant_id,remaining.timeline_id,remaining.principal_id)
               AND e.event_type = 'VisitorTransition' AND e.payload->>'kind' = 'joined')));
  DELETE FROM clockgrove_management.guest_places WHERE tenant_id = t AND principal_id = ANY (guests);
  DELETE FROM clockgrove.world_memberships bootstrap WHERE tenant_id = t AND principal_id = ANY (guests);
  DELETE FROM clockgrove.tenant_principals WHERE tenant_id = t AND principal_id = ANY (guests);
  DELETE FROM clockgrove_management.identity_links l WHERE l.principal_id = ANY (guests)
    AND NOT EXISTS (SELECT FROM clockgrove.tenant_principals a WHERE a.principal_id = l.principal_id);
  DELETE FROM clockgrove_management.principals p WHERE p.principal_id = ANY (guests)
    AND NOT EXISTS (SELECT FROM clockgrove.tenant_principals a WHERE a.principal_id = p.principal_id);
END $$;
REVOKE ALL ON FUNCTION clockgrove.delete_kept_worlds(text,text[]) FROM PUBLIC;
