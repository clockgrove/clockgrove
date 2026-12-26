-- The event types the database treats apart become rows, one for each, in place of lists inside functions and
-- constraints that every new type rewrote (issue 2301). No stored event changes.

CREATE TABLE clockgrove.event_type_uses (
  event_type text NOT NULL,
  use text NOT NULL CHECK (use IN ('replayed', 'perceived', 'recalled')),
  PRIMARY KEY (use, event_type)
);
-- No policy: only the functions their owner runs read it.
ALTER TABLE clockgrove.event_type_uses ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.event_type_uses FORCE ROW LEVEL SECURITY;

INSERT INTO clockgrove.event_type_uses (event_type, use) VALUES
  ('VisitorSpeech', 'perceived'),
  ('VisitorSpeech', 'recalled'),
  ('VisitorTransition', 'replayed'),
  ('amount.divided', 'replayed'),
  ('amount.joined', 'replayed'),
  ('amount.made', 'replayed'),
  ('amount.settled', 'replayed'),
  ('asset.bound', 'replayed'),
  ('asset.rebound', 'replayed'),
  ('asset.unbound', 'replayed'),
  ('belief.acted', 'replayed'),
  ('boundary.departed', 'replayed'),
  ('boundary.returned', 'replayed'),
  ('character.arrived', 'replayed'),
  ('character.called', 'replayed'),
  ('character.left', 'replayed'),
  ('character.turned', 'replayed'),
  ('claim.lapsed', 'replayed'),
  ('claim.tended', 'replayed'),
  ('comfort.changed', 'replayed'),
  ('component.authored', 'replayed'),
  ('confrontation.opened', 'replayed'),
  ('confrontation.resolved', 'replayed'),
  ('confrontation.started', 'replayed'),
  ('containment.put', 'replayed'),
  ('containment.removed', 'replayed'),
  ('containment.transferred', 'replayed'),
  ('entity.relocated', 'replayed'),
  ('entity.retyped', 'replayed'),
  ('environment.phase-changed', 'replayed'),
  ('exchange.ended', 'replayed'),
  ('exchange.opened', 'replayed'),
  ('exposure.threshold-crossed', 'replayed'),
  ('growth.integrated', 'replayed'),
  ('growth.stage-changed', 'replayed'),
  ('health.threshold-crossed', 'replayed'),
  ('lifecycle.born', 'replayed'),
  ('lifecycle.conceived', 'replayed'),
  ('lifecycle.died', 'replayed'),
  ('lifecycle.gestation-milestone', 'replayed'),
  ('lifecycle.stage-changed', 'replayed'),
  ('lifecycle.successor-intended', 'replayed'),
  ('lift.answered', 'replayed'),
  ('lift.asked', 'replayed'),
  ('lift.carried', 'replayed'),
  ('lift.raised', 'replayed'),
  ('lift.set-down', 'replayed'),
  ('location.changed', 'replayed'),
  ('movement.completed', 'replayed'),
  ('movement.interrupted', 'replayed'),
  ('movement.portal-crossed', 'replayed'),
  ('movement.region-entered', 'replayed'),
  ('movement.region-exited', 'replayed'),
  ('movement.region-remained', 'replayed'),
  ('movement.replanned', 'replayed'),
  ('movement.started', 'replayed'),
  ('needs.changed', 'replayed'),
  ('needs.relieved', 'replayed'),
  ('needs.threshold-crossed', 'replayed'),
  ('object.created', 'replayed'),
  ('object.restored', 'replayed'),
  ('object.retired', 'replayed'),
  ('object.settled', 'replayed'),
  ('order.arrived', 'replayed'),
  ('order.given', 'replayed'),
  ('order.held', 'replayed'),
  ('order.moved', 'replayed'),
  ('order.reported', 'replayed'),
  ('order.stopped', 'replayed'),
  ('order.told', 'recalled'),
  ('order.told', 'replayed'),
  ('order.tried', 'replayed'),
  ('ownership.allowed', 'replayed'),
  ('ownership.passed', 'replayed'),
  ('person.learned', 'replayed'),
  ('person.worked', 'replayed'),
  ('plot.claimed', 'replayed'),
  ('plot.cleared', 'replayed'),
  ('plot.granted', 'replayed'),
  ('plot.planted', 'replayed'),
  ('plot.released', 'replayed'),
  ('plot.seeds-gathered', 'replayed'),
  ('plot.watered', 'replayed'),
  ('policy.successor-referenced', 'replayed'),
  ('policy.successor-unreferenced', 'replayed'),
  ('portal.authored', 'replayed'),
  ('portal.closed', 'replayed'),
  ('portal.opened', 'replayed'),
  ('process.command-attempted', 'replayed'),
  ('relationship.authored', 'replayed'),
  ('resource.appeared', 'replayed'),
  ('resource.boundary-exchanged', 'replayed'),
  ('resource.boundary-paid', 'replayed'),
  ('resource.consumed', 'replayed'),
  ('resource.offered', 'replayed'),
  ('resource.purchase-granted', 'replayed'),
  ('resource.purchase-refunded', 'replayed'),
  ('resource.spoiled', 'replayed'),
  ('resource.transferred', 'replayed'),
  ('resource.weather-integrated', 'replayed'),
  ('routine.selected', 'replayed'),
  ('rule.authored', 'replayed'),
  ('social.demonstrated', 'replayed'),
  ('social.lead-followed', 'replayed'),
  ('social.lead-offered', 'replayed'),
  ('social.promise-broken', 'replayed'),
  ('social.promise-expired', 'replayed'),
  ('social.promise-kept', 'replayed'),
  ('social.promised', 'replayed'),
  ('social.refused', 'replayed'),
  ('social.taught', 'replayed'),
  ('social.told', 'replayed'),
  ('social.waited', 'replayed'),
  ('space.authored', 'replayed'),
  ('surface.band-crossed', 'replayed'),
  ('surface.carried-drained', 'replayed'),
  ('surface.interacted', 'replayed'),
  ('surface.repaired', 'replayed'),
  ('time.advanced', 'replayed'),
  ('trade.declined', 'replayed'),
  ('trade.offered', 'replayed'),
  ('trade.settled', 'replayed'),
  ('trade.withdrawn', 'replayed'),
  ('visitor.brought', 'replayed'),
  ('visitor.commons', 'recalled'),
  ('visitor.commons', 'replayed'),
  ('visitor.examined', 'perceived'),
  ('visitor.examined', 'recalled'),
  ('visitor.media', 'perceived'),
  ('visitor.media', 'recalled'),
  ('visitor.mobility', 'replayed'),
  ('visitor.referee', 'replayed'),
  ('visitor.sound', 'perceived'),
  ('visitor.sound', 'recalled'),
  ('visitor.use', 'replayed'),
  ('visitor.withdrawn', 'replayed'),
  ('weather.changed', 'replayed'),
  ('weather.transitioned', 'replayed'),
  ('wellbeing.integrated', 'replayed');

