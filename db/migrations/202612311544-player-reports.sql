ALTER TABLE clockgrove.visitor_reviews
  ALTER COLUMN event_id DROP NOT NULL,
  DROP CONSTRAINT visitor_reviews_tenant_id_event_id_key,
  ADD COLUMN reporter text,
  ADD COLUMN note text,
  ADD COLUMN evidence jsonb,
  ADD COLUMN request_id text,
  ADD COLUMN reported_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  ADD COLUMN reopens bigint,
  ADD COLUMN reopened_by text,
  ADD COLUMN reopened_at timestamptz;
ALTER TABLE clockgrove.visitor_moderator_actions
  ADD COLUMN reason text,
  DROP CONSTRAINT visitor_moderator_actions_action_check,
  ADD CHECK (action IN ('warn', 'mute', 'remove', 'dismiss'));

CREATE UNIQUE INDEX visitor_screened_event ON clockgrove.visitor_reviews (tenant_id,event_id)
  WHERE reporter IS NULL AND reopens IS NULL;
CREATE UNIQUE INDEX visitor_report_request ON clockgrove.visitor_reviews (tenant_id,world_id,reporter,request_id)
  WHERE request_id IS NOT NULL AND reopens IS NULL;
CREATE UNIQUE INDEX visitor_reopened ON clockgrove.visitor_reviews (tenant_id,world_id,reopens)
  WHERE reopens IS NOT NULL;
CREATE INDEX visitor_reports_by_world ON clockgrove.visitor_reviews (tenant_id,world_id,review_id)
  WHERE reporter IS NOT NULL;

-- Signing in preserves the guest's body. Check both principals, only in this world.
CREATE OR REPLACE FUNCTION clockgrove.visitor_principals(t text,w text,person text) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT ARRAY[person] || ARRAY(
    SELECT CASE WHEN c.guest_id=person THEN c.account_id ELSE c.guest_id END
    FROM clockgrove_management.guest_claims c
    WHERE (c.tenant_id,c.world_id)=(t,w) AND (c.guest_id=person OR c.account_id=person))
