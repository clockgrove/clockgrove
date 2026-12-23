-- Recalled VisitorSpeech episodes give the kind, speaker persona and, only for a say or emote the actor witnessed
-- or a whisper the actor itself heard (not one recorded recipientUnheard), the words (#1894). A live recall drops an
-- episode made inaccessible. Grants and ownership carry over from CREATE OR REPLACE.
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
           'text', CASE WHEN (e.payload ->> 'kind' IN ('say', 'emote') AND e.payload -> 'witnesses' ? c.actor_id)
                          OR (e.payload ->> 'kind' = 'whisper' AND e.payload ->> 'recipientActorId' = c.actor_id
                              AND NOT e.payload ? 'recipientUnheard')
                        THEN e.payload -> 'text' END)
              WHEN e.event_id IS NOT NULL THEN jsonb_build_object(
           'kind', e.payload -> 'kind', 'text', e.payload -> 'text', 'objectId', e.payload -> 'objectId') END,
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
     AND e.privacy_class = 'public_scene' AND e.event_type IN ('visitor.media', 'VisitorSpeech')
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

-- A whisper to a character has no recipient principal, so its review has no targets.
CREATE OR REPLACE FUNCTION clockgrove.review_visitor_speech() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  opts clockgrove.visitor_moderation_settings;
  targets text[];
  flagged boolean;
BEGIN
  SELECT * INTO opts FROM clockgrove.visitor_moderation_settings
    WHERE tenant_id=NEW.tenant_id AND world_id=NEW.world_id;
  IF NOT FOUND THEN RETURN NEW; END IF;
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
      WHERE l.payload->>'spaceId'=NEW.payload->>'spaceId'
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
        WHERE length(name) BETWEEN 1 AND length(NEW.payload->>'text')
          AND (NEW.payload->>'text') ~ ('(?i)(^|[^[:alnum:]_])' ||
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
    WHERE (NEW.payload->>'text') ~ ('(?iq)' || term)) INTO flagged;
  INSERT INTO clockgrove.visitor_reviews
    VALUES(NEW.tenant_id, NEW.world_id, opts.last_id, NEW.event_id, NEW.principal_id, targets, flagged);
  RETURN NEW;
END $$;

-- Perception recovery reads rule replay's positions plus the public_scene words characters perceive: visitor
-- media and room speech (say, emote, a whisper to a character). A whisper to a persona stays a position
-- (#1894). Rule evaluation keeps reading rule_replay_positions, which never carries them.
CREATE FUNCTION clockgrove.perception_replay_positions(t text, w text, tl text, p text, first_sequence bigint, last_sequence bigint)
RETURNS TABLE(head text, entry jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT r.position_head, CASE WHEN e.event_id IS NULL THEN r.position_entry
    ELSE r.position_entry || jsonb_build_object('physical',jsonb_build_object(
      'commandId',e.command_id,'payload',e.payload,'payloadHash',e.payload_hash,'schemaVersion',e.schema_version,
      'eventBytes',CASE WHEN convert_from(e.event_bytes,'UTF8')::jsonb->>'privacyClass' = 'public_scene'
        THEN convert_from(e.event_bytes,'UTF8') ELSE NULL END)) END
  FROM clockgrove.rule_replay_positions(t, w, tl, p, first_sequence, last_sequence)
    WITH ORDINALITY AS r(position_head, position_entry, position_order)
  LEFT JOIN clockgrove.events e ON (e.tenant_id,e.world_id,e.timeline_id,e.partition_id)=(t,w,tl,p)
    AND e.event_id = r.position_entry->>'eventId' AND e.privacy_class = 'public_scene'
    AND (e.event_type = 'visitor.media'
      OR e.event_type = 'VisitorSpeech' AND e.payload->>'recipientPersonaId' IS NULL)
  ORDER BY r.position_order
$$;
REVOKE ALL ON FUNCTION clockgrove.perception_replay_positions(text,text,text,text,bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.perception_replay_positions(text,text,text,text,bigint,bigint) TO clockgrove_runtime;