CREATE TABLE clockgrove.cognitive_event_types (
    event_type text PRIMARY KEY,
    schema_version integer NOT NULL CHECK (schema_version > 0),
    subject text NOT NULL CHECK (subject <> '')
);
-- No policy: only the functions their owner runs read it.
ALTER TABLE clockgrove.cognitive_event_types ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.cognitive_event_types FORCE ROW LEVEL SECURITY;

INSERT INTO clockgrove.cognitive_event_types (event_type, schema_version, subject) VALUES
  ('BeliefRevised', 2, 'beliefId'),
  ('ConsolidationRecorded', 1, 'consolidationId'),
  ('EpisodeAccessibilityChanged', 1, 'episodeId'),
  ('EpisodeRecorded', 2, 'episodeId'),
  ('EvidenceReferenced', 1, 'evidenceId'),
  ('PerceptionRecorded', 2, 'perceptionId'),
  ('RelationshipRevised', 1, 'relationshipId'),
  ('FieldGuideShared', 1, 'shareId'),
  ('FieldGuideShareRevoked', 1, 'shareId');

CREATE OR REPLACE FUNCTION clockgrove.rule_replay_positions(t text, w text, tl text, p text, first_sequence bigint, last_sequence bigint)
RETURNS TABLE(head text, entry jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF NOT clockgrove.has_runtime_context(t)
     OR clockgrove.runtime_principal_id() IS DISTINCT FROM ('system:world:' || w)
     OR NOT clockgrove.privacy_allows('public_scene')
     OR NOT EXISTS (SELECT FROM clockgrove.timeline_partitions x
       WHERE (x.tenant_id,x.world_id,x.timeline_id,x.partition_id)=(t,w,tl,p)) THEN
    RAISE EXCEPTION 'rule replay requires the scoped world system principal' USING ERRCODE = '42501';
  END IF;
  IF first_sequence < 1 OR last_sequence < first_sequence THEN
    RAISE EXCEPTION 'invalid rule replay range' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  SELECT x.head_sequence::text,
    CASE WHEN e.event_id IS NULL THEN NULL ELSE
      jsonb_build_object('partitionSequence',e.partition_sequence::text,'eventId',e.event_id,'type',e.event_type)
      || CASE WHEN (e.event_type = 'visitor.sense' AND e.payload->>'kind' = 'light-changed')
        OR e.privacy_class = 'public_scene' AND e.event_type IN (
          SELECT u.event_type FROM clockgrove.event_type_uses AS u WHERE u.use = 'replayed') THEN jsonb_build_object('physical',jsonb_build_object(
        'commandId',e.command_id,'payload',e.payload,'payloadHash',e.payload_hash,'schemaVersion',e.schema_version,
        'eventBytes',CASE WHEN convert_from(e.event_bytes,'UTF8')::jsonb->>'privacyClass' = e.privacy_class
          THEN convert_from(e.event_bytes,'UTF8') ELSE NULL END)) ELSE '{}'::jsonb END END
  FROM clockgrove.timeline_partitions x
  LEFT JOIN clockgrove.events e ON (e.tenant_id,e.world_id,e.timeline_id,e.partition_id)=(t,w,tl,p)
    AND e.partition_sequence >= first_sequence
    AND (last_sequence IS NULL OR e.partition_sequence <= last_sequence)
  WHERE (x.tenant_id,x.world_id,x.timeline_id,x.partition_id)=(t,w,tl,p)
  ORDER BY e.partition_sequence;
END
$$;

CREATE OR REPLACE FUNCTION clockgrove.perception_replay_positions(t text, w text, tl text, p text, first_sequence bigint, last_sequence bigint)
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
    AND e.event_type IN (SELECT u.event_type FROM clockgrove.event_type_uses AS u WHERE u.use = 'perceived')
    AND (e.event_type <> 'VisitorSpeech' OR e.payload->>'recipientPersonaId' IS NULL)
  ORDER BY r.position_order
$$;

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
              WHEN e.event_type = 'visitor.commons' THEN jsonb_build_object('text', e.payload #> '{fact,says}')
              -- Words a carrier was sent to say, for whom they were alone (#2196).
              WHEN e.event_type = 'order.told' THEN jsonb_build_object(
                'speakerActorId', clockgrove.order_told_field(e.payload, 'objectId'),
                'text', CASE WHEN clockgrove.order_told_field(e.payload, 'recipientId') = c.actor_id
                        THEN clockgrove.order_told_field(e.payload, 'text') END)
              WHEN e.event_type = 'visitor.sound' THEN jsonb_build_object('kind', e.payload -> 'kind')
                || CASE WHEN e.payload -> 'saw' ? c.actor_id THEN jsonb_strip_nulls(jsonb_build_object(
                  'speakerPersonaId', e.attribution ->> 'personaId', 'at', e.payload -> 'at')) ELSE '{}'::jsonb END
              WHEN e.event_type = 'visitor.examined' THEN jsonb_build_object('speakerPersonaId', e.attribution ->> 'personaId')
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
     AND e.privacy_class = 'public_scene' AND e.event_type IN (
       SELECT u.event_type FROM clockgrove.event_type_uses AS u WHERE u.use = 'recalled')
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

-- The trigger below refuses what these three did.
ALTER TABLE clockgrove.cognitive_events
  DROP CONSTRAINT cognitive_events_event_type_check,
  DROP CONSTRAINT cognitive_events_provenance,
  DROP CONSTRAINT cognitive_events_schema_version_check;

CREATE OR REPLACE FUNCTION clockgrove.cognitive_event_payload_valid(event_type text, owner_actor_id text, payload jsonb) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $_$
  -- CASE fixes the evaluation order, so no jsonb function ever sees a value of the wrong type.
  SELECT CASE
    WHEN jsonb_typeof(payload) IS DISTINCT FROM 'object'
      OR jsonb_typeof(payload -> 'provenance') IS DISTINCT FROM 'object'
      OR jsonb_typeof(payload -> 'provenance' -> 'sources') IS DISTINCT FROM 'array' THEN false
    ELSE coalesce((
      SELECT jsonb_typeof(payload -> subject) = 'string' AND payload ->> subject <> ''
        AND (SELECT array_agg(key ORDER BY key) FROM jsonb_object_keys(provenance) AS key)
          = ARRAY['acquisition', 'epistemic', 'modelVersion', 'ownerActorId', 'policyVersion', 'sources']
        AND jsonb_typeof(provenance -> 'ownerActorId') = 'string'
        AND provenance ->> 'ownerActorId' = owner_actor_id
        AND jsonb_typeof(provenance -> 'acquisition') = 'string'
        AND provenance ->> 'acquisition' IN (
          'direct-perception', 'testimony', 'teaching', 'demonstration', 'inference',
          'document-tool', 'inherited-policy', 'consolidation'
        )
        AND jsonb_typeof(provenance -> 'epistemic') = 'string'
        AND provenance ->> 'epistemic' IN ('direct', 'hearsay', 'inferred')
        AND jsonb_typeof(provenance -> 'policyVersion') = 'string'
        AND provenance ->> 'policyVersion' <> ''
        AND jsonb_typeof(provenance -> 'modelVersion') = 'string'
        AND provenance ->> 'modelVersion' <> ''
        AND jsonb_array_length(provenance -> 'sources') > 0
        AND NOT EXISTS (
          SELECT 1
            FROM jsonb_array_elements(provenance -> 'sources') AS source(item)
           WHERE NOT CASE
             WHEN jsonb_typeof(item) IS DISTINCT FROM 'object' THEN false
             ELSE coalesce(
               (SELECT array_agg(key ORDER BY key) FROM jsonb_object_keys(item) AS key)
                 = ARRAY['id', 'kind', 'revision']
               AND jsonb_typeof(item -> 'kind') = 'string'
               AND item ->> 'kind' IN ('event', 'perception')
               AND jsonb_typeof(item -> 'id') = 'string' AND item ->> 'id' <> ''
               AND jsonb_typeof(item -> 'revision') = 'number'
               -- A non-negative safe integer (at most 2^53 - 1, sixteen digits).
               AND CASE WHEN (item ->> 'revision') ~ '^(0|[1-9][0-9]{0,15})$'
                     THEN (item ->> 'revision')::bigint <= 9007199254740991
                     ELSE false END,
               false
             )
           END
        )
        FROM (SELECT (SELECT t.subject FROM clockgrove.cognitive_event_types AS t
                       WHERE t.event_type = cognitive_event_payload_valid.event_type) AS subject,
                     payload -> 'provenance' AS provenance) AS parts
    ), false)
  END
$_$;

CREATE FUNCTION clockgrove.check_cognitive_event_type() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  registered integer;
  refused text;
BEGIN
  SELECT t.schema_version INTO registered FROM clockgrove.cognitive_event_types AS t WHERE t.event_type = NEW.event_type;
  refused := CASE
    WHEN registered IS NULL THEN 'cognitive_events_event_type_check'
    WHEN NOT clockgrove.cognitive_event_payload_valid(NEW.event_type, NEW.actor_id, NEW.payload) THEN 'cognitive_events_provenance'
    WHEN NEW.schema_version <> registered THEN 'cognitive_events_schema_version_check'
  END;
  IF refused IS NOT NULL THEN
    RAISE EXCEPTION 'new row for relation "cognitive_events" violates check constraint "%"', refused
      USING ERRCODE = 'check_violation', SCHEMA = 'clockgrove', TABLE = 'cognitive_events', CONSTRAINT = refused;
  END IF;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION clockgrove.check_cognitive_event_type() FROM PUBLIC;
CREATE TRIGGER cognitive_events_type AFTER INSERT OR UPDATE ON clockgrove.cognitive_events
    FOR EACH ROW EXECUTE FUNCTION clockgrove.check_cognitive_event_type();
