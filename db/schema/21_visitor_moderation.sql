-- Serialize review and action IDs within a world so a polling cursor never
-- overtakes a concurrent transaction that has yet to commit.
CREATE TABLE clockgrove.visitor_moderation_settings (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  terms text[],
  last_id bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, world_id),
  FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove.worlds
);

CREATE TABLE clockgrove.visitor_reviews (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  review_id bigint NOT NULL,
  event_id text,
  speaker text NOT NULL,
  targets text[] NOT NULL,
  flagged boolean NOT NULL,
  reporter text,
  note text,
  evidence jsonb,
  request_id text,
  reported_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  reopens bigint,
  reopened_by text,
  reopened_at timestamptz,
  PRIMARY KEY (tenant_id, world_id, review_id),
  FOREIGN KEY (tenant_id, event_id) REFERENCES clockgrove.journal_events
);

CREATE TABLE clockgrove.visitor_moderator_actions (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  review_id bigint NOT NULL,
  action_id bigint NOT NULL,
  moderator text NOT NULL,
  speaker text NOT NULL,
  action text NOT NULL CHECK (action IN ('warn', 'mute', 'remove', 'dismiss')),
  recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  reason text,
  PRIMARY KEY (tenant_id, world_id, review_id),
  FOREIGN KEY (tenant_id, world_id, review_id) REFERENCES clockgrove.visitor_reviews
);
CREATE UNIQUE INDEX visitor_screened_event ON clockgrove.visitor_reviews (tenant_id,event_id)
  WHERE reporter IS NULL AND reopens IS NULL;
CREATE UNIQUE INDEX visitor_report_request ON clockgrove.visitor_reviews (tenant_id,world_id,reporter,request_id)
  WHERE request_id IS NOT NULL AND reopens IS NULL;
CREATE UNIQUE INDEX visitor_reopened ON clockgrove.visitor_reviews (tenant_id,world_id,reopens)
  WHERE reopens IS NOT NULL;
CREATE INDEX visitor_reports_by_world ON clockgrove.visitor_reviews (tenant_id,world_id,review_id)
  WHERE reporter IS NOT NULL;

CREATE INDEX visitor_actions_by_speaker ON clockgrove.visitor_moderator_actions
  (tenant_id, world_id, speaker, action_id);
CREATE INDEX visitor_mutes ON clockgrove.visitor_moderator_actions
  (tenant_id, world_id, speaker) WHERE action='mute';
CREATE INDEX visitor_flag_targets ON clockgrove.visitor_reviews USING gin (targets) WHERE flagged;
CREATE INDEX visitor_room_context ON clockgrove.journal_events
  (tenant_id, timeline_id, partition_id, (payload->>'spaceId'), partition_sequence)
  WHERE event_type='VisitorSpeech' AND payload->>'kind' IN ('say','emote');

