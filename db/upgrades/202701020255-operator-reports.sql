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
  FOREIGN KEY (tenant_id,world_id,review_id) REFERENCES clockgrove.visitor_reviews ON DELETE CASCADE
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
    SELECT jsonb_build_object('tenantId',r.tenant_id,'worldId',r.world_id)
      || clockgrove.read_visitor_report(r,a,actor)
    FROM clockgrove.visitor_reviews r LEFT JOIN clockgrove.visitor_moderator_actions a USING (tenant_id,world_id,review_id)
    WHERE r.reporter IS NOT NULL AND (history OR a.action IS NULL)
    ORDER BY r.reported_at,r.tenant_id,r.world_id,r.review_id LIMIT 50 OFFSET skip;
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
  SELECT item FROM (
  (SELECT jsonb_build_object(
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
    ) prior ORDER BY prior.partition_sequence)) AS item
  FROM clockgrove.visitor_reviews r JOIN clockgrove.journal_events e USING (tenant_id,event_id)
  LEFT JOIN clockgrove.visitor_moderator_actions a ON
    (a.tenant_id,a.world_id,a.review_id)=(r.tenant_id,r.world_id,r.review_id)
  WHERE r.tenant_id=t AND r.world_id=w AND r.review_id>after_id
    AND r.reporter IS NULL AND clockgrove.visitor_reviewer(t,w)
  ORDER BY r.review_id LIMIT 50)
  UNION ALL
  SELECT * FROM clockgrove.visitor_reports(t,w,after_id,false)
  ) reviews ORDER BY (item->>'id')::bigint LIMIT 50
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
