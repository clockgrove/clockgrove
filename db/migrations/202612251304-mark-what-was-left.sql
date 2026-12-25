-- Players write on, tear up and answer what was brought (issue 1932).
SET check_function_bodies = false;

-- What players write on a brought photo or recording, and what tearing one up closes (issue 1932).

-- The words written on things. The journal names a writing by its id and never holds its words, so they
-- can be erased with the thing's own. `object_id` is set by the event that puts them on the thing: until
-- then a row is only held for its command, and nobody reads it.
CREATE TABLE clockgrove.media_writings (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  writing_id text NOT NULL CHECK (writing_id ~ '^[0-9a-f]{64}$'),
  principal_id text NOT NULL,
  words text NOT NULL,
  object_id text,
  recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  -- An attempt in a player's own words holds its whole sentence here while it is decided.
  CHECK (char_length(words) BETWEEN 1 AND CASE WHEN object_id IS NULL THEN 512 ELSE 280 END),
  PRIMARY KEY (tenant_id, world_id, writing_id),
  FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove.worlds(tenant_id, world_id) ON DELETE CASCADE
);
ALTER TABLE clockgrove.media_writings ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.media_writings FORCE ROW LEVEL SECURITY;
CREATE INDEX media_writings_thing_idx ON clockgrove.media_writings (tenant_id, world_id, object_id)
  WHERE object_id IS NOT NULL;
CREATE INDEX media_writings_held_idx ON clockgrove.media_writings (tenant_id, world_id, recorded_at)
  WHERE object_id IS NULL;
CREATE INDEX events_marks_idx ON clockgrove.events (tenant_id, world_id, (payload ->> 'objectId'))
  WHERE event_type IN ('visitor.written', 'visitor.replied');
CREATE INDEX events_torn_idx ON clockgrove.events (tenant_id, world_id, (payload ->> 'targetId'))
  WHERE event_type = 'visitor.use' AND payload ->> 'use' = 'tear';

