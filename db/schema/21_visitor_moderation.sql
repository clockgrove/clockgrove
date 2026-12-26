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
  event_id text NOT NULL,
  speaker text NOT NULL,
  targets text[] NOT NULL,
  flagged boolean NOT NULL,
  PRIMARY KEY (tenant_id, world_id, review_id),
  UNIQUE (tenant_id, event_id),
  FOREIGN KEY (tenant_id, event_id) REFERENCES clockgrove.journal_events
);

CREATE TABLE clockgrove.visitor_moderator_actions (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  review_id bigint NOT NULL,
  action_id bigint NOT NULL,
  moderator text NOT NULL,
  speaker text NOT NULL,
  action text NOT NULL CHECK (action IN ('warn', 'mute', 'remove')),
  recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (tenant_id, world_id, review_id),
  FOREIGN KEY (tenant_id, world_id, review_id) REFERENCES clockgrove.visitor_reviews
);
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
  IF EXISTS (SELECT FROM clockgrove.visitor_moderator_actions
    WHERE tenant_id=NEW.tenant_id AND world_id=NEW.world_id AND speaker=NEW.principal_id AND action='mute')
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

CREATE FUNCTION clockgrove.visitor_moderation_queue(t text,w text,after_id bigint)
RETURNS SETOF jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT jsonb_build_object(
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
    ) prior ORDER BY prior.partition_sequence))
  FROM clockgrove.visitor_reviews r JOIN clockgrove.journal_events e USING (tenant_id,event_id)
  LEFT JOIN clockgrove.visitor_moderator_actions a ON
    (a.tenant_id,a.world_id,a.review_id)=(r.tenant_id,r.world_id,r.review_id)
  WHERE r.tenant_id=t AND r.world_id=w AND r.review_id>after_id
    AND clockgrove.runtime_can_access(t,'public_scene')
    AND clockgrove.runtime_can_access(t,'conversation')
    AND clockgrove.runtime_can_access(t,'operator_evidence')
    AND EXISTS (
      SELECT FROM clockgrove.world_memberships m
      WHERE m.tenant_id=t AND m.world_id=w AND m.principal_id=clockgrove.runtime_principal_id()
        AND clockgrove.membership_in_force(m) AND m.principal_id NOT LIKE 'system:%'
        AND NOT ('actor'=ANY(m.roles)) AND ('owner'=ANY(m.roles) OR 'runtime:moderation-review'=ANY(m.grants))
        AND m.privacy_ceiling->'allowedCategories' ?& ARRAY['public_scene','conversation','operator_evidence'])
  ORDER BY r.review_id LIMIT 50
$$;
REVOKE ALL ON FUNCTION clockgrove.visitor_moderation_queue(text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.visitor_moderation_queue(text,text,bigint) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.visitor_moderation_notices(t text,w text,after_id bigint)
RETURNS SETOF jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT jsonb_build_object('id',n.id::text,'eventId',n.event_id,'kind',n.kind)
  FROM (
    SELECT review_id AS id,event_id,'flagged' AS kind FROM clockgrove.visitor_reviews
      WHERE tenant_id=t AND world_id=w AND flagged AND review_id>after_id
        AND targets @> ARRAY[clockgrove.runtime_principal_id()]
    UNION ALL
    SELECT a.action_id,r.event_id,a.action
    FROM clockgrove.visitor_moderator_actions a JOIN clockgrove.visitor_reviews r USING (tenant_id,world_id,review_id)
      WHERE a.tenant_id=t AND a.world_id=w AND a.action_id>after_id
        AND a.speaker=clockgrove.runtime_principal_id()
  ) n WHERE clockgrove.runtime_can_access(t,'public_scene')
    AND EXISTS (
      SELECT FROM clockgrove.world_memberships m
      WHERE m.tenant_id=t AND m.world_id=w AND m.principal_id=clockgrove.runtime_principal_id()
        AND clockgrove.membership_in_force(m) AND m.privacy_ceiling->'allowedCategories' ? 'public_scene')
  ORDER BY n.id LIMIT 50
$$;
REVOKE ALL ON FUNCTION clockgrove.visitor_moderation_notices(text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.visitor_moderation_notices(text,text,bigint) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.act_on_visitor_flag(t text,w text,id bigint,action text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  subject text;
  next_id bigint;
BEGIN
  IF current_setting('app.caller_kind',true) IS DISTINCT FROM 'person'
     OR current_setting('app.authentication_method',true) IS DISTINCT FROM 'issuer-token'
     OR clockgrove.runtime_moderation_operator(t,w) IS NOT TRUE
     OR clockgrove.runtime_moderation_content_reviewer(t,w) IS NOT TRUE
     OR action IS NULL OR action NOT IN ('warn','mute','remove') THEN
    RAISE EXCEPTION 'visitor action refused' USING ERRCODE='42501';
  END IF;
  SELECT speaker INTO subject FROM clockgrove.visitor_reviews
    WHERE tenant_id=t AND world_id=w AND review_id=id AND flagged;
  IF NOT FOUND THEN RAISE EXCEPTION 'visitor action refused' USING ERRCODE='42501'; END IF;
  -- Membership locks precede the settings lock, as in speech admission.
  IF action='remove' THEN
    UPDATE clockgrove.world_memberships m SET revoked_at=statement_timestamp()
      WHERE m.tenant_id=t AND m.world_id=w AND m.principal_id=subject AND clockgrove.membership_in_force(m);
  END IF;
  UPDATE clockgrove.visitor_moderation_settings SET last_id=last_id+1
    WHERE tenant_id=t AND world_id=w RETURNING last_id INTO next_id;
  INSERT INTO clockgrove.visitor_moderator_actions
    (tenant_id,world_id,review_id,action_id,moderator,speaker,action)
    VALUES(t,w,id,next_id,clockgrove.runtime_principal_id(),subject,action)
    ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RAISE EXCEPTION 'visitor action refused' USING ERRCODE='42501'; END IF;
END $$;
REVOKE ALL ON FUNCTION clockgrove.act_on_visitor_flag(text,text,bigint,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.act_on_visitor_flag(text,text,bigint,text) TO clockgrove_runtime;