$$;
REVOKE ALL ON FUNCTION clockgrove.visitor_principals(text,text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION clockgrove.visitor_restricted(t text,w text,person text,kind text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT EXISTS (SELECT FROM clockgrove.visitor_moderator_actions a
    WHERE (a.tenant_id,a.world_id,a.action)=(t,w,kind)
      AND a.speaker=ANY(clockgrove.visitor_principals(t,w,person))
      AND NOT EXISTS (SELECT FROM clockgrove.visitor_reviews u
        WHERE (u.tenant_id,u.world_id,u.reopens)=(a.tenant_id,a.world_id,a.review_id)))
$$;
REVOKE ALL ON FUNCTION clockgrove.visitor_restricted(text,text,text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION clockgrove.review_visitor_speech() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  opts clockgrove.visitor_moderation_settings;
  targets text[];
  flagged boolean;
  said text := NEW.payload->>'text';
BEGIN
  SELECT * INTO opts FROM clockgrove.visitor_moderation_settings
    WHERE tenant_id=NEW.tenant_id AND world_id=NEW.world_id;
  IF NOT FOUND THEN RETURN NEW; END IF;
  -- Words written on a thing are in no event (issue 1932): whoever is there may read them.
  IF NEW.event_type='visitor.written' THEN
    SELECT words INTO said FROM clockgrove.media_writings
      WHERE (tenant_id,world_id,writing_id)=(NEW.tenant_id,NEW.world_id,NEW.payload->>'writingId');
  END IF;
  IF opts.terms IS NULL THEN
    targets := NULL;
  ELSIF NEW.payload->>'kind'='whisper' THEN
    -- A whisper to a character has no recipient principal.
    targets := CASE WHEN NEW.payload ? 'recipientPrincipalId'
      THEN ARRAY[NEW.payload->>'recipientPrincipalId'] ELSE '{}' END;
  ELSE
    -- The visitors in the speaker's room, as the place's state holds them.
    WITH cut AS (
      SELECT * FROM clockgrove.public_graph_fork_cut(NEW.tenant_id,NEW.world_id,NEW.timeline_id)
        WHERE partition_id=NEW.partition_id
    ), here AS (
      SELECT visitor->>0 AS principal_id,visitor->>1 AS membership_id,visitor->>2 AS persona_id
      FROM (SELECT body.row_key::jsonb AS visitor FROM clockgrove.partition_state_rows body
        WHERE body.tenant_id=NEW.tenant_id AND body.timeline_id=NEW.timeline_id
          AND body.partition_id=NEW.partition_id AND body.collection='visitor'
          -- By equality: containment would find a room 'string' in every canonical string.
          AND jsonb_build_array('spaceId',jsonb_build_array('string',NEW.payload->>'spaceId'))
            IN (SELECT jsonb_array_elements(body.value->1))) AS standing
      WHERE visitor->>0<>NEW.principal_id
    ), listeners AS MATERIALIZED (
      SELECT m.principal_id,m.persona_id
      FROM here l JOIN clockgrove.world_memberships m USING (principal_id,membership_id,persona_id)
      LEFT JOIN cut ON true
      LEFT JOIN clockgrove.fork_manifests f ON f.tenant_id=NEW.tenant_id AND f.world_id=NEW.world_id
        AND f.branch_timeline_id=NEW.timeline_id
      CROSS JOIN LATERAL (SELECT f.physical_members->m.space_id->m.principal_id AS facts,
        clockgrove.branch_membership_revoked(NEW.tenant_id,NEW.world_id,NEW.timeline_id,
          m.space_id,m.principal_id) AS revoked) pinned
      WHERE m.tenant_id=NEW.tenant_id AND m.world_id=NEW.world_id
        AND clockgrove.membership_reaches(m.tenant_id,m.world_id,m.space_id,NEW.space_id)
        AND m.timeline_id=coalesce(cut.parent_timeline_id,NEW.timeline_id)
        AND clockgrove.membership_in_force(m) AND m.principal_id NOT LIKE 'system:%'
        AND NOT ('actor'=ANY(m.roles)) AND m.privacy_ceiling->'allowedCategories' ? 'public_scene'
        AND m.grants && ARRAY['runtime:world-observe','runtime:world-command']
        AND (cut.parent_timeline_id IS NULL OR (
          facts->>'membership'=m.membership_id AND facts->>'persona'=m.persona_id
          AND facts->'categories' ? 'public_scene' AND NOT pinned.revoked
          AND (('runtime:world-observe'=ANY(m.grants) AND facts->'grants' ? 'runtime:world-observe')
            OR ('runtime:world-command'=ANY(m.grants) AND facts->'grants' ? 'runtime:world-command'))))
      FOR SHARE OF m
    ), named AS (
      SELECT principal_id FROM listeners
      WHERE EXISTS (
        SELECT FROM unnest(ARRAY[principal_id,persona_id]) AS name
        -- Opaque IDs can contain regular expression punctuation.
        WHERE length(name) BETWEEN 1 AND length(said)
          AND said ~ ('(?i)(^|[^[:alnum:]_])' ||
            regexp_replace(name,'([\\.^$|?*+(){}\[\]])','\\\1','g') || '($|[^[:alnum:]_])'))
    )
    SELECT ARRAY(SELECT principal_id FROM named
      UNION SELECT principal_id FROM listeners WHERE NOT EXISTS (SELECT FROM named)
      ORDER BY principal_id) INTO targets;
  END IF;

  -- Take the counter lock after recipient membership locks, in the same
  -- order as removal. A mute remains effective after recording is disabled.
  IF opts.terms IS NOT NULL THEN
    UPDATE clockgrove.visitor_moderation_settings SET last_id=last_id+1
      WHERE tenant_id=NEW.tenant_id AND world_id=NEW.world_id RETURNING last_id INTO opts.last_id;
  END IF;
  IF clockgrove.visitor_restricted(NEW.tenant_id,NEW.world_id,NEW.principal_id,'mute')
  THEN RAISE EXCEPTION 'visitor speech refused' USING ERRCODE='CG151'; END IF;
  IF opts.terms IS NULL THEN RETURN NEW; END IF;
  SELECT EXISTS (SELECT FROM unnest(opts.terms) term
    -- PostgreSQL's q option quotes the entire remaining pattern, i folds case.
    WHERE said ~ ('(?iq)' || term)) INTO flagged;
  INSERT INTO clockgrove.visitor_reviews
    VALUES(NEW.tenant_id, NEW.world_id, opts.last_id, NEW.event_id, NEW.principal_id, targets, flagged);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION clockgrove.review_visitor_speech() FROM PUBLIC;
-- A reversal appends a fresh queue entry linked to the closed one. Replaying
-- the old decision can never decide the reopened case.
CREATE OR REPLACE FUNCTION clockgrove.visitor_reviewer(t text,w text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT current_setting('app.caller_kind',true)='person'
    AND current_setting('app.authentication_method',true)='issuer-token'
    AND clockgrove.runtime_can_access(t,'public_scene')
    AND clockgrove.runtime_moderation_content_reviewer(t,w)
    AND EXISTS (
      SELECT FROM clockgrove.world_memberships m
      WHERE m.tenant_id=t AND m.world_id=w AND m.principal_id=clockgrove.runtime_principal_id()
        AND clockgrove.membership_in_force(m) AND m.principal_id NOT LIKE 'system:%'
        AND NOT ('actor'=ANY(m.roles)) AND ('owner'=ANY(m.roles) OR 'runtime:moderation-review'=ANY(m.grants))
        AND m.privacy_ceiling->'allowedCategories' ?& ARRAY['public_scene','conversation','operator_evidence'])
$$;
REVOKE ALL ON FUNCTION clockgrove.visitor_reviewer(text,text) FROM PUBLIC;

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
  IF current_setting('app.caller_kind',true) IS DISTINCT FROM 'person'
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
    RETURN previous.review_id::text;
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

CREATE OR REPLACE FUNCTION clockgrove.visitor_reports(t text,w text,after_id bigint,open_only boolean)
RETURNS SETOF jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT jsonb_build_object('id',r.review_id::text,'speaker',r.speaker,'eventId',r.event_id,
    'reporter',r.reporter,'note',r.note,'reportedAt',r.reported_at,'evidence',r.evidence,
    'targets',r.targets,'flagged',false,'text',coalesce(CASE WHEN r.evidence ? 'readLater' THEN
      (SELECT m.words FROM clockgrove.journal_events e JOIN clockgrove.media_writings m
        ON (m.tenant_id,m.world_id,m.writing_id)=(t,w,e.payload->>'writingId')
        WHERE (e.tenant_id,e.world_id,e.event_id)=(t,w,r.event_id)) END,
      r.evidence#>>'{moment,text}',''),
    'context',ARRAY(SELECT m->>'text' FROM jsonb_array_elements(r.evidence->'before') m),
    'action',a.action,'moderator',a.moderator,'reopens',r.reopens::text,
    'reopenedBy',r.reopened_by,'reopenedAt',r.reopened_at,'reason',a.reason,'decidedAt',a.recorded_at)
  FROM clockgrove.visitor_reviews r LEFT JOIN clockgrove.visitor_moderator_actions a USING (tenant_id,world_id,review_id)
  WHERE r.tenant_id=t AND r.world_id=w AND r.review_id>after_id AND r.reporter IS NOT NULL
    AND (NOT open_only OR a.action IS NULL)
    AND clockgrove.visitor_reviewer(t,w) AND r.speaker<>ALL(clockgrove.visitor_principals(t,w,clockgrove.runtime_principal_id()))
  ORDER BY r.review_id LIMIT 50
$$;
REVOKE ALL ON FUNCTION clockgrove.visitor_reports(text,text,bigint,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.visitor_reports(text,text,bigint,boolean) TO clockgrove_runtime;

CREATE OR REPLACE FUNCTION clockgrove.latest_visitor_report(t text,w text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT coalesce(max(review_id),0)::text FROM clockgrove.visitor_reviews
  WHERE tenant_id=t AND world_id=w AND reporter IS NOT NULL AND reopens IS NULL
    AND clockgrove.visitor_reviewer(t,w) AND speaker<>ALL(clockgrove.visitor_principals(t,w,clockgrove.runtime_principal_id()))
$$;
REVOKE ALL ON FUNCTION clockgrove.latest_visitor_report(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.latest_visitor_report(text,text) TO clockgrove_runtime;

CREATE OR REPLACE FUNCTION clockgrove.visitor_moderation_queue(t text,w text,after_id bigint)
RETURNS SETOF jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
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

CREATE OR REPLACE FUNCTION clockgrove.visitor_moderation_notices(t text,w text,after_id bigint)
RETURNS SETOF jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT jsonb_build_object('id',n.id::text,'eventId',n.event_id,'kind',n.kind)
    || jsonb_strip_nulls(jsonb_build_object('reason',n.reason,'requestId',n.request_id))
  FROM (
    SELECT review_id AS id,event_id,'flagged' AS kind,NULL::text AS reason,NULL::text AS request_id FROM clockgrove.visitor_reviews
      WHERE tenant_id=t AND world_id=w AND flagged AND reopens IS NULL AND review_id>after_id
        AND targets @> ARRAY[clockgrove.runtime_principal_id()]
    UNION ALL
    SELECT a.action_id,CASE WHEN r.reporter IS NULL THEN r.event_id END,a.action,a.reason,NULL
    FROM clockgrove.visitor_moderator_actions a JOIN clockgrove.visitor_reviews r USING (tenant_id,world_id,review_id)
      WHERE a.tenant_id=t AND a.world_id=w AND a.action_id>after_id
        AND a.speaker=clockgrove.runtime_principal_id() AND a.action<>'dismiss'
    UNION ALL
    SELECT a.action_id,NULL,'handled',NULL,r.request_id
    FROM clockgrove.visitor_moderator_actions a JOIN clockgrove.visitor_reviews r USING (tenant_id,world_id,review_id)
      WHERE a.tenant_id=t AND a.world_id=w AND a.action_id>after_id
        AND r.reporter=clockgrove.runtime_principal_id()
    UNION ALL
    SELECT u.review_id,NULL,'lifted',NULL,NULL
    FROM clockgrove.visitor_reviews u JOIN clockgrove.visitor_moderator_actions a
      ON (a.tenant_id,a.world_id,a.review_id)=(u.tenant_id,u.world_id,u.reopens)
      WHERE u.tenant_id=t AND u.world_id=w AND u.review_id>after_id AND a.action<>'dismiss'
        AND u.speaker=clockgrove.runtime_principal_id()
  ) n WHERE clockgrove.runtime_can_access(t,'public_scene')
    AND EXISTS (
      SELECT FROM clockgrove.world_memberships m
      WHERE m.tenant_id=t AND m.world_id=w AND m.principal_id=clockgrove.runtime_principal_id()
        AND clockgrove.membership_in_force(m) AND m.privacy_ceiling->'allowedCategories' ? 'public_scene')
  ORDER BY n.id LIMIT 50
$$;
REVOKE ALL ON FUNCTION clockgrove.visitor_moderation_notices(text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.visitor_moderation_notices(text,text,bigint) TO clockgrove_runtime;

DROP FUNCTION clockgrove.act_on_visitor_flag(text,text,bigint,text);
CREATE OR REPLACE FUNCTION clockgrove.act_on_visitor_flag(t text,w text,id bigint,action text,reason text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  subject text;
  people text[];
  next_id bigint;
BEGIN
  IF clockgrove.visitor_reviewer(t,w) IS NOT TRUE OR length(reason)>500
     OR action IS NULL OR action NOT IN ('dismiss','warn','mute','remove') THEN
    RAISE EXCEPTION 'visitor action refused' USING ERRCODE='42501';
  END IF;
  SELECT speaker INTO subject FROM clockgrove.visitor_reviews
    WHERE tenant_id=t AND world_id=w AND review_id=id AND (flagged OR reporter IS NOT NULL);
  people := clockgrove.visitor_principals(t,w,subject);
  IF subject IS NULL OR subject=ANY(clockgrove.visitor_principals(t,w,clockgrove.runtime_principal_id()))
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
    VALUES(t,w,id,next_id,clockgrove.runtime_principal_id(),subject,action,reason)
    ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RAISE EXCEPTION 'visitor action refused' USING ERRCODE='42501'; END IF;
  IF action='remove' THEN PERFORM clockgrove.suspend_visitor(t,w,subject); END IF;
END $$;
REVOKE ALL ON FUNCTION clockgrove.act_on_visitor_flag(text,text,bigint,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.act_on_visitor_flag(text,text,bigint,text,text) TO clockgrove_runtime;

CREATE OR REPLACE FUNCTION clockgrove.undo_visitor_action(t text,w text,id bigint)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  decision clockgrove.visitor_moderator_actions;
  next_id bigint;
BEGIN
  IF clockgrove.visitor_reviewer(t,w) IS NOT TRUE OR clockgrove.runtime_moderation_operator(t,w) IS NOT TRUE
  THEN RAISE EXCEPTION 'visitor undo refused' USING ERRCODE='42501'; END IF;
  SELECT * INTO decision FROM clockgrove.visitor_moderator_actions
    WHERE tenant_id=t AND world_id=w AND review_id=id;
  IF NOT FOUND THEN RAISE EXCEPTION 'visitor undo refused' USING ERRCODE='42501'; END IF;
  IF decision.action='remove' THEN PERFORM clockgrove.lock_visitor_admission(t,w,decision.speaker); END IF;
  UPDATE clockgrove.visitor_moderation_settings SET last_id=last_id+1
    WHERE tenant_id=t AND world_id=w RETURNING last_id INTO next_id;
  INSERT INTO clockgrove.visitor_reviews
    (tenant_id,world_id,review_id,event_id,speaker,targets,flagged,reporter,note,evidence,request_id,reported_at,reopens,reopened_by,reopened_at)
    SELECT t,w,next_id,event_id,speaker,targets,flagged,reporter,note,evidence,request_id,reported_at,id,
      clockgrove.runtime_principal_id(),statement_timestamp()
    FROM clockgrove.visitor_reviews WHERE (tenant_id,world_id,review_id)=(t,w,id)
    ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RAISE EXCEPTION 'visitor undo refused' USING ERRCODE='42501'; END IF;
  IF decision.action='remove' THEN PERFORM clockgrove.restore_visitor(t,w,decision.speaker); END IF;
END $$;
REVOKE ALL ON FUNCTION clockgrove.undo_visitor_action(text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.undo_visitor_action(text,text,bigint) TO clockgrove_runtime;

-- Serialize a removal with new memberships, even in a space with no row to lock.
CREATE OR REPLACE FUNCTION clockgrove.lock_visitor_admission(t text,w text,person text) RETURNS void
LANGUAGE sql SET search_path TO pg_catalog AS $$
  SELECT pg_advisory_xact_lock(hashtextextended(jsonb_build_array(t,w,p)::text,3395))
    FROM unnest(clockgrove.visitor_principals(t,w,person)) p ORDER BY p COLLATE "C"
$$;
REVOKE ALL ON FUNCTION clockgrove.lock_visitor_admission(text,text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION clockgrove.guard_visitor_admission() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  PERFORM clockgrove.lock_visitor_admission(NEW.tenant_id,NEW.world_id,NEW.principal_id);
  IF clockgrove.visitor_restricted(NEW.tenant_id,NEW.world_id,NEW.principal_id,'remove') THEN
    RAISE EXCEPTION 'player removed' USING ERRCODE='42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION clockgrove.guard_visitor_admission() FROM PUBLIC;
CREATE TRIGGER guard_visitor_admission BEFORE INSERT OR UPDATE OF tenant_id,world_id,principal_id,revoked_at
  ON clockgrove.world_memberships FOR EACH ROW WHEN (NEW.revoked_at IS NULL)
  EXECUTE FUNCTION clockgrove.guard_visitor_admission();

CREATE OR REPLACE FUNCTION clockgrove.suspend_visitor(t text,w text,person text) RETURNS void
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
DECLARE
  people text[] := clockgrove.visitor_principals(t,w,person);
BEGIN
  UPDATE clockgrove.world_memberships m
    SET revoked_at=statement_timestamp(), banned_at=statement_timestamp()
    WHERE (m.tenant_id,m.world_id)=(t,w) AND m.principal_id=ANY(people)
      AND clockgrove.membership_in_force(m);
END $$;
REVOKE ALL ON FUNCTION clockgrove.suspend_visitor(text,text,text) FROM PUBLIC;

-- Overlapping removals share the first suspension. Restore only its own timestamps,
-- never an independent ban or a revocation that happened in the meantime.
CREATE OR REPLACE FUNCTION clockgrove.restore_visitor(t text,w text,person text) RETURNS void
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
DECLARE
  people text[] := clockgrove.visitor_principals(t,w,person);
BEGIN
  IF clockgrove.visitor_restricted(t,w,person,'remove') THEN RETURN; END IF;
  UPDATE clockgrove.world_memberships m SET revoked_at=NULL, banned_at=NULL
    WHERE (m.tenant_id,m.world_id)=(t,w) AND m.principal_id=ANY(people)
      AND clockgrove.membership_in_force(m,true) AND m.revoked_at=m.banned_at
      AND EXISTS (SELECT FROM clockgrove.visitor_moderator_actions a
        WHERE (a.tenant_id,a.world_id,a.action,a.recorded_at)=(t,w,'remove',m.banned_at)
          AND a.speaker=ANY(people));
END $$;
REVOKE ALL ON FUNCTION clockgrove.restore_visitor(text,text,text) FROM PUBLIC;
CREATE OR REPLACE FUNCTION clockgrove.media_room(t text, w text, k text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH held AS (
    SELECT principal_id FROM clockgrove.media_items
      WHERE tenant_id = t AND world_id = w AND kind = k AND state IN ('kept', 'words')
    UNION ALL
    SELECT principal_id FROM clockgrove.media_uploads
      WHERE tenant_id = t AND world_id = w AND kind = k AND state = 'checking'
        AND expires_at > statement_timestamp()
  )
  SELECT jsonb_build_object(
    'muted', clockgrove.visitor_restricted(t,w,clockgrove.runtime_principal_id(),'mute'),
    'mine', (SELECT count(*) FROM held WHERE principal_id = clockgrove.runtime_principal_id()),
    'world', (SELECT count(*) FROM held))
  WHERE clockgrove.has_runtime_context(t)
$$;
CREATE OR REPLACE FUNCTION clockgrove.claim_guest(t text,w text,tl text,s text,guest text,stay text,digest text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  person text := clockgrove.runtime_principal_id();
  previous clockgrove_management.guest_claims;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE OR digest IS NULL OR digest=''
      OR person LIKE 'system:%' OR person LIKE 'guest:%' THEN RETURN 'refused'; END IF;
  IF EXISTS (SELECT FROM clockgrove_birth.kept_worlds k WHERE (k.tenant_id,k.world_id)=(t,w))
    THEN RETURN 'private'; END IF;
  PERFORM FROM clockgrove.worlds h JOIN clockgrove.timelines l USING (tenant_id,world_id)
    WHERE (h.tenant_id,h.world_id,l.timeline_id)=(t,w,tl) AND h.lifecycle_status='ready'
      AND l.kind='live' AND l.state='active' FOR SHARE;
  IF NOT FOUND THEN RETURN 'refused'; END IF;

  -- Share admission's lock so no concurrent guest renewal can reclaim the slot.
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'admit_world_guest' || E'\n' || t || E'\n' || w || E'\n' || tl, 0));
  SELECT * INTO previous FROM clockgrove_management.guest_claims c
    WHERE (c.tenant_id,c.world_id,c.account_id)=(t,w,person);
  IF FOUND THEN
    IF previous.pass_digest<>digest THEN RETURN 'already-joined'; END IF;
    guest := previous.guest_id;
  ELSIF EXISTS (SELECT FROM clockgrove_management.guest_claims c
      WHERE (c.tenant_id,c.world_id,c.guest_id)=(t,w,guest)) THEN RETURN 'signed-in';
  END IF;
  -- Fence joins and removals across all spaces, then read the journal after
  -- waiting for any player act which had already locked a membership.
  PERFORM clockgrove.lock_visitor_admission(t,w,p)
    FROM unnest(ARRAY[person,guest]) p ORDER BY p COLLATE "C";
  PERFORM FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.timeline_id)=(t,w,tl)
      AND m.principal_id IN (person,guest) AND clockgrove.membership_in_force(m)
    ORDER BY m.principal_id,m.space_id FOR UPDATE;
  IF EXISTS (SELECT FROM clockgrove.journal_events e
    WHERE (e.tenant_id,e.world_id,e.principal_id)=(t,w,person)
      AND e.event_type='VisitorTransition' AND e.payload->>'kind'='joined')
    THEN RETURN 'already-joined'; END IF;
  IF EXISTS (SELECT FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.principal_id)=(t,w,person)
      AND clockgrove.membership_in_force(m) AND 'owner'=ANY(m.roles))
    OR NOT EXISTS (SELECT FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.principal_id)=(t,w,tl,s,person)
      AND clockgrove.membership_in_force(m) AND 'runtime:world-command'=ANY(m.grants)
      AND NOT (m.roles && ARRAY['world-guest','actor']) AND m.privacy_ceiling->'allowedCategories' ? 'public_scene')
    OR NOT EXISTS (SELECT FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.principal_id)=(t,w,tl,s,guest)
      AND clockgrove.membership_in_force(m) AND 'runtime:world-command'=ANY(m.grants)
      AND 'world-guest'=ANY(m.roles))
    THEN RETURN 'refused'; END IF;
  IF previous.guest_id IS NOT NULL THEN RETURN 'claimed'; END IF;
  IF NOT EXISTS (SELECT FROM clockgrove.world_players(t,w,tl,guest) p WHERE p.latest::text=stay)
    THEN RETURN 'refused'; END IF;
  INSERT INTO clockgrove_management.guest_claims(tenant_id,world_id,guest_id,account_id,pass_digest)
    VALUES(t,w,guest,person,digest);
  DELETE FROM clockgrove_management.guest_places p
    WHERE (p.tenant_id,p.world_id,p.principal_id)=(t,w,guest);
  RETURN 'claimed';
END $$;
CREATE OR REPLACE FUNCTION clockgrove.leave_game_writing(t text,w text,tl text,s text,instance text,said text,op text DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  person text := clockgrove.runtime_principal_id();
  source text;
  build text;
  ending_event text;
  fact jsonb;
  membership text;
  persona text;
  opts clockgrove.visitor_moderation_settings;
BEGIN
  IF clockgrove.runtime_can_access(t,'public_scene') IS NOT TRUE OR btrim(said)='' OR said IS NULL
    OR EXISTS (SELECT FROM clockgrove.world_mode(t,w,tl,s) WHERE mode IN ('read_only','paused'))
    THEN RETURN false; END IF;
  SELECT k.town_world_id,b.content_hash,e.event_id,e.payload->'fact',m.membership_id,m.persona_id
    INTO source,build,ending_event,fact,membership,persona
    FROM clockgrove.events e
    JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
    JOIN clockgrove_birth.world_birth_states b USING (tenant_id,world_id,timeline_id)
    JOIN clockgrove_birth.kept_worlds k USING (tenant_id,world_id)
    JOIN clockgrove.world_memberships m USING (tenant_id,world_id,timeline_id)
    WHERE (e.tenant_id,e.world_id,e.timeline_id)=(t,w,tl) AND l.kind='live' AND l.state='active'
      AND k.town_world_id IS NOT NULL AND NOT k.expiring
      AND m.principal_id=person AND m.space_id=s AND clockgrove.membership_in_force(m)
      AND 'runtime:world-command'=ANY(m.grants)
      AND NOT (m.roles && ARRAY['actor','world-watcher','world-overseer'])
      AND e.event_type='visitor.commons' AND e.payload #>> '{fact,action}'='game-ended'
      AND e.payload #>> '{fact,gameId}'=instance AND e.payload #>> '{fact,carryover,kind}'='writing'
    FOR SHARE OF m,k;
  IF NOT FOUND OR char_length(said) > (fact #>> '{carryover,maxLength}')::integer
    OR (fact->'players' @> jsonb_build_array(jsonb_build_object(
      'principalId',person,'worldMembershipId',membership,'personaId',persona))) IS NOT TRUE
    THEN RETURN false; END IF;

  -- As in review_visitor_speech, serialize the review cursor and honour a mute even when
  -- recording is off. Nobody in the source room is a recipient.
  SELECT * INTO opts FROM clockgrove.visitor_moderation_settings
    WHERE tenant_id=t AND world_id=w FOR UPDATE;
  IF clockgrove.visitor_restricted(t,w,person,'mute')
    THEN RETURN false; END IF;

  -- Assign publication order under the collection lock so concurrent games cannot exceed keep.
  PERFORM pg_advisory_xact_lock(hashtextextended(
    jsonb_build_array(t,source,build,fact->>'game',fact->>'ending')::text,2209));
  INSERT INTO clockgrove.game_writings
    (tenant_id,world_id,event_id,principal_id,town,pack_hash,game,ending,destination,words,operation_id)
    VALUES (t,w,ending_event,person,source,build,fact->>'game',fact->>'ending',fact #>> '{carryover,space}',said,op)
    ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN
    -- A lost answer may be recovered only by the original publication. Never review it twice.
    RETURN op IS NOT NULL AND EXISTS (SELECT FROM clockgrove.game_writings g
      WHERE (g.tenant_id,g.world_id,g.event_id,g.principal_id,g.operation_id,g.words)
        = (t,w,ending_event,person,op,said));
  END IF;
  -- A writing of an ending since taken back stays until the world is ended again: then it gives its place to this one.
  UPDATE clockgrove.game_writings g SET recent=false WHERE (g.tenant_id,g.world_id)=(t,w) AND g.recent
    AND NOT EXISTS (SELECT FROM clockgrove.events e WHERE (e.tenant_id,e.event_id)=(t,g.event_id));
  UPDATE clockgrove.game_writings SET recent=false WHERE tenant_id=t AND event_id IN (
    SELECT event_id FROM clockgrove.game_writings
      WHERE recent AND (tenant_id,town,pack_hash,game,ending)=(t,source,build,fact->>'game',fact->>'ending')
      ORDER BY ordinal DESC OFFSET (fact #>> '{carryover,keep}')::integer
  );
  IF opts.terms IS NOT NULL THEN
    UPDATE clockgrove.visitor_moderation_settings SET last_id=last_id+1
      WHERE tenant_id=t AND world_id=w RETURNING last_id INTO opts.last_id;
    INSERT INTO clockgrove.visitor_reviews VALUES (t,w,opts.last_id,ending_event,person,'{}',
      EXISTS (SELECT FROM unnest(opts.terms) term WHERE said ~ ('(?iq)' || term)));
  END IF;
  RETURN true;
END $$;
CREATE OR REPLACE FUNCTION clockgrove.game_writing_offers(t text,w text,tl text,s text)
RETURNS SETOF text LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT e.payload #>> '{fact,gameId}'
  FROM clockgrove.events e
  JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
  JOIN clockgrove_birth.kept_worlds k USING (tenant_id,world_id)
  CROSS JOIN (
    SELECT m.principal_id,m.membership_id,m.persona_id
    FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id)=(t,w,tl,s)
      AND m.principal_id=clockgrove.runtime_principal_id() AND clockgrove.membership_in_force(m)
      AND 'runtime:world-command'=ANY(m.grants)
      AND NOT (m.roles && ARRAY['actor','world-watcher','world-overseer'])
  ) player
  WHERE (e.tenant_id,e.world_id,e.timeline_id)=(t,w,tl) AND l.kind='live' AND l.state='active'
    AND k.town_world_id IS NOT NULL AND NOT k.expiring
    AND clockgrove.runtime_can_access(t,'public_scene')
    AND e.event_type='visitor.commons' AND e.payload #>> '{fact,action}'='game-ended'
    AND e.payload #>> '{fact,carryover,kind}'='writing'
    AND e.payload #> '{fact,players}' @> jsonb_build_array(jsonb_build_object(
      'principalId',player.principal_id,'worldMembershipId',player.membership_id,'personaId',player.persona_id))
    AND NOT EXISTS (SELECT FROM clockgrove.game_writings g WHERE g.tenant_id=t AND g.event_id=e.event_id)
    AND NOT EXISTS (SELECT FROM clockgrove.world_mode(t,w,tl,s) WHERE mode IN ('read_only','paused'))
    AND NOT clockgrove.visitor_restricted(t,w,player.principal_id,'mute')
  ORDER BY e.partition_sequence
$$;