-- Holds checked words for the command that writes them; false when that command's id already holds
-- others. What a command that never settled left behind goes at the world's next writing a day later.
CREATE FUNCTION clockgrove.hold_media_writing(t text, w text, id text, said text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF NOT clockgrove.has_runtime_context(t) THEN
    RAISE EXCEPTION 'writing refused' USING ERRCODE = '42501';
  END IF;
  DELETE FROM clockgrove.media_writings AS old
   WHERE old.tenant_id = t AND old.world_id = w AND old.object_id IS NULL
     AND old.recorded_at < statement_timestamp() - interval '1 day';
  INSERT INTO clockgrove.media_writings (tenant_id, world_id, writing_id, principal_id, words)
    VALUES (t, w, id, clockgrove.runtime_principal_id(), said) ON CONFLICT DO NOTHING;
  RETURN EXISTS (SELECT 1 FROM clockgrove.media_writings AS held
    WHERE (held.tenant_id, held.world_id, held.writing_id) = (t, w, id)
      AND held.principal_id = clockgrove.runtime_principal_id() AND held.words = said);
END $$;
REVOKE ALL ON FUNCTION clockgrove.hold_media_writing(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.hold_media_writing(text,text,text,text) TO clockgrove_runtime;

-- The caller's own words, held for a command and on nothing yet.
CREATE FUNCTION clockgrove.held_media_writing(t text, w text, id text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT held.words FROM clockgrove.media_writings AS held
   WHERE clockgrove.has_runtime_context(t) AND (held.tenant_id, held.world_id, held.writing_id) = (t, w, id)
     AND held.principal_id = clockgrove.runtime_principal_id() AND held.object_id IS NULL
$$;
REVOKE ALL ON FUNCTION clockgrove.held_media_writing(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.held_media_writing(text,text,text) TO clockgrove_runtime;

-- Lets go of the words of a command that was refused; never of words already on a thing.
CREATE FUNCTION clockgrove.drop_media_writing(t text, w text, id text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  DELETE FROM clockgrove.media_writings AS held
   WHERE clockgrove.has_runtime_context(t) AND (held.tenant_id, held.world_id, held.writing_id) = (t, w, id)
     AND held.principal_id = clockgrove.runtime_principal_id() AND held.object_id IS NULL
$$;
REVOKE ALL ON FUNCTION clockgrove.drop_media_writing(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.drop_media_writing(text,text,text) TO clockgrove_runtime;

-- Puts held words on the thing their event names, once and only their writer's. Named to run before
-- visitor_speech_review, which reads them.
CREATE FUNCTION clockgrove.place_media_writing() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  -- An item is erased under this lock, so its writings are placed first and erased with it, or never kept.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(
    'media_desk_items/' || NEW.tenant_id || '/' || NEW.world_id || '/' || (NEW.payload ->> 'mediaId'), 1926));
  UPDATE clockgrove.media_writings AS held SET object_id = NEW.payload ->> 'objectId'
   WHERE (held.tenant_id, held.world_id, held.writing_id) = (NEW.tenant_id, NEW.world_id, NEW.payload ->> 'writingId')
     AND held.principal_id = NEW.principal_id AND held.object_id IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'writing not held' USING ERRCODE = '42501'; END IF;
  DELETE FROM clockgrove.media_writings AS late
   WHERE (late.tenant_id, late.world_id, late.writing_id) = (NEW.tenant_id, NEW.world_id, NEW.payload ->> 'writingId')
     AND NOT EXISTS (SELECT 1 FROM clockgrove.media_desk_items AS kept
       WHERE (kept.tenant_id, kept.world_id, kept.item_id) = (NEW.tenant_id, NEW.world_id, NEW.payload ->> 'mediaId')
         AND kept.state <> 'erased');
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION clockgrove.place_media_writing() FROM PUBLIC;
CREATE TRIGGER media_writing_placed AFTER INSERT ON clockgrove.events FOR EACH ROW
  WHEN (NEW.event_type = 'visitor.written') EXECUTE FUNCTION clockgrove.place_media_writing();

-- Tearing a thing up queues its item to be erased, in the same transaction: from then on nobody opens
-- its file or reads its words, whenever the desk confirms.
CREATE FUNCTION clockgrove.close_torn_media() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  INSERT INTO clockgrove.media_desk_gone (tenant_id, world_id, item_id, principal_id)
    SELECT e.tenant_id, e.world_id, e.payload ->> 'mediaId', e.principal_id FROM clockgrove.events AS e
     WHERE e.tenant_id = NEW.tenant_id AND e.world_id = NEW.world_id AND e.timeline_id = NEW.timeline_id
       AND e.partition_id = NEW.partition_id AND e.event_type = 'visitor.brought'
       AND e.payload ->> 'objectId' = NEW.payload ->> 'targetId'
    ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION clockgrove.close_torn_media() FROM PUBLIC;
CREATE TRIGGER media_torn AFTER INSERT ON clockgrove.events FOR EACH ROW
  WHEN (NEW.event_type = 'visitor.use' AND NEW.payload ->> 'use' = 'tear') EXECUTE FUNCTION clockgrove.close_torn_media();

-- What a play of a brought thing shows: what had been written on it by then, oldest first, then its own
-- words. NULL once they are erased, or closed while the desk erases the file.
CREATE FUNCTION clockgrove.played_media_words(t text, w text, played_event text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT coalesce((
      SELECT string_agg('Written on it: “' || mark.words || E'”\n', '' ORDER BY wrote.partition_sequence)
        FROM clockgrove.events AS wrote
        JOIN clockgrove.media_writings AS mark
          ON (mark.tenant_id, mark.world_id, mark.writing_id) = (t, w, wrote.payload ->> 'writingId')
       WHERE wrote.tenant_id = t AND wrote.world_id = w AND wrote.event_type = 'visitor.written'
         AND wrote.payload ->> 'objectId' = played.payload ->> 'objectId'
         AND wrote.partition_id = played.partition_id AND wrote.partition_sequence < played.partition_sequence
         AND (wrote.timeline_id = played.timeline_id OR EXISTS (
           SELECT 1 FROM clockgrove.public_graph_fork_cut(t, w, played.timeline_id) AS cut
            WHERE cut.partition_id = wrote.partition_id AND cut.parent_timeline_id = wrote.timeline_id
              AND wrote.partition_sequence <= cut.head_sequence))), '') || kept.words
    FROM clockgrove.events AS played
    JOIN clockgrove.media_desk_items AS kept
      ON (kept.tenant_id, kept.world_id, kept.item_id) = (t, w, played.payload ->> 'mediaId')
   WHERE played.tenant_id = t AND played.world_id = w AND played.event_id = played_event
     AND NOT EXISTS (SELECT 1 FROM clockgrove.media_desk_gone AS gone
       WHERE (gone.tenant_id, gone.world_id, gone.item_id) = (t, w, kept.item_id))
$$;
REVOKE ALL ON FUNCTION clockgrove.played_media_words(text,text,text) FROM PUBLIC;

-- Whether an item is being erased, as a torn one is (issue 1932): not even its sender reads its words or
-- opens its file while the desk has yet to confirm. NULL without the tenant's runtime context.
CREATE FUNCTION clockgrove.media_desk_closed(t text, w text, item text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT EXISTS (SELECT FROM clockgrove.media_desk_gone AS gone
    WHERE (gone.tenant_id, gone.world_id, gone.item_id) = (t, w, item))
  WHERE clockgrove.has_runtime_context(t)
$$;
REVOKE ALL ON FUNCTION clockgrove.media_desk_closed(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.media_desk_closed(text, text, text) TO clockgrove_runtime;

CREATE OR REPLACE FUNCTION clockgrove.actor_memory_recall(row_tenant_id text, row_session_id text, requested_episode_ids text[], historical boolean DEFAULT false) RETURNS TABLE(source_id text, actor_id text, source_event_type text, perception jsonb, source jsonb, policy jsonb)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  WITH scope AS MATERIALIZED (
    SELECT * FROM clockgrove.actor_memory_scope(row_tenant_id, row_session_id, historical)
  ), world_policy AS MATERIALIZED (
    SELECT (SELECT decoded.policy
              FROM clockgrove_birth.pack_installations AS installation
              JOIN clockgrove_birth.pack_artifact_resources AS resource USING (tenant_id, pack_id, pack_version)
              CROSS JOIN LATERAL (SELECT convert_from(resource.content, 'UTF8')::jsonb AS policy) AS decoded
             WHERE installation.tenant_id = row_tenant_id AND installation.world_id = scope.world_id
               AND resource.resource_kind = 'policies'
               AND decoded.policy ->> 'type' = 'clockgrove.visitor-policy') AS policy
      FROM scope
  )
  SELECT DISTINCT ON (item.source_id)
         item.source_id, c.actor_id, c.payload ->> 'sourceEventType', p.payload,
         CASE WHEN e.event_type = 'VisitorSpeech' THEN jsonb_build_object(
           'kind', e.payload -> 'kind', 'speakerPersonaId', e.attribution ->> 'personaId',
           'speakerActorId', e.payload -> 'speakerActorId',
           'text', CASE WHEN (e.payload ->> 'kind' IN ('say', 'emote') AND e.payload -> 'witnesses' ? c.actor_id)
                          OR (e.payload ->> 'kind' = 'whisper' AND e.payload ->> 'recipientActorId' = c.actor_id
                              AND NOT e.payload ? 'recipientUnheard')
                        THEN e.payload -> 'text' END)
              WHEN e.event_type = 'visitor.sound' THEN jsonb_build_object('kind', e.payload -> 'kind')
                || CASE WHEN e.payload -> 'saw' ? c.actor_id THEN jsonb_strip_nulls(jsonb_build_object(
                  'speakerPersonaId', e.attribution ->> 'personaId', 'at', e.payload -> 'at')) ELSE '{}'::jsonb END
              WHEN e.event_id IS NOT NULL THEN jsonb_build_object(
           'kind', e.payload -> 'kind', 'objectId', e.payload -> 'objectId', 'mediaId', e.payload -> 'mediaId',
           -- A brought thing's words are in no event: its own row holds them until they are erased (#1930).
           'text', CASE WHEN e.payload ? 'mediaId' THEN to_jsonb(clockgrove.played_media_words(e.tenant_id, e.world_id, e.event_id))
                   ELSE e.payload -> 'text' END) END,
         world_policy.policy
    FROM scope
    CROSS JOIN world_policy
    JOIN clockgrove.cognitive_search AS item
      ON item.tenant_id = row_tenant_id AND item.world_id = scope.world_id
     AND item.timeline_id = scope.timeline_id AND item.actor_id = scope.actor_id
     AND item.actor_sequence <= scope.through_sequence
    JOIN clockgrove.cognitive_events AS c
      ON c.tenant_id = item.tenant_id AND c.world_id = item.world_id
     AND c.timeline_id = item.timeline_id AND c.actor_id = item.actor_id
     AND c.event_id = item.event_id AND c.event_type = 'EpisodeRecorded'
    LEFT JOIN clockgrove.cognitive_events AS p
      ON p.tenant_id = c.tenant_id AND p.world_id = c.world_id
     AND p.timeline_id = c.timeline_id AND p.actor_id = c.actor_id AND p.event_type = 'PerceptionRecorded'
     AND p.event_id = c.payload -> 'perceptionIds' ->> 0
     AND p.payload ->> 'sourceEventId' = c.payload ->> 'sourceEventId'
    LEFT JOIN clockgrove.events AS e
      ON e.tenant_id = c.tenant_id AND e.world_id = c.world_id AND e.timeline_id = c.timeline_id
     AND e.event_id = c.payload ->> 'sourceEventId' AND e.event_type = c.payload ->> 'sourceEventType'
     AND e.privacy_class = 'public_scene' AND e.event_type IN ('visitor.media', 'visitor.sound', 'VisitorSpeech')
   WHERE item.source_kind = 'episode' AND item.source_id = ANY(requested_episode_ids)
     AND (historical OR NOT EXISTS (
       SELECT 1 FROM clockgrove.cognitive_events AS accessibility
        WHERE accessibility.tenant_id = row_tenant_id AND accessibility.world_id = scope.world_id
          AND accessibility.timeline_id = scope.timeline_id AND accessibility.actor_id = scope.actor_id
          AND accessibility.actor_sequence <= scope.through_sequence
          AND accessibility.event_type = 'EpisodeAccessibilityChanged'
          AND accessibility.payload ->> 'episodeId' = item.source_id
          AND accessibility.payload ->> 'accessibility' = 'inaccessible'))
     AND (NOT historical OR clockgrove.runtime_can_access(row_tenant_id, 'private_cognition')
       OR NOT EXISTS (SELECT 1 FROM clockgrove.conversation_sessions AS session
         WHERE session.tenant_id = row_tenant_id AND session.session_id = row_session_id
           AND clockgrove.actor_is_dead(session.tenant_id, session.world_id, session.timeline_id, session.actor_id))
       OR clockgrove.runtime_can_access(row_tenant_id, 'operator_evidence') AND EXISTS (
         SELECT 1 FROM clockgrove.context_manifests AS m
          CROSS JOIN LATERAL clockgrove.actor_memory_scope(m.tenant_id, m.session_id, true) AS cited
          WHERE (m.tenant_id, m.world_id, m.actor_id) = (item.tenant_id, item.world_id, item.actor_id)
            AND (cited.world_id, cited.timeline_id, cited.actor_id) = (m.world_id, item.timeline_id, m.actor_id)
            AND item.actor_sequence <= cited.through_sequence
            AND m.entries @> jsonb_build_array(jsonb_build_object('decision', 'included',
              'source', item.source_kind, 'sourceId', item.source_id,
              'version', item.revision, 'sourceHash', item.source_hash))
            AND clockgrove.runtime_conversation_participant(m.tenant_id, m.session_id)
            AND NOT jsonb_path_exists(m.entries, '$[*].rank.relationship ? (@ > 0)')
            AND clockgrove.manifest_sources_readable(m.tenant_id, m.world_id, m.timeline_id, m.space_id, m.entries)))
   ORDER BY item.source_id, item.revision DESC
$$;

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
    -- Match the locked visitor anchor, including inherited branch presence.
    WITH cut AS (
      SELECT * FROM clockgrove.public_graph_fork_cut(NEW.tenant_id,NEW.world_id,NEW.timeline_id)
        WHERE partition_id=NEW.partition_id
    ), latest AS (
      SELECT DISTINCT ON (e.principal_id,e.attribution->>'worldMembershipId',e.attribution->>'personaId')
        e.principal_id,e.attribution->>'worldMembershipId' AS membership_id,
        e.attribution->>'personaId' AS persona_id,e.payload
      FROM clockgrove.events e
      WHERE e.tenant_id=NEW.tenant_id AND e.world_id=NEW.world_id AND e.partition_id=NEW.partition_id
        AND e.space_id=NEW.space_id AND e.event_type='VisitorTransition' AND e.privacy_class='public_scene'
        AND e.principal_id<>NEW.principal_id AND e.partition_sequence<NEW.partition_sequence
        AND (e.timeline_id=NEW.timeline_id OR EXISTS (SELECT FROM cut
          WHERE e.timeline_id=cut.parent_timeline_id AND e.partition_sequence<=cut.head_sequence))
      ORDER BY e.principal_id,e.attribution->>'worldMembershipId',e.attribution->>'personaId',e.partition_sequence DESC
    ), listeners AS MATERIALIZED (
      SELECT m.principal_id,m.persona_id
      FROM latest l JOIN clockgrove.world_memberships m USING (principal_id,membership_id,persona_id)
      LEFT JOIN cut ON true
      LEFT JOIN clockgrove.fork_manifests f ON f.tenant_id=NEW.tenant_id AND f.world_id=NEW.world_id
        AND f.branch_timeline_id=NEW.timeline_id
      CROSS JOIN LATERAL (SELECT f.physical_members->NEW.space_id->m.principal_id AS facts,
        clockgrove.branch_membership_revoked(NEW.tenant_id,NEW.world_id,NEW.timeline_id,
          NEW.space_id,m.principal_id) AS revoked) pinned
      WHERE l.payload->>'spaceId'=NEW.payload->>'spaceId' AND l.payload->>'kind'<>'left'
        AND m.tenant_id=NEW.tenant_id AND m.world_id=NEW.world_id AND m.space_id=NEW.space_id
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

CREATE OR REPLACE FUNCTION clockgrove.visitor_moderation_queue(t text,w text,after_id bigint)
RETURNS SETOF jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT jsonb_build_object(
    'id',r.review_id::text,'eventId',r.event_id,'speaker',r.speaker,'targets',r.targets,
    -- Empty once the thing it was written on is erased.
    'text',CASE WHEN e.event_type='visitor.written' THEN coalesce((SELECT words FROM clockgrove.media_writings
      WHERE (tenant_id,world_id,writing_id)=(t,w,e.payload->>'writingId')),'') ELSE e.payload->>'text' END,'flagged',r.flagged,'action',a.action,'moderator',a.moderator,
    'context',ARRAY(SELECT prior.line FROM (
      SELECT c.payload->>'text' AS line,c.partition_sequence
      FROM clockgrove.events c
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
  FROM clockgrove.visitor_reviews r JOIN clockgrove.events e USING (tenant_id,event_id)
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

CREATE OR REPLACE FUNCTION clockgrove.brought_media_words(t text, w text, tl text, played_event text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT clockgrove.played_media_words(t, w, played.event_id)
    FROM clockgrove.events AS played
    LEFT JOIN LATERAL clockgrove.public_graph_fork_cut(t, w, tl) AS cut ON cut.partition_id = played.partition_id
   WHERE (played.tenant_id, played.world_id, played.timeline_id, played.event_id) = (t, w, tl, played_event)
     AND played.event_type = 'visitor.media' AND played.privacy_class = 'public_scene'
     AND clockgrove.runtime_can_access(t, 'public_scene')
     AND clockgrove.runtime_space_caller(t, w, tl, played.space_id)
     AND played.payload ->> 'spaceId' = coalesce((
       SELECT CASE WHEN visit.payload ->> 'kind' = 'left' THEN NULL ELSE visit.payload ->> 'spaceId' END
         FROM clockgrove.events AS visit
         JOIN clockgrove.world_memberships AS m
           ON (m.tenant_id, m.world_id, m.timeline_id, m.space_id, m.principal_id, m.membership_id, m.persona_id)
            = (t, w, coalesce(cut.parent_timeline_id, tl), played.space_id, visit.principal_id,
               visit.attribution ->> 'worldMembershipId', visit.attribution ->> 'personaId')
          AND clockgrove.membership_in_force(m)
        WHERE (visit.tenant_id, visit.world_id, visit.partition_id, visit.space_id, visit.principal_id)
            = (t, w, played.partition_id, played.space_id, clockgrove.runtime_principal_id())
          AND visit.event_type = 'VisitorTransition' AND visit.privacy_class = 'public_scene'
          AND visit.partition_sequence < played.partition_sequence
          AND (visit.timeline_id = tl
            OR (visit.timeline_id = cut.parent_timeline_id AND visit.partition_sequence <= cut.head_sequence))
        ORDER BY visit.partition_sequence DESC LIMIT 1), played.space_id)
$$;

CREATE OR REPLACE FUNCTION clockgrove.media_file_opens(t text, w text, item text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT EXISTS (
    SELECT FROM clockgrove.media_desk_items AS kept
     WHERE (kept.tenant_id, kept.world_id, kept.item_id, kept.state) = (t, w, item, 'kept')
       AND (kept.principal_id = clockgrove.runtime_principal_id() OR EXISTS (
         SELECT FROM clockgrove.media_desk_consents AS yes
          WHERE (yes.tenant_id, yes.world_id, yes.principal_id) = (t, w, kept.principal_id)
            AND yes.finders_open))
       AND NOT EXISTS (SELECT FROM clockgrove.media_desk_gone AS gone
         WHERE (gone.tenant_id, gone.world_id, gone.item_id) = (t, w, item)))
  WHERE clockgrove.has_runtime_context(t)
$$;

CREATE OR REPLACE FUNCTION clockgrove.forget_media_thing(t text, w text, item text, gone text)
RETURNS TABLE(storage_key text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  about text[];
  recalled text[];
  runs text[];
  fresh boolean;
BEGIN
  -- The retrieval cache's lock comes first, as in every write of a character's memory, then the one
  -- a turn's claim shares: its run is either recorded already, or sees the new epoch.
  PERFORM pg_advisory_xact_lock(hashtextextended(t || ':' || w, 740)),
          pg_advisory_xact_lock(hashtextextended('brought-media/' || t || '/' || w, 1930));
  UPDATE clockgrove.media_desk_items AS kept SET state = 'erased', words = NULL, recorded_at = statement_timestamp()
   WHERE (kept.tenant_id, kept.world_id, kept.item_id) = (t, w, item) AND kept.state <> 'erased';
  -- What players wrote on it goes with it (issue 1932).
  DELETE FROM clockgrove.media_writings AS mark WHERE mark.tenant_id = t AND mark.world_id = w AND mark.object_id = gone;
  INSERT INTO clockgrove.media_forgettings (tenant_id, world_id, object_id) VALUES (t, w, gone) ON CONFLICT DO NOTHING;
  fresh := FOUND;
  -- Its events, then what cites them, however far: a perception, its episode, a belief drawn from it.
  WITH RECURSIVE cited(event_id) AS (
    SELECT e.event_id FROM clockgrove.events AS e
     WHERE e.tenant_id = t AND e.world_id = w AND e.event_type LIKE 'visitor.%'
       AND clockgrove.event_names_thing(e.payload, gone)
    UNION SELECT own.event_id FROM clockgrove.cognitive_events AS own
     WHERE own.tenant_id = t AND own.world_id = w
       AND (own.payload -> 'participants' ? gone OR own.payload #>> '{perceived,targetId}' = gone)
    UNION SELECT own.event_id FROM cited JOIN clockgrove.cognitive_events AS own
      ON own.tenant_id = t AND own.world_id = w
     AND (own.payload ->> 'sourceEventId' = cited.event_id
       OR own.payload #> '{provenance,sources}' @> jsonb_build_array(jsonb_build_object('id', cited.event_id)))
  ) SELECT coalesce(array_agg(cited.event_id), '{}') INTO about FROM cited;
  SELECT coalesce(array_agg(coalesce(own.payload ->> 'beliefId', own.payload ->> 'episodeId')), '{}') INTO recalled
    FROM clockgrove.cognitive_events AS own
   WHERE own.tenant_id = t AND own.world_id = w AND own.event_type IN ('EpisodeRecorded', 'BeliefRevised')
     AND own.event_id = ANY (about);
  -- Search rows are a projection of the journal: without these it is what a rebuild now writes, and
  -- their embeddings go with them.
  DELETE FROM clockgrove.cognitive_search AS known
   WHERE known.tenant_id = t AND known.world_id = w AND known.event_id = ANY (about);
  runs := clockgrove.runs_recalling(t, w, recalled);
  -- A turn committing now finishes first, or finds itself ended.
  PERFORM 1 FROM clockgrove.conversation_sessions AS open WHERE open.tenant_id = t AND open.session_id IN (
      SELECT r.session_id FROM clockgrove.agent_runs AS r WHERE r.tenant_id = t AND r.run_id = ANY (runs))
    ORDER BY open.session_id FOR UPDATE;
  INSERT INTO clockgrove.media_forgotten_runs (tenant_id, world_id, run_id, object_id, marked_at)
    SELECT t, w, run, gone, clock_timestamp() FROM unnest(runs) AS run ON CONFLICT DO NOTHING;
  PERFORM clockgrove.end_forgotten_runs(t, runs, false);
  PERFORM clockgrove.scrub_run_documents(t, runs);
  IF fresh THEN PERFORM clockgrove.erase_unclaimed_prompts(t, w, 'infinity'); END IF;
  RETURN QUERY SELECT kept.storage_key FROM clockgrove.artifact_references AS kept
    WHERE kept.tenant_id = t AND kept.world_id = w AND kept.erased_at IS NOT NULL AND kept.storage_key IS NOT NULL;
END $$;

CREATE OR REPLACE FUNCTION clockgrove.media_desk_gone_due(most integer, named text)
RETURNS TABLE(tenant_id text, world_id text, item_id text, principal_id text, held boolean)
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH due AS (
    SELECT gone.tenant_id, gone.world_id, gone.item_id FROM clockgrove.media_desk_gone AS gone
     WHERE gone.next_at <= statement_timestamp() AND (named IS NULL OR gone.item_id = named
       OR named = 'brought.' || left(encode(sha256(convert_to(gone.item_id, 'UTF8')), 'hex'), 32))
     ORDER BY gone.next_at LIMIT most FOR UPDATE SKIP LOCKED
  )
  UPDATE clockgrove.media_desk_gone AS gone SET tries = gone.tries + 1,
      next_at = statement_timestamp() + least(interval '1 day', interval '2 minutes' * (gone.tries + 1) * (gone.tries + 1))
    FROM due WHERE (gone.tenant_id, gone.world_id, gone.item_id) = (due.tenant_id, due.world_id, due.item_id)
  RETURNING gone.tenant_id, gone.world_id, gone.item_id, gone.principal_id, EXISTS (
    SELECT 1 FROM clockgrove.media_desk_items AS kept
     WHERE (kept.tenant_id, kept.world_id, kept.item_id) = (gone.tenant_id, gone.world_id, gone.item_id)
       AND kept.state <> 'erased')
$$;

CREATE OR REPLACE FUNCTION clockgrove.gone_media_places(t text, w text, item text)
RETURNS TABLE(thing text, timeline_id text, space_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT e.payload ->> 'objectId', e.timeline_id, e.space_id FROM clockgrove.events AS e
    JOIN clockgrove.media_desk_gone AS gone ON (gone.tenant_id, gone.world_id, gone.item_id) = (t, w, item)
    JOIN clockgrove.timelines AS line ON (line.tenant_id, line.world_id, line.timeline_id) = (t, w, e.timeline_id)
   WHERE e.tenant_id = t AND e.world_id = w AND e.event_type = 'visitor.brought' AND e.payload ->> 'mediaId' = item
     AND line.state = 'active'
     AND NOT EXISTS (SELECT 1 FROM clockgrove.events AS out WHERE out.tenant_id = t AND out.world_id = w
       AND out.timeline_id = e.timeline_id AND out.event_type = 'visitor.withdrawn'
       AND out.payload ->> 'objectId' = e.payload ->> 'objectId')
     AND NOT EXISTS (SELECT 1 FROM clockgrove.events AS torn WHERE torn.tenant_id = t AND torn.world_id = w
       AND torn.timeline_id = e.timeline_id AND torn.partition_id = e.partition_id AND torn.event_type = 'visitor.use'
       AND torn.payload ->> 'use' = 'tear' AND torn.payload ->> 'targetId' = e.payload ->> 'objectId')
$$;

CREATE OR REPLACE FUNCTION clockgrove.delete_kept_worlds(t text, doomed text[]) RETURNS void
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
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
  d47 AS (DELETE FROM clockgrove.effect_approvals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d48 AS (DELETE FROM clockgrove.effect_attempts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d49 AS (DELETE FROM clockgrove.effect_intents WHERE tenant_id = t AND world_id = ANY (doomed)),
  d50 AS (DELETE FROM clockgrove.effect_resolutions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d51 AS (DELETE FROM clockgrove.embedding_routes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d52 AS (DELETE FROM clockgrove.embedding_sweeps WHERE tenant_id = t AND world_id = ANY (doomed)),
  d53 AS (DELETE FROM clockgrove.event_dispatches WHERE tenant_id = t AND world_id = ANY (doomed)),
  d54 AS (DELETE FROM clockgrove.events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d55 AS (DELETE FROM clockgrove.feature_model_calls WHERE tenant_id = t AND world_id = ANY (doomed)),
  d56 AS (DELETE FROM clockgrove.field_guide_operations WHERE tenant_id = t AND proposal_artifact_id IN (SELECT artifact_id FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed))),
  d57 AS (DELETE FROM clockgrove.fork_manifests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d58 AS (DELETE FROM clockgrove.graph_claims WHERE tenant_id = t AND world_id = ANY (doomed)),
  d59 AS (DELETE FROM clockgrove.graph_edges WHERE tenant_id = t AND world_id = ANY (doomed)),
  d60 AS (DELETE FROM clockgrove.graph_evidence WHERE tenant_id = t AND world_id = ANY (doomed)),
  d61 AS (DELETE FROM clockgrove.graph_nodes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d62 AS (DELETE FROM clockgrove.graph_proposal_decisions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d63 AS (DELETE FROM clockgrove.graph_proposals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d64 AS (DELETE FROM clockgrove.graph_provider_refusals WHERE tenant_id = t AND request_id IN (SELECT request_id FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed))),
  d65 AS (DELETE FROM clockgrove.ingestion_chunks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d66 AS (DELETE FROM clockgrove.ingestion_deletions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d67 AS (DELETE FROM clockgrove.ingestion_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d68 AS (DELETE FROM clockgrove.ingestion_reconcile_picks WHERE tenant_id = t AND request_id IN (SELECT request_id FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed))),
  d69 AS (DELETE FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d70 AS (DELETE FROM clockgrove.inspector_accesses WHERE tenant_id = t AND world_id = ANY (doomed)),
  d71 AS (DELETE FROM clockgrove.mcp_bindings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d72 AS (DELETE FROM clockgrove.mcp_installations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d73 AS (DELETE FROM clockgrove.mcp_read_admissions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d74 AS (DELETE FROM clockgrove.mcp_read_retry_refusals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d75 AS (DELETE FROM clockgrove.mcp_read_switches WHERE tenant_id = t AND world_id = ANY (doomed)),
  d76 AS (DELETE FROM clockgrove.mcp_read_turn_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d77 AS (DELETE FROM clockgrove.media_deletions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d78 AS (DELETE FROM clockgrove.media_desk_consents WHERE tenant_id = t AND world_id = ANY (doomed)),
  d79_gone AS (DELETE FROM clockgrove.media_desk_gone WHERE tenant_id = t AND world_id = ANY (doomed)),
  d79 AS (DELETE FROM clockgrove.media_desk_items WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80 AS (DELETE FROM clockgrove.media_desk_tickets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_news AS (DELETE FROM clockgrove.member_news WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_signals AS (DELETE FROM clockgrove.member_news_signals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d81 AS (DELETE FROM clockgrove.media_forgettings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d82 AS (DELETE FROM clockgrove.media_forgotten_runs WHERE tenant_id = t AND world_id = ANY (doomed)),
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
  d123 AS (DELETE FROM clockgrove.timeline_partitions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d124 AS (DELETE FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed)),
  d125 AS (DELETE FROM clockgrove.turn_memory_selections WHERE tenant_id = t AND (session_id, message_id) IN (SELECT session_id, message_id FROM clockgrove.conversation_turn_fibers WHERE tenant_id = t AND world_id = ANY (doomed))),
  d126 AS (DELETE FROM clockgrove.usage_admission_hooks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d127 AS (DELETE FROM clockgrove.usage_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d128 AS (DELETE FROM clockgrove.usage_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d129 AS (DELETE FROM clockgrove.usage_reservations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d130 AS (DELETE FROM clockgrove.usage_tallies WHERE tenant_id = t AND world_id = ANY (doomed)),
  d131 AS (DELETE FROM clockgrove.usage_webhooks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d132 AS (DELETE FROM clockgrove.visitor_moderation_settings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d133 AS (DELETE FROM clockgrove.visitor_moderator_actions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d134 AS (DELETE FROM clockgrove.visitor_reviews WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135 AS (DELETE FROM clockgrove.wake_triage WHERE tenant_id = t AND world_id = ANY (doomed)),
  d136 AS (DELETE FROM clockgrove.world_memberships WHERE tenant_id = t AND world_id = ANY (doomed)),
  d137 AS (DELETE FROM clockgrove.world_modes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d138 AS (DELETE FROM clockgrove.world_offers WHERE tenant_id = t AND world_id = ANY (doomed)),
  d139 AS (DELETE FROM clockgrove_birth.birth_cognitive_seed_refs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d140 AS (DELETE FROM clockgrove_birth.birth_random_streams WHERE tenant_id = t AND world_id = ANY (doomed)),
  d141 AS (DELETE FROM clockgrove_birth.birth_schedules WHERE tenant_id = t AND world_id = ANY (doomed)),
  d142 AS (DELETE FROM clockgrove_birth.birth_space_state WHERE tenant_id = t AND world_id = ANY (doomed)),
  d143 AS (DELETE FROM clockgrove_birth.birth_state_sections WHERE tenant_id = t AND world_id = ANY (doomed)),
  d144 AS (DELETE FROM clockgrove_birth.pack_installations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d145 AS (DELETE FROM clockgrove_birth.provisioning_cases WHERE tenant_id = t AND world_id = ANY (doomed)),
  d146 AS (DELETE FROM clockgrove_birth.world_birth_states WHERE tenant_id = t AND world_id = ANY (doomed)),
  d147 AS (DELETE FROM clockgrove_mcp.credentials WHERE tenant_id = t AND world_id = ANY (doomed)),
  d148 AS (DELETE FROM clockgrove_birth.world_invitations WHERE tenant_id = t AND world_id = ANY (doomed))
  DELETE FROM clockgrove.worlds WHERE tenant_id = t AND world_id = ANY (doomed);
END $$;

DROP TRIGGER visitor_speech_review ON clockgrove.events;
CREATE TRIGGER visitor_speech_review AFTER INSERT ON clockgrove.events FOR EACH ROW
  -- A resident's answer is no guest's words to hold or review (issue 2192).
  WHEN (NEW.event_type='VisitorSpeech' AND NOT NEW.payload ? 'speakerActorId' OR NEW.event_type='visitor.written')
  EXECUTE FUNCTION clockgrove.review_visitor_speech();