ALTER TABLE clockgrove.visitor_moderation_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.visitor_moderation_settings FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.visitor_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.visitor_reviews FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.visitor_moderator_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.visitor_moderator_actions FORCE ROW LEVEL SECURITY;
CREATE TRIGGER visitor_reviews_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON clockgrove.visitor_reviews
  FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER visitor_actions_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON clockgrove.visitor_moderator_actions
  FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE FUNCTION clockgrove.configure_visitor_moderation(t text,w text,terms text[])
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.runtime_moderation_operator(t,w) IS NOT TRUE THEN
    RAISE EXCEPTION 'visitor moderation refused' USING ERRCODE='42501';
  END IF;
  -- Bound matching to 32 literals per line, each at most one speech line (#1514).
  IF cardinality(terms)>32 OR array_ndims(terms)>1 OR EXISTS (
    SELECT FROM unnest(terms) term WHERE term IS NULL OR btrim(term)='' OR length(term)>512
  ) THEN
    RAISE EXCEPTION 'invalid visitor moderation terms' USING ERRCODE='22023';
  END IF;
  INSERT INTO clockgrove.visitor_moderation_settings(tenant_id, world_id, terms)
    -- The town's terms hold in the private worlds started from it.
    SELECT t,w,terms UNION ALL
    SELECT t,k.world_id,terms FROM clockgrove_birth.kept_worlds k WHERE k.tenant_id=t AND k.town_world_id=w
    ON CONFLICT (tenant_id,world_id) DO UPDATE SET terms=excluded.terms;
END $$;
REVOKE ALL ON FUNCTION clockgrove.configure_visitor_moderation(text,text,text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.configure_visitor_moderation(text,text,text[]) TO clockgrove_runtime;

-- Signing in preserves the guest's body. Check both principals, only in this world.
CREATE FUNCTION clockgrove.visitor_principals(t text,w text,person text) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT ARRAY[person] || ARRAY(
    SELECT CASE WHEN c.guest_id=person THEN c.account_id ELSE c.guest_id END
    FROM clockgrove_management.guest_claims c
    WHERE (c.tenant_id,c.world_id)=(t,w) AND (c.guest_id=person OR c.account_id=person))
$$;
REVOKE ALL ON FUNCTION clockgrove.visitor_principals(text,text,text) FROM PUBLIC;

CREATE FUNCTION clockgrove.visitor_restricted(t text,w text,person text,kind text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT EXISTS (SELECT FROM clockgrove.visitor_moderator_actions a
    WHERE (a.tenant_id,a.world_id,a.action)=(t,w,kind)
      AND a.speaker=ANY(clockgrove.visitor_principals(t,w,person))
      AND NOT EXISTS (SELECT FROM clockgrove.visitor_reviews u
        WHERE (u.tenant_id,u.world_id,u.reopens)=(a.tenant_id,a.world_id,a.review_id)))
$$;
REVOKE ALL ON FUNCTION clockgrove.visitor_restricted(text,text,text,text) FROM PUBLIC;

CREATE FUNCTION clockgrove.review_visitor_speech() RETURNS trigger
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
CREATE TRIGGER visitor_speech_review AFTER INSERT ON clockgrove.journal_events FOR EACH ROW
  -- A resident's answer is no guest's words to hold or review (issue 2192).
  WHEN (NEW.event_type='VisitorSpeech' AND NOT NEW.payload ? 'speakerActorId' OR NEW.event_type='visitor.written')
  EXECUTE FUNCTION clockgrove.review_visitor_speech();

-- A reversal appends a fresh queue entry linked to the closed one. Replaying
-- the old decision can never decide the reopened case.
CREATE FUNCTION clockgrove.visitor_reviewer(t text,w text) RETURNS boolean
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
CREATE FUNCTION clockgrove.report_visitor(t text,w text,persona text,chosen text,words text,observed jsonb,request_key text)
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
CREATE FUNCTION clockgrove.report_operator(who text) RETURNS text
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  IF who IS NULL OR btrim(who)='' OR who ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'operator name required';
  END IF;
  RETURN 'operator:' || current_setting('session_authorization') || ':' || btrim(who);
END $$;
REVOKE ALL ON FUNCTION clockgrove.report_operator(text) FROM PUBLIC;

CREATE FUNCTION clockgrove.read_visitor_report(r clockgrove.visitor_reviews,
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

CREATE FUNCTION clockgrove.operator_reports(who text,skip bigint DEFAULT 0,history boolean DEFAULT false)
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

CREATE FUNCTION clockgrove.visitor_reports(t text,w text,after_id bigint,open_only boolean)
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

CREATE FUNCTION clockgrove.latest_visitor_report(t text,w text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT coalesce(max(review_id),0)::text FROM clockgrove.visitor_reviews
  WHERE tenant_id=t AND world_id=w AND reporter IS NOT NULL AND reopens IS NULL
    AND clockgrove.visitor_reviewer(t,w) AND speaker<>ALL(clockgrove.visitor_principals(t,w,clockgrove.runtime_principal_id()))
$$;
REVOKE ALL ON FUNCTION clockgrove.latest_visitor_report(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.latest_visitor_report(text,text) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.visitor_moderation_queue(t text,w text,after_id bigint)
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

CREATE FUNCTION clockgrove.visitor_moderation_notices(t text,w text,after_id bigint)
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

CREATE FUNCTION clockgrove.record_visitor_decision(actor text,t text,w text,id bigint,action text,reason text DEFAULT NULL)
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

CREATE FUNCTION clockgrove.act_on_visitor_flag(t text,w text,id bigint,action text,reason text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.visitor_reviewer(t,w) IS NOT TRUE THEN
    RAISE EXCEPTION 'visitor action refused' USING ERRCODE='42501';
  END IF;
  PERFORM clockgrove.record_visitor_decision(clockgrove.runtime_principal_id(),t,w,id,action,reason);
END $$;
REVOKE ALL ON FUNCTION clockgrove.act_on_visitor_flag(text,text,bigint,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.act_on_visitor_flag(text,text,bigint,text,text) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.operator_decide(who text,t text,w text,id bigint,action text,reason text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM clockgrove.visitor_reviews
    WHERE (tenant_id,world_id,review_id)=(t,w,id) AND reporter IS NOT NULL)
  THEN RAISE EXCEPTION 'unknown player report'; END IF;
  PERFORM clockgrove.record_visitor_decision(clockgrove.report_operator(who),t,w,id,action,reason);
END $$;
REVOKE ALL ON FUNCTION clockgrove.operator_decide(text,text,text,bigint,text,text) FROM PUBLIC;

CREATE FUNCTION clockgrove.reverse_visitor_decision(actor text,t text,w text,id bigint)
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

CREATE FUNCTION clockgrove.undo_visitor_action(t text,w text,id bigint)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.visitor_reviewer(t,w) IS NOT TRUE OR clockgrove.runtime_moderation_operator(t,w) IS NOT TRUE THEN
    RAISE EXCEPTION 'visitor undo refused' USING ERRCODE='42501';
  END IF;
  PERFORM clockgrove.reverse_visitor_decision(clockgrove.runtime_principal_id(),t,w,id);
END $$;
REVOKE ALL ON FUNCTION clockgrove.undo_visitor_action(text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.undo_visitor_action(text,text,bigint) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.operator_undo(who text,t text,w text,id bigint)
RETURNS void LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM clockgrove.visitor_reviews
    WHERE (tenant_id,world_id,review_id)=(t,w,id) AND reporter IS NOT NULL)
  THEN RAISE EXCEPTION 'unknown player report'; END IF;
  PERFORM clockgrove.reverse_visitor_decision(clockgrove.report_operator(who),t,w,id);
END $$;
REVOKE ALL ON FUNCTION clockgrove.operator_undo(text,text,text,bigint) FROM PUBLIC;

-- A signed dispute names the caller and category only. Replaying the ticket
-- cannot open another review. No journal event or message is needed.
CREATE FUNCTION clockgrove.dispute_refusal(t text,w text,kind text,ticket uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  caller text := clockgrove.runtime_principal_id();
  next_id bigint;
BEGIN
  IF current_setting('app.caller_kind',true) IS DISTINCT FROM 'person'
    OR clockgrove.runtime_can_access(t,'public_scene') IS NOT TRUE
    OR kind IS NULL OR kind NOT IN ('harm_to_others','harassment','hate','sexual_message',
      'self_harm_encouragement','sexual_minors','grooming','swearing','abuse')
    OR ticket IS NULL OR NOT EXISTS (SELECT FROM clockgrove.world_memberships m
      WHERE (m.tenant_id,m.world_id,m.principal_id)=(t,w,caller) AND clockgrove.membership_in_force(m)
        AND NOT ('actor'=ANY(m.roles)) AND m.privacy_ceiling->'allowedCategories' ? 'public_scene')
  THEN RAISE EXCEPTION 'visitor dispute refused' USING ERRCODE='42501'; END IF;

  INSERT INTO clockgrove.visitor_moderation_settings(tenant_id,world_id,last_id) VALUES(t,w,1)
    ON CONFLICT (tenant_id,world_id) DO UPDATE SET last_id=clockgrove.visitor_moderation_settings.last_id+1
    RETURNING last_id INTO next_id;
  INSERT INTO clockgrove.visitor_reviews
    (tenant_id,world_id,review_id,speaker,targets,flagged,reporter,note,evidence,request_id)
    VALUES(t,w,next_id,caller,'{}',false,caller,'Disputed refusal',
      jsonb_build_object('correction',kind),'dispute:' || ticket::text)
    ON CONFLICT DO NOTHING;
END $$;
REVOKE ALL ON FUNCTION clockgrove.dispute_refusal(text,text,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.dispute_refusal(text,text,text,uuid) TO clockgrove_runtime;
