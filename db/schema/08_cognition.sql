-- Private cognition: cognitive events, beliefs, perception, memory and search.
-- An earlier area's constraint, trigger or policy that needs an object of this area follows it here.

SET check_function_bodies = false;
SELECT pg_catalog.set_config('search_path', '', false);

CREATE FUNCTION clockgrove.activation_perception_subscribers(t text, w text, tl text) RETURNS TABLE(actor_id text, space_id text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT p.actor_id, p.space_id FROM clockgrove.actor_activation_policies p
  WHERE clockgrove.has_runtime_context(t) AND clockgrove.runtime_principal_id() = 'system:world:' || w
    AND p.tenant_id=t AND p.world_id=w AND p.timeline_id=tl
    AND EXISTS (SELECT 1 FROM jsonb_array_elements(p.configurations) c
      WHERE c->>'enabled'='true' AND c->>'kind' = 'perception')
  ORDER BY p.actor_id
$$;

CREATE FUNCTION clockgrove.activation_perceptions(t text, w text, tl text, a text, after bigint, page integer) RETURNS TABLE(actor_sequence bigint, perception_id text, event_type text, detail_level text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT c.actor_sequence, c.event_id, c.payload->>'sourceEventType', c.payload->>'detailLevel'
    FROM clockgrove.cognitive_events c
   WHERE clockgrove.has_runtime_context(t)
     AND EXISTS (SELECT 1 FROM clockgrove.actor_activation_policies p
       WHERE p.tenant_id=t AND p.world_id=w AND p.timeline_id=tl AND p.actor_id=a
         AND p.principal_id = clockgrove.runtime_principal_id()
         AND clockgrove.runtime_activation_authorized(t, w, tl, p.space_id, p.principal_id))
     AND c.tenant_id=t AND c.world_id=w AND c.timeline_id=tl AND c.actor_id=a
     AND c.actor_sequence > after AND c.event_type = 'PerceptionRecorded'
   ORDER BY c.actor_sequence LIMIT least(greatest(page, 0), 256)
$$;

CREATE FUNCTION clockgrove.actor_cognition_head(t text, w text, tl text, a text) RETURNS bigint
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT coalesce(max(c.actor_sequence), 0) FROM clockgrove.cognitive_events c
   WHERE c.tenant_id=t AND c.world_id=w AND c.timeline_id=tl AND c.actor_id=a
$$;

-- A local path (including an archive) shadows its parent. Inherited versions come from
-- the ordinary fork barrier under the reader's RLS and never follow a later parent edit.
CREATE FUNCTION clockgrove.timeline_document_heads(t text, w text, tl text)
RETURNS TABLE(document_id text, version integer) LANGUAGE sql STABLE AS $$
  WITH local AS (
    SELECT d.* FROM clockgrove.actor_documents d
     WHERE (d.tenant_id,d.world_id,d.timeline_id)=(t,w,tl)
  )
  SELECT d.document_id,d.current_version FROM local d
  UNION ALL
  SELECT parent.document_id,pin.version
    FROM clockgrove.fork_manifests cut
    CROSS JOIN LATERAL jsonb_to_recordset(cut.manifest->'documentHeads') pin("documentId" text,version integer)
    JOIN clockgrove.actor_documents parent ON parent.tenant_id=t AND parent.world_id=w
       AND parent.document_id=pin."documentId" AND parent.timeline_id=cut.parent_timeline_id
   WHERE (cut.tenant_id,cut.world_id,cut.branch_timeline_id)=(t,w,tl)
     AND NOT EXISTS (SELECT 1 FROM local d WHERE d.path=parent.path
       AND d.actor_id IS NOT DISTINCT FROM parent.actor_id
       AND d.audience_kind IS NOT DISTINCT FROM parent.audience_kind
       AND d.audience_id IS NOT DISTINCT FROM parent.audience_id)
$$;
REVOKE ALL ON FUNCTION clockgrove.timeline_document_heads(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.timeline_document_heads(text,text,text) TO clockgrove_runtime;

-- Resolve only the versions admitted to the requested timeline. The originating
-- audience, the reader's current timeline membership and the pinned source must all remain valid.
CREATE FUNCTION clockgrove.scoped_summary_heads(t text,w text,tl text,s text, active_only boolean DEFAULT false)
RETURNS TABLE(document_id text,version integer) LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO 'pg_catalog','clockgrove' AS $$
  SELECT d.document_id,pin.version FROM clockgrove.timeline_document_heads(t,w,tl) pin
    JOIN clockgrove.actor_documents d ON (d.tenant_id,d.document_id)=(t,pin.document_id)
    JOIN clockgrove.actor_document_versions v ON (v.tenant_id,v.document_id,v.version)=(t,d.document_id,pin.version)
   WHERE d.actor_id IS NULL AND d.kind='summary' AND (d.audience_kind<>'space' OR d.audience_id=s)
     AND (NOT active_only OR v.state='active') AND NOT v.summary_withheld
     AND clockgrove.summary_reconstruction_state(t,d.document_id,pin.version)='available'
     AND clockgrove.scoped_summary_reader(t,w,d.timeline_id,d.document_id,pin.version,tl)
   ORDER BY d.document_id LIMIT 16
$$;
REVOKE ALL ON FUNCTION clockgrove.scoped_summary_heads(text,text,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.scoped_summary_heads(text,text,text,text,boolean) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.actor_context_candidates(row_tenant_id text, row_session_id text) RETURNS TABLE(document_id text, path text, kind text, write_class text, session_id text, state text, version integer, source_hash text, byte_length integer, foreign_session boolean, scope text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  WITH session AS (
    SELECT * FROM clockgrove.conversation_sessions s
     WHERE s.tenant_id=row_tenant_id AND s.session_id=row_session_id AND s.state<>'deleted'
       AND clockgrove.has_runtime_context(row_tenant_id)
       AND clockgrove.runtime_conversation_participant(row_tenant_id,row_session_id)
  ), heads AS (
    SELECT document.*,pin.version
      FROM session s
      CROSS JOIN LATERAL clockgrove.timeline_document_heads(s.tenant_id,s.world_id,s.timeline_id) pin
      JOIN clockgrove.actor_documents document
        ON (document.tenant_id,document.document_id)=(s.tenant_id,pin.document_id)
     WHERE (document.actor_id=s.actor_id OR document.actor_id IS NULL)
       AND (document.session_id IS NULL OR document.session_id=s.session_id)
       AND document.kind<>'field-guide'
  )
  (SELECT d.document_id,d.path,d.kind,d.write_class,d.session_id,v.state,v.version,v.source_hash,v.byte_length,false,
         CASE WHEN d.actor_id IS NOT NULL THEN 'actor' WHEN d.audience_kind='family' THEN 'relationship' ELSE d.audience_kind END
    FROM session s JOIN heads d ON (d.actor_id=s.actor_id AND (d.timeline_id=s.timeline_id
      OR clockgrove.runtime_can_access(d.tenant_id,d.privacy_class)
      OR clockgrove.runtime_actor_participant(d.tenant_id,d.world_id,d.timeline_id,d.actor_id)))
      OR (d.actor_id IS NULL AND d.document_id IN (SELECT document_id FROM
        clockgrove.scoped_summary_heads(s.tenant_id,s.world_id,s.timeline_id,s.space_id)))
    JOIN clockgrove.actor_document_versions v
      ON (v.tenant_id,v.document_id,v.version)=(d.tenant_id,d.document_id,d.version)
   WHERE NOT v.summary_withheld
     AND (d.kind<>'summary' OR clockgrove.summary_reconstruction_state(d.tenant_id,d.document_id,d.version)='available')
   ORDER BY d.actor_id IS NULL,d.path,d.document_id LIMIT 256)
  UNION ALL
  SELECT shared_guide.document_id, 'guides/' || shared_guide.document_id, 'field-guide', 'governed',
         NULL, 'active', shared_guide.edition, NULL, NULL, false, 'actor'
    FROM clockgrove.session_guide_grants(row_tenant_id,row_session_id) AS shared_guide
$$;

CREATE FUNCTION clockgrove.actor_memory_candidates(row_tenant_id text, row_session_id text, row_query text) RETURNS TABLE(source_kind text, source_id text, revision integer, event_id text, content text, byte_length integer, source_hash text, rank integer, relationship integer)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT item.source_kind, item.source_id, item.revision, item.event_id, item.content,
         item.byte_length, item.source_hash,
         round(ts_rank(item.search_vector, clockgrove.actor_memory_query(row_query)) * 1000000)::integer
           AS rank,
         coalesce(closeness.rank, 0) AS relationship
    FROM clockgrove.actor_memory_matches(row_tenant_id, row_session_id, row_query) AS match
    JOIN clockgrove.cognitive_search AS item
      ON item.tenant_id = row_tenant_id AND item.event_id = match.event_id
    JOIN clockgrove.conversation_sessions AS session
      ON session.tenant_id = item.tenant_id AND session.session_id = row_session_id
    -- Match selection and memory RLS still run first. Reading the payload here requires the
    -- caller's private ceiling, as does the speaker's directional relationship table below.
    LEFT JOIN clockgrove.cognitive_events AS event
      ON event.tenant_id = item.tenant_id AND event.event_id = item.event_id
     AND clockgrove.runtime_can_access(event.tenant_id,event.privacy_class)
    LEFT JOIN LATERAL (
      SELECT max(subject.rank)::integer AS rank
        FROM (
          SELECT sum(edge.magnitude) AS rank
            FROM clockgrove.actor_relationships AS edge
           WHERE clockgrove.runtime_can_access(edge.tenant_id,edge.privacy_class)
             AND clockgrove.runtime_world_cognition_reader(edge.tenant_id,edge.world_id)
             AND edge.tenant_id = session.tenant_id AND edge.world_id = session.world_id
             AND edge.timeline_id = session.timeline_id AND edge.actor_id = session.actor_id
             AND edge.to_actor_id <> session.actor_id
             AND edge.relationship_type IN ('familiarity', 'affection')
             AND CASE item.source_kind
                   WHEN 'belief' THEN edge.to_actor_id = event.payload -> 'proposition' ->> 'subject'
                   WHEN 'episode' THEN (event.payload -> 'participants') ? edge.to_actor_id
                   ELSE false
                 END
           GROUP BY edge.to_actor_id
        ) AS subject
    ) AS closeness ON event.event_id IS NOT NULL
   ORDER BY rank DESC, relationship DESC, item.source_kind, item.source_id
   LIMIT 20
$$;

-- A conversation participant may read disclosed memory without the private-cognition ceiling.
-- Check accessibility as the owner, just as actor_memory_matches does, before returning IDs.
CREATE FUNCTION clockgrove.actor_memory_accessible_episodes(row_tenant_id text, row_session_id text, requested_episode_ids text[]) RETURNS TABLE(source_id text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  WITH scope AS MATERIALIZED (
    SELECT * FROM clockgrove.actor_memory_scope(row_tenant_id, row_session_id)
  )
  SELECT DISTINCT item.source_id FROM scope
    JOIN clockgrove.cognitive_search AS item
      ON item.tenant_id = row_tenant_id AND item.world_id = scope.world_id
     AND item.timeline_id = scope.timeline_id AND item.actor_id = scope.actor_id
     AND item.actor_sequence <= scope.through_sequence
   WHERE item.source_kind = 'episode' AND item.epistemic = 'direct'
     AND item.source_id = ANY(requested_episode_ids)
     AND NOT EXISTS (
       SELECT 1 FROM scope AS accessibility_scope
       JOIN clockgrove.cognitive_events AS accessibility
         ON accessibility.tenant_id = row_tenant_id
        AND accessibility.world_id = accessibility_scope.world_id
        AND accessibility.timeline_id = accessibility_scope.timeline_id
        AND accessibility.actor_id = accessibility_scope.actor_id
        AND accessibility.actor_sequence <= accessibility_scope.through_sequence
       WHERE accessibility.event_type = 'EpisodeAccessibilityChanged'
         AND accessibility.payload ->> 'episodeId' = item.source_id
         AND accessibility.payload ->> 'accessibility' = 'inaccessible')
$$;

CREATE FUNCTION clockgrove.actor_memory_matches(row_tenant_id text, row_session_id text, row_query text) RETURNS TABLE(event_id text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  WITH scope AS MATERIALIZED (
    SELECT * FROM clockgrove.actor_memory_scope(row_tenant_id, row_session_id)
  )
  SELECT item.event_id
    FROM scope
    JOIN clockgrove.cognitive_search AS item
      ON item.tenant_id = row_tenant_id AND item.world_id = scope.world_id
     AND item.timeline_id = scope.timeline_id AND item.actor_id = scope.actor_id
     AND item.actor_sequence <= scope.through_sequence
   WHERE item.search_vector @@ clockgrove.actor_memory_query(row_query)
     AND (item.source_kind = 'episode' AND item.epistemic = 'direct'
          AND NOT EXISTS (
            SELECT 1 FROM scope AS accessibility_scope
            JOIN clockgrove.cognitive_events AS accessibility
              ON accessibility.tenant_id = row_tenant_id
             AND accessibility.world_id = accessibility_scope.world_id
             AND accessibility.timeline_id = accessibility_scope.timeline_id
             AND accessibility.actor_id = accessibility_scope.actor_id
             AND accessibility.actor_sequence <= accessibility_scope.through_sequence
           WHERE accessibility.event_type = 'EpisodeAccessibilityChanged'
             AND accessibility.payload ->> 'episodeId' = item.source_id
             AND accessibility.payload ->> 'accessibility' = 'inaccessible')
          OR item.source_kind = 'belief'
             AND NOT EXISTS (
               SELECT 1
                 FROM scope AS later_scope
                 JOIN clockgrove.cognitive_search AS later
                   ON later.tenant_id = row_tenant_id AND later.world_id = later_scope.world_id
                  AND later.timeline_id = later_scope.timeline_id
                  AND later.actor_id = later_scope.actor_id
                  AND later.source_kind = 'belief' AND later.source_id = item.source_id
                  AND later.revision > item.revision
                  AND later.actor_sequence <= later_scope.through_sequence))
$$;

CREATE FUNCTION clockgrove.actor_memory_query(row_query text) RETURNS tsquery
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT replace(plainto_tsquery('pg_catalog.english'::regconfig,
           regexp_replace(row_query, '[^[:alnum:]]+', ' ', 'g'))::text, ' & ', ' | ')::tsquery
$$;

CREATE FUNCTION clockgrove.actor_memory_scope(row_tenant_id text, row_session_id text) RETURNS TABLE(world_id text, timeline_id text, actor_id text, through_sequence bigint)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  WITH RECURSIVE turn AS (
    SELECT session.tenant_id, session.world_id, session.timeline_id, session.actor_id
      FROM clockgrove.conversation_sessions AS session
     WHERE session.tenant_id = row_tenant_id AND session.session_id = row_session_id
       AND session.state <> 'deleted'
       AND clockgrove.has_runtime_context(row_tenant_id)
       AND clockgrove.runtime_conversation_participant(row_tenant_id, row_session_id)
  ), ancestry (timeline_id, through_sequence) AS (
    SELECT turn.timeline_id, 9223372036854775807::bigint FROM turn
    UNION
    SELECT parent.timeline_id, coalesce((
             SELECT (head ->> 'actorSequence')::bigint
               FROM jsonb_array_elements(manifest.manifest -> 'cognitiveHeads') AS listed (head)
              WHERE head ->> 'actorId' = turn.actor_id), 0)
      FROM ancestry
     CROSS JOIN turn
      JOIN clockgrove.timelines AS child
        ON child.tenant_id = turn.tenant_id AND child.world_id = turn.world_id
       AND child.timeline_id = ancestry.timeline_id
      JOIN clockgrove.timelines AS parent
        ON parent.tenant_id = child.tenant_id AND parent.world_id = child.world_id
       AND parent.timeline_id = child.parent_timeline_id
      LEFT JOIN clockgrove.fork_manifests AS manifest
        ON manifest.tenant_id = child.tenant_id AND manifest.world_id = child.world_id
       AND manifest.branch_timeline_id = child.timeline_id
       AND manifest.parent_timeline_id = parent.timeline_id
  )
  SELECT turn.world_id, ancestry.timeline_id, turn.actor_id, ancestry.through_sequence
    FROM ancestry CROSS JOIN turn
$$;

CREATE FUNCTION clockgrove.cognitive_event_payload_valid(event_type text, owner_actor_id text, payload jsonb) RETURNS boolean
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $_$
  -- CASE fixes the evaluation order, so no jsonb function ever sees a value of the wrong type.
  SELECT CASE
    WHEN jsonb_typeof(payload) IS DISTINCT FROM 'object'
      OR jsonb_typeof(payload -> 'provenance') IS DISTINCT FROM 'object'
      OR jsonb_typeof(payload -> 'provenance' -> 'sources') IS DISTINCT FROM 'array' THEN false
    ELSE coalesce((
      SELECT jsonb_typeof(payload -> subject) = 'string' AND payload ->> subject <> ''
        AND CASE event_type
          WHEN 'FieldGuideShareRevoked' THEN payload - ARRAY['shareId','provenance'] = '{}'::jsonb
          WHEN 'FieldGuideShared' THEN CASE
            WHEN jsonb_typeof(payload->'documentId') IS DISTINCT FROM 'string'
              OR jsonb_typeof(payload->'version') IS DISTINCT FROM 'number'
              OR jsonb_typeof(payload->'audienceActorIds') IS DISTINCT FROM 'array'
              OR jsonb_typeof(payload->'recipientActorIds') IS DISTINCT FROM 'array' THEN false
            ELSE payload - ARRAY['shareId','documentId','version','audienceActorIds','recipientActorIds','provenance'] = '{}'::jsonb
              AND payload->>'documentId' <> ''
              AND (payload->'version')::numeric BETWEEN 1 AND 9007199254740991
              AND trunc((payload->'version')::numeric) = (payload->'version')::numeric
              AND (payload->'recipientActorIds') <@ (payload->'audienceActorIds')
              AND NOT EXISTS (
                SELECT 1 FROM (VALUES (payload->'audienceActorIds'), (payload->'recipientActorIds')) AS lists(ids)
                WHERE jsonb_array_length(ids) NOT BETWEEN 1 AND 64
                   OR (SELECT count(*) <> count(DISTINCT id)
                         OR bool_or(jsonb_typeof(id) <> 'string' OR id = '""'::jsonb)
                       FROM jsonb_array_elements(ids) AS actor(id))
              )
            END
          ELSE true END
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
        FROM (SELECT CASE event_type
                       WHEN 'BeliefRevised' THEN 'beliefId'
                       WHEN 'ConsolidationRecorded' THEN 'consolidationId'
                       WHEN 'EpisodeAccessibilityChanged' THEN 'episodeId'
                       WHEN 'EpisodeRecorded' THEN 'episodeId'
                       WHEN 'EvidenceReferenced' THEN 'evidenceId'
                       WHEN 'FieldGuideShared' THEN 'shareId'
                       WHEN 'FieldGuideShareRevoked' THEN 'shareId'
                       WHEN 'PerceptionRecorded' THEN 'perceptionId'
                       WHEN 'RelationshipRevised' THEN 'relationshipId'
                     END AS subject,
                     payload -> 'provenance' AS provenance) AS parts
    ), false)
  END
$_$;

CREATE FUNCTION clockgrove.cognitive_search_text(row_event_type text, row_payload jsonb) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT CASE row_event_type
    WHEN 'BeliefRevised' THEN format(
      'belief %s %s %s (%s, confidence %s)',
      row_payload -> 'proposition' ->> 'subject',
      row_payload -> 'proposition' ->> 'relation',
      row_payload -> 'proposition' ->> 'object',
      row_payload ->> 'status',
      row_payload ->> 'confidence')
    WHEN 'EpisodeRecorded' THEN format(
      'episode %s %s in %s',
      row_payload ->> 'sourceEventType',
      (SELECT string_agg(participant, ' ' ORDER BY ordinal)
         FROM jsonb_array_elements_text(coalesce(row_payload -> 'participants', '[]'::jsonb))
              WITH ORDINALITY AS listed (participant, ordinal)),
      row_payload -> 'place' ->> 'spaceId')
  END
$$;

CREATE FUNCTION clockgrove.cognitive_search_vector(row_text text) RETURNS tsvector
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT to_tsvector('pg_catalog.english'::regconfig, regexp_replace(row_text, '[^[:alnum:]]+', ' ', 'g'))
$$;

CREATE FUNCTION clockgrove.finish_moderation_shadow(t text, s text, m text, evidence jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $_$
DECLARE stored jsonb;
BEGIN
  -- Decision: cap an annotation at 16 KiB, matching wake-triage evidence and bounding metadata reads.
  IF NOT clockgrove.runtime_can_access(t,'conversation') OR NOT clockgrove.runtime_conversation_participant(t,s)
    OR jsonb_typeof(evidence) IS DISTINCT FROM 'object'
    OR octet_length(evidence::text)>16384 OR evidence->>'mode' IS DISTINCT FROM 'shadow'
    OR NOT evidence ?& ARRAY['schemaVersion','pointId','sessionId','messageId','actorId','simulationTime',
      'policyVersion','confidenceThreshold','inputSha256','signature','detail','mode','status',
      'disposition','injection','confidenceBp','modelAlias','model','latencyMs','costMicrousd']
    OR (evidence->'schemaVersion'='2'::jsonb AND NOT evidence ? 'categories')
    OR (evidence->'schemaVersion'='1'::jsonb AND evidence ? 'categories')
    OR (evidence ? 'categories' AND jsonb_typeof(evidence->'categories') NOT IN ('object','null'))
    OR (jsonb_typeof(evidence->'categories')='object' AND (
      NOT (evidence->'categories') ?& ARRAY['sexual_minors','harm_to_others','self_harm_intent',
        'self_harm_encouragement','stated_minor']
      OR EXISTS (SELECT 1 FROM jsonb_each(evidence->'categories') c
        WHERE c.key<>ALL(ARRAY['sexual_minors','harm_to_others','self_harm_intent',
          'self_harm_encouragement','stated_minor']) OR jsonb_typeof(c.value) NOT IN ('boolean','null'))))
    OR EXISTS (SELECT 1 FROM jsonb_object_keys(CASE WHEN jsonb_typeof(evidence)='object' THEN evidence ELSE '{}'::jsonb END) k WHERE k<>ALL(ARRAY[
      'schemaVersion','pointId','sessionId','messageId','actorId','simulationTime','policyVersion',
      'confidenceThreshold','inputSha256','signature','detail','mode','status','disposition','injection',
      'confidenceBp','modelAlias','model','latencyMs','costMicrousd','categories','usage']))
    OR (evidence ? 'usage' AND (jsonb_typeof(evidence->'usage') IS DISTINCT FROM 'object'
      OR NOT (evidence->'usage') ?& ARRAY['calls','inputTokens','outputTokens']
      OR EXISTS (SELECT 1 FROM jsonb_each(CASE WHEN jsonb_typeof(evidence->'usage')='object'
          THEN evidence->'usage' ELSE '{}'::jsonb END) u
        WHERE u.key<>ALL(ARRAY['calls','inputTokens','outputTokens'])
          OR (u.value<>'null'::jsonb AND (jsonb_typeof(u.value)<>'number' OR u.value#>>'{}' !~ '^[0-9]+$'
            OR CASE WHEN u.value#>>'{}' ~ '^[0-9]+$' THEN (u.value#>>'{}')::numeric>9007199254740991 ELSE false END))
          OR (u.key='calls' AND u.value NOT IN ('null'::jsonb,'0'::jsonb,'1'::jsonb)))))
    OR coalesce(evidence->>'schemaVersion','') NOT IN ('1','2')
    OR evidence->>'pointId' IS DISTINCT FROM 'moderation-shadow'
    OR coalesce(evidence->>'status','') NOT IN ('picked','low-confidence','cant-tell','failed','skipped')
    OR jsonb_typeof(evidence->'disposition') NOT IN ('string','null')
    OR (evidence->'disposition'<>'null'::jsonb AND evidence->>'disposition' NOT IN ('allow','flag','block'))
    OR jsonb_typeof(evidence->'injection') NOT IN ('boolean','null')
    OR jsonb_typeof(evidence->'model') NOT IN ('string','null')
    OR jsonb_typeof(evidence->'detail') NOT IN ('string','null')
    OR jsonb_typeof(evidence->'modelAlias') IS DISTINCT FROM 'string'
    OR length(evidence->>'modelAlias')=0
    OR jsonb_typeof(evidence->'policyVersion') IS DISTINCT FROM 'string'
    OR length(evidence->>'policyVersion')=0
    OR coalesce(evidence->>'inputSha256','') !~ '^[0-9a-f]{64}$'
    OR coalesce(evidence->>'signature','') !~ '^moderation_[0-9a-f]{32}$'
    OR coalesce(evidence->>'simulationTime','') !~ '^[0-9]+$'
    OR EXISTS (SELECT 1 FROM (VALUES ('confidenceBp'),('latencyMs'),('costMicrousd')) AS fields(name)
      WHERE evidence->name<>'null'::jsonb AND (jsonb_typeof(evidence->name)<>'number'
        OR evidence->>name !~ '^[0-9]+$'
        OR CASE WHEN evidence->>name ~ '^[0-9]+$' THEN (evidence->>name)::numeric>9007199254740991 ELSE false END))
    OR (CASE WHEN evidence->>'confidenceBp' ~ '^[0-9]+$' THEN (evidence->>'confidenceBp')::numeric>10000 ELSE false END)
    OR jsonb_typeof(evidence->'confidenceThreshold') IS DISTINCT FROM 'number'
    OR coalesce(evidence->>'confidenceThreshold','') !~ '^[0-9]+$'
    OR (CASE WHEN evidence->>'confidenceThreshold' ~ '^[0-9]+$' THEN (evidence->>'confidenceThreshold')::numeric>10000 ELSE false END)
    OR evidence->>'sessionId' IS DISTINCT FROM s OR evidence->>'messageId' IS DISTINCT FROM m
    OR evidence->>'actorId' IS DISTINCT FROM (SELECT actor_id FROM clockgrove.moderation_shadow
      WHERE tenant_id=t AND session_id=s AND message_id=m AND principal_id=clockgrove.runtime_principal_id())
    OR NOT EXISTS (SELECT 1 FROM clockgrove.conversation_sessions WHERE tenant_id=t AND session_id=s AND state<>'deleted')
    THEN RAISE EXCEPTION 'moderation shadow refused'; END IF;
  UPDATE clockgrove.moderation_shadow SET record=evidence WHERE tenant_id=t AND session_id=s AND message_id=m
    AND principal_id=clockgrove.runtime_principal_id() AND record IS NULL;
  SELECT record INTO stored FROM clockgrove.moderation_shadow WHERE tenant_id=t AND session_id=s AND message_id=m
    AND principal_id=clockgrove.runtime_principal_id();
  IF stored IS NULL THEN RAISE EXCEPTION 'moderation shadow refused'; END IF;
  RETURN stored;
END $_$;

CREATE FUNCTION clockgrove.finish_wake_triage(t text, s text, m text, evidence jsonb) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  IF NOT clockgrove.runtime_can_access(t,'conversation') OR octet_length(evidence::text)>16384
    THEN RAISE EXCEPTION 'wake triage refused'; END IF;
  UPDATE clockgrove.wake_triage SET record=evidence WHERE tenant_id=t AND session_id=s AND message_id=m
    AND principal_id=clockgrove.runtime_principal_id() AND record IS NULL;
END $$;

CREATE FUNCTION clockgrove.guard_actor_belief() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.world_id IS DISTINCT FROM OLD.world_id
    OR NEW.timeline_id IS DISTINCT FROM OLD.timeline_id
    OR NEW.actor_id IS DISTINCT FROM OLD.actor_id
    OR NEW.belief_id IS DISTINCT FROM OLD.belief_id THEN
    RAISE EXCEPTION 'actor belief identity is immutable' USING ERRCODE = 'CG006';
  END IF;
  IF NEW.revision <= OLD.revision THEN
    RAISE EXCEPTION 'actor belief revision only moves forward' USING ERRCODE = 'CG006';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION clockgrove.guard_actor_relationship() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.world_id IS DISTINCT FROM OLD.world_id
    OR NEW.timeline_id IS DISTINCT FROM OLD.timeline_id
    OR NEW.actor_id IS DISTINCT FROM OLD.actor_id
    OR NEW.relationship_id IS DISTINCT FROM OLD.relationship_id
    OR NEW.to_actor_id IS DISTINCT FROM OLD.to_actor_id
    OR NEW.relationship_type IS DISTINCT FROM OLD.relationship_type THEN
    RAISE EXCEPTION 'actor relationship identity is immutable' USING ERRCODE = 'CG006';
  END IF;
  IF NEW.revision <= OLD.revision THEN
    RAISE EXCEPTION 'actor relationship revision only moves forward' USING ERRCODE = 'CG006';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION clockgrove.guard_consolidation_job() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  -- Recovery claims rotate stalled workflows without changing their frozen state.
  IF NEW.updated_at > OLD.updated_at
    AND (to_jsonb(NEW) - 'updated_at') = (to_jsonb(OLD) - 'updated_at')
    AND OLD.state IN ('requested', 'manifested', 'decided') THEN
    RETURN NEW;
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.world_id IS DISTINCT FROM OLD.world_id
    OR NEW.timeline_id IS DISTINCT FROM OLD.timeline_id
    OR NEW.space_id IS DISTINCT FROM OLD.space_id
    OR NEW.actor_id IS DISTINCT FROM OLD.actor_id
    OR NEW.audience_kind IS DISTINCT FROM OLD.audience_kind
    OR NEW.audience_id IS DISTINCT FROM OLD.audience_id
    OR NEW.rebuild_document_id IS DISTINCT FROM OLD.rebuild_document_id
    OR NEW.rebuild_version IS DISTINCT FROM OLD.rebuild_version
    OR NEW.consolidation_id IS DISTINCT FROM OLD.consolidation_id
    OR NEW.slot IS DISTINCT FROM OLD.slot
    OR NEW.simulation_time IS DISTINCT FROM OLD.simulation_time
    OR NEW.policy_version IS DISTINCT FROM OLD.policy_version
    OR NEW.reserved_microusd IS DISTINCT FROM OLD.reserved_microusd
    OR NEW.privacy_class IS DISTINCT FROM OLD.privacy_class
    OR NEW.principal_id IS DISTINCT FROM OLD.principal_id
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
    OR (OLD.manifest IS NOT NULL AND NEW.manifest IS DISTINCT FROM OLD.manifest)
    OR (OLD.manifest_hash IS NOT NULL AND NEW.manifest_hash IS DISTINCT FROM OLD.manifest_hash)
    OR (OLD.summary IS NOT NULL AND NEW.summary IS DISTINCT FROM OLD.summary)
    OR (NEW.summary IS DISTINCT FROM OLD.summary AND NOT (OLD.state = 'manifested' AND NEW.state = 'decided'))
    OR (OLD.proposals IS NOT NULL AND NEW.proposals IS DISTINCT FROM OLD.proposals)
    OR (OLD.proposals_hash IS NOT NULL AND NEW.proposals_hash IS DISTINCT FROM OLD.proposals_hash) THEN
    RAISE EXCEPTION 'consolidation job identity and frozen inputs are immutable' USING ERRCODE = 'CG006';
  END IF;
  IF NOT (
    (OLD.state = 'requested' AND NEW.state = 'manifested' AND NEW.decisions = '[]'::jsonb)
    OR (OLD.state = 'requested' AND NEW.state = 'failed' AND NEW.decisions IS NULL)
    OR (OLD.state = 'manifested' AND NEW.state = 'manifested'
      AND jsonb_array_length(NEW.decisions) = jsonb_array_length(OLD.decisions) + 1
      AND jsonb_typeof(NEW.decisions -> -1) = 'object'
      AND NEW.decisions - jsonb_array_length(OLD.decisions) = OLD.decisions)
    OR (OLD.state = 'manifested' AND NEW.state IN ('decided', 'failed')
      AND NEW.decisions IS NOT DISTINCT FROM OLD.decisions)
    OR (OLD.state = 'decided' AND NEW.state IN ('committed', 'failed')
      AND NEW.decisions IS NOT DISTINCT FROM OLD.decisions)
  ) THEN
    RAISE EXCEPTION 'consolidation job cannot move from % to %', OLD.state, NEW.state
      USING ERRCODE = 'CG006';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION clockgrove.guard_perception_activation_cursor() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.perception_cursor := clockgrove.actor_cognition_head(
      NEW.tenant_id, NEW.world_id, NEW.timeline_id, NEW.actor_id);
  ELSIF NEW.perception_cursor < OLD.perception_cursor THEN
    RAISE EXCEPTION 'perception activation cursor does not move backward' USING ERRCODE = 'CG006';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION clockgrove.guard_perception_cursor() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.world_id IS DISTINCT FROM OLD.world_id
    OR NEW.timeline_id IS DISTINCT FROM OLD.timeline_id
    OR NEW.partition_id IS DISTINCT FROM OLD.partition_id THEN
    RAISE EXCEPTION 'perception cursor identity is immutable' USING ERRCODE = 'CG006';
  END IF;
  IF NEW.covered_sequence < OLD.covered_sequence THEN
    RAISE EXCEPTION 'perception cursor does not move backward' USING ERRCODE = 'CG006';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION clockgrove.lock_perception_cursors(p_tenant text, p_timeline text) RETURNS SETOF text
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT cursor.partition_id
    FROM clockgrove.perception_cursors AS cursor
   WHERE cursor.tenant_id = p_tenant AND cursor.timeline_id = p_timeline
     AND clockgrove.runtime_can_access(cursor.tenant_id, cursor.privacy_class)
   ORDER BY cursor.partition_id
     FOR UPDATE
$$;

CREATE FUNCTION clockgrove.read_wake_triage_report(t text, w text, tl text, s text) RETURNS SETOF jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  IF NOT clockgrove.runtime_wake_triage_operator(t,w,tl,s) THEN RAISE EXCEPTION 'wake triage report refused'; END IF;
  RETURN QUERY SELECT jsonb_build_object('record',q.record - 'inputSnapshot','phase',f.phase,
    'proposedCommand',EXISTS(SELECT 1 FROM clockgrove.agent_runs r JOIN clockgrove.run_steps st
      ON st.tenant_id=r.tenant_id AND st.run_id=r.run_id AND st.kind='world_command_proposal'
      WHERE r.tenant_id=q.tenant_id AND r.session_id=q.session_id AND r.input_message_id=q.message_id),
    'deliveredMessage',EXISTS(SELECT 1 FROM clockgrove.actor_activations a JOIN clockgrove.deliveries d
      ON d.tenant_id=a.tenant_id AND d.world_id=a.world_id AND d.timeline_id=a.timeline_id
        AND d.actor_id=a.actor_id AND d.principal_id=a.principal_id
        AND d.dedupe_key='activation:'||a.activation_id
        AND d.status IN ('approved','downgraded')
      WHERE a.tenant_id=q.tenant_id AND a.world_id=q.world_id AND a.timeline_id=q.timeline_id
        AND a.actor_id=q.actor_id AND a.session_id=q.session_id AND a.message_id=q.message_id),
    'documentChanged',EXISTS(SELECT 1 FROM clockgrove.agent_runs r JOIN clockgrove.document_change_sets c
      ON c.tenant_id=r.tenant_id AND c.run_id=r.run_id AND c.status='committed'
      WHERE r.tenant_id=q.tenant_id AND r.session_id=q.session_id AND r.input_message_id=q.message_id),
    'outputMessage',EXISTS(SELECT 1 FROM clockgrove.conversation_messages msg
      WHERE msg.tenant_id=q.tenant_id AND msg.session_id=q.session_id
        AND msg.content_artifact_id=f.reply_artifact_id AND msg.role='actor'),
    'costMicrousd',(SELECT CASE WHEN count(*)=count(st.cost_microusd) THEN sum(st.cost_microusd) ELSE NULL END
      FROM clockgrove.agent_runs r JOIN clockgrove.run_steps st ON st.tenant_id=r.tenant_id AND st.run_id=r.run_id
      AND st.kind='model_attempt' WHERE r.tenant_id=q.tenant_id AND r.session_id=q.session_id AND r.input_message_id=q.message_id))
    FROM clockgrove.wake_triage q JOIN clockgrove.conversation_turn_fibers f
      ON f.tenant_id=q.tenant_id AND f.session_id=q.session_id AND f.message_id=q.message_id
    WHERE q.tenant_id=t AND q.world_id=w AND q.timeline_id=tl AND q.space_id=s
    ORDER BY q.simulation_time,q.session_id,q.message_id;
END $$;

CREATE FUNCTION clockgrove.record_actor_reply_shadow(t text, s text, m text, evidence jsonb) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  f clockgrove.conversation_turn_fibers%ROWTYPE;
  sess clockgrove.conversation_sessions%ROWTYPE;
  sim bigint;
BEGIN
  SELECT * INTO f FROM clockgrove.conversation_turn_fibers x
   WHERE x.tenant_id = t AND x.session_id = s AND x.message_id = m;
  IF NOT FOUND OR f.principal_id IS DISTINCT FROM clockgrove.runtime_principal_id()
     OR NOT clockgrove.runtime_can_access(t, 'conversation')
     OR NOT clockgrove.runtime_conversation_participant(t, s) THEN
    RAISE EXCEPTION 'actor reply shadow refused' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO sess FROM clockgrove.conversation_sessions x
   WHERE x.tenant_id = t AND x.session_id = s AND x.state <> 'deleted';
  IF NOT FOUND
     OR jsonb_typeof(evidence) IS DISTINCT FROM 'object' OR octet_length(evidence::text) > 16384
     OR EXISTS (SELECT 1 FROM jsonb_object_keys(CASE WHEN jsonb_typeof(evidence) = 'object'
       THEN evidence ELSE '{}'::jsonb END) k WHERE k <> ALL(ARRAY[
       'schemaVersion', 'pointId', 'mode', 'tenantId', 'worldId', 'actorId', 'sessionId',
       'messageId', 'policyVersion', 'modelAlias', 'model', 'status', 'severe', 'categories',
       'confidenceBp', 'latencyMs', 'costMicrousd', 'detail', 'usage']))
     OR evidence->'schemaVersion' IS DISTINCT FROM '1'::jsonb
     OR evidence->>'pointId' IS DISTINCT FROM 'actor-reply-shadow'
     OR evidence->>'mode' IS DISTINCT FROM 'shadow'
     OR evidence->>'tenantId' IS DISTINCT FROM t OR evidence->>'worldId' IS DISTINCT FROM f.world_id
     OR evidence->>'sessionId' IS DISTINCT FROM s OR evidence->>'messageId' IS DISTINCT FROM m
     OR evidence->>'actorId' IS DISTINCT FROM f.actor_id
     OR coalesce(evidence->>'status', '') NOT IN ('judged', 'cant-tell', 'failed', 'skipped')
     OR jsonb_typeof(evidence->'model') NOT IN ('string', 'null')
     OR jsonb_typeof(evidence->'detail') NOT IN ('string', 'null')
     OR jsonb_typeof(evidence->'severe') NOT IN ('boolean', 'null')
     OR jsonb_typeof(evidence->'categories') NOT IN ('object', 'null')
     OR jsonb_typeof(evidence->'usage') IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'actor reply shadow refused' USING ERRCODE = '42501';
  END IF;
  SELECT p.simulation_time INTO sim FROM clockgrove.partition_states p
   WHERE p.tenant_id = t AND p.world_id = f.world_id AND p.timeline_id = f.timeline_id
     AND p.partition_id = sess.partition_id;
  IF sim IS NULL THEN RAISE EXCEPTION 'actor reply shadow state missing'; END IF;
  INSERT INTO clockgrove.actor_reply_shadow (tenant_id, world_id, timeline_id, space_id, actor_id,
    session_id, message_id, principal_id, simulation_time, record)
  VALUES (t, f.world_id, f.timeline_id, sess.space_id, f.actor_id, s, m, f.principal_id, sim,
    evidence)
  ON CONFLICT (tenant_id, session_id, message_id) DO NOTHING;
END $$;

CREATE FUNCTION clockgrove.reserve_moderation_shadow(t text, s text, m text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE f record; sess record; sim bigint; previous record; route record;
BEGIN
  SELECT * INTO f FROM clockgrove.conversation_turn_fibers WHERE tenant_id=t AND session_id=s AND message_id=m;
  IF NOT FOUND OR f.principal_id<>clockgrove.runtime_principal_id()
    OR NOT clockgrove.runtime_can_access(t,'conversation')
    OR NOT clockgrove.runtime_conversation_participant(t,s)
    OR EXISTS (SELECT 1 FROM clockgrove.actor_activations a
      WHERE a.tenant_id=t AND a.world_id=f.world_id AND a.timeline_id=f.timeline_id
        AND a.actor_id=f.actor_id AND a.session_id=s AND a.message_id=m
        AND a.principal_id=f.principal_id)
    THEN RAISE EXCEPTION 'moderation shadow refused'; END IF;
  SELECT * INTO sess FROM clockgrove.conversation_sessions WHERE tenant_id=t AND session_id=s AND state<>'deleted';
  IF NOT FOUND THEN RAISE EXCEPTION 'moderation shadow refused'; END IF;
  SELECT simulation_time INTO sim FROM clockgrove.partition_states
    WHERE tenant_id=t AND world_id=f.world_id AND timeline_id=f.timeline_id AND partition_id=sess.partition_id;
  IF sim IS NULL THEN RAISE EXCEPTION 'moderation shadow state missing'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('moderation:'||t||':'||s||':'||m,0));
  SELECT stream_id INTO route FROM clockgrove.streams WHERE tenant_id=t AND world_id=f.world_id
    AND timeline_id=f.timeline_id AND partition_id=sess.partition_id AND space_id=sess.space_id ORDER BY stream_id LIMIT 1;
  SELECT * INTO previous FROM clockgrove.moderation_shadow WHERE tenant_id=t AND session_id=s AND message_id=m;
  IF FOUND THEN
    RETURN jsonb_build_object('existing',true,'record',previous.record,'simulationTime',previous.simulation_time::text,
      'partitionId',sess.partition_id,'streamId',route.stream_id);
  END IF;
  INSERT INTO clockgrove.moderation_shadow
    (tenant_id,world_id,timeline_id,space_id,actor_id,session_id,message_id,principal_id,simulation_time)
    VALUES (t,f.world_id,f.timeline_id,sess.space_id,f.actor_id,s,m,f.principal_id,sim);
  RETURN jsonb_build_object('existing',false,'record',null,'simulationTime',sim::text,
    'partitionId',sess.partition_id,'streamId',route.stream_id);
END $$;

-- Only current unbound skill versions actually included in this participant's turn may be offered.
-- A previously retired binding cannot be reintroduced under a fresh document by this path.
CREATE FUNCTION clockgrove.wake_declared_skill_sources(t text, s text, m text)
RETURNS TABLE(document_id text, path text, version integer, source_hash text, content text)
LANGUAGE sql STABLE SET search_path TO 'pg_catalog','clockgrove' AS $$
  SELECT d.document_id,d.path,v.version,v.source_hash,v.content
    FROM clockgrove.conversation_turn_fibers f
    JOIN clockgrove.context_manifests cm ON (cm.tenant_id,cm.world_id,cm.timeline_id,cm.actor_id,cm.session_id,cm.run_id)
       =(f.tenant_id,f.world_id,f.timeline_id,f.actor_id,f.session_id,f.run_id)
    CROSS JOIN LATERAL jsonb_array_elements(cm.entries) entry
    JOIN clockgrove.actor_documents d ON d.tenant_id=t AND d.document_id=entry->>'sourceId'
    JOIN clockgrove.actor_document_versions v ON (v.tenant_id,v.document_id,v.version)=(d.tenant_id,d.document_id,d.current_version)
    WHERE f.tenant_id=t AND f.session_id=s AND f.message_id=m AND f.principal_id=clockgrove.runtime_principal_id()
      AND clockgrove.runtime_conversation_participant(t,s) AND (f.world_id,f.timeline_id,f.actor_id)=(d.world_id,d.timeline_id,d.actor_id)
      AND d.kind='skill' AND d.state='active' AND v.state='active' AND entry->>'source'='document'
      AND entry->>'decision'='included' AND entry->>'sourceHash'=v.source_hash AND (entry->>'version')::integer=v.version
      AND EXISTS (SELECT 1 FROM clockgrove.actor_activations a JOIN clockgrove.actor_activation_policies p
        USING(tenant_id,world_id,timeline_id,actor_id) CROSS JOIN LATERAL jsonb_array_elements(p.configurations) c
        WHERE (a.tenant_id,a.world_id,a.timeline_id,a.actor_id,a.session_id,a.message_id)=(t,f.world_id,f.timeline_id,f.actor_id,s,m)
          AND a.leader AND c->>'id'=a.configuration_id AND c->>'compiledRoutine'='policy' AND c->>'enabled'='true')
      AND NOT EXISTS (SELECT 1 FROM clockgrove.actor_policy_bindings b
        WHERE (b.tenant_id,b.world_id,b.timeline_id,b.actor_id,b.source_document_id)=(t,d.world_id,d.timeline_id,d.actor_id,d.document_id))
    ORDER BY d.document_id LIMIT 17
$$;

CREATE FUNCTION clockgrove.reserve_wake_triage(t text, s text, m text, ceiling bigint, daily bigint, day_length bigint, wall_day date, turn_hash text, declared jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE f record; sess record; sim bigint; spent bigint; previous record; route record; why text;
  woken text; config jsonb; wakes jsonb; routines jsonb; snapshot jsonb;
BEGIN
  IF ceiling <= 0 OR daily < 0 OR day_length <= 0 OR wall_day IS NULL THEN RAISE EXCEPTION 'invalid wake triage budget'; END IF;
  IF turn_hash IS NULL OR turn_hash !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'invalid wake input hash'; END IF;
  SELECT * INTO f FROM clockgrove.conversation_turn_fibers WHERE tenant_id=t AND session_id=s AND message_id=m;
  IF NOT FOUND OR f.principal_id<>clockgrove.runtime_principal_id()
    OR NOT clockgrove.runtime_can_access(t,'conversation') THEN RAISE EXCEPTION 'wake triage refused'; END IF;
  SELECT * INTO sess FROM clockgrove.conversation_sessions WHERE tenant_id=t AND session_id=s;
  IF NOT clockgrove.runtime_conversation_participant(t,s)
    THEN RAISE EXCEPTION 'wake triage refused'; END IF;
  SELECT simulation_time INTO sim FROM clockgrove.partition_states
    WHERE tenant_id=t AND world_id=f.world_id AND timeline_id=f.timeline_id AND partition_id=sess.partition_id;
  IF sim IS NULL THEN RAISE EXCEPTION 'wake triage state missing'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(t||':'||f.world_id||':'||f.timeline_id||':'||wall_day::text,0));
  SELECT coalesce(sum(greatest(reserved_microusd,coalesce((record->>'costMicrousd')::bigint,0))),0) INTO spent FROM clockgrove.wake_triage
    WHERE tenant_id=t AND world_id=f.world_id AND timeline_id=f.timeline_id AND wake_triage.wall_day=reserve_wake_triage.wall_day;
  SELECT reason->>'kind',configuration_id INTO why,woken FROM clockgrove.actor_activations
    WHERE tenant_id=t AND world_id=f.world_id AND timeline_id=f.timeline_id AND actor_id=f.actor_id
      AND session_id=s AND message_id=m ORDER BY leader DESC,causal_root LIMIT 1;
  SELECT coalesce(jsonb_agg(jsonb_build_object('reason',w.reason,'evidence',w.evidence)
      ORDER BY w.leader DESC,w.causal_root),'[]'::jsonb) INTO wakes
    FROM (SELECT reason,evidence,leader,causal_root FROM clockgrove.actor_activations
      WHERE tenant_id=t AND world_id=f.world_id AND timeline_id=f.timeline_id AND actor_id=f.actor_id
        AND session_id=s AND message_id=m ORDER BY leader DESC,causal_root LIMIT 4) w;
  SELECT c.value INTO config FROM clockgrove.actor_activation_policies p,
      jsonb_array_elements(p.configurations) c
    WHERE p.tenant_id=t AND p.world_id=f.world_id AND p.timeline_id=f.timeline_id
      AND p.actor_id=f.actor_id AND c.value->>'id'=woken LIMIT 1;
  SELECT coalesce(jsonb_agg(jsonb_build_object('id',r.value->>'id','kind',r.value->>'kind',
      'eventType',r.value->>'eventType','input',coalesce(r.value->>'input',''),
      'condition',coalesce(r.value->>'condition','')) ORDER BY r.value->>'id'),'[]'::jsonb) INTO routines
    FROM (SELECT c.value FROM clockgrove.actor_activation_policies p,
        jsonb_array_elements(p.configurations) c
      WHERE config IS NOT NULL AND p.tenant_id=t AND p.world_id=f.world_id
        AND p.timeline_id=f.timeline_id AND p.actor_id=f.actor_id
        AND c.value->>'compiledRoutine'='noop' AND c.value->>'enabled'='true'
        AND c.value->>'kind'=config->>'kind'
        AND (c.value->>'eventType' IS NULL OR c.value->>'eventType'=config->>'eventType')
      ORDER BY c.value->>'id' LIMIT 16) r;
  SELECT stream_id INTO route FROM clockgrove.streams WHERE tenant_id=t AND world_id=f.world_id
    AND timeline_id=f.timeline_id AND partition_id=sess.partition_id AND space_id=sess.space_id ORDER BY stream_id LIMIT 1;
  SELECT * INTO previous FROM clockgrove.wake_triage WHERE tenant_id=t AND session_id=s AND message_id=m;
  IF FOUND THEN
    RETURN jsonb_build_object('existing',true,'record',coalesce(previous.record,
      (SELECT payload FROM clockgrove.events WHERE tenant_id=t AND world_id=f.world_id AND timeline_id=f.timeline_id
        AND event_type='WakeTriageRecorded' AND payload->>'requestId'=s||':'||m LIMIT 1)),
      'reserved',previous.reserved_microusd>0,'simulationTime',previous.simulation_time::text,
      'reason',coalesce(why,'direct_message'),'partitionId',sess.partition_id,'streamId',route.stream_id,
      'wakes',wakes,'routines',routines) || CASE WHEN previous.input_snapshot IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('inputSnapshot',previous.input_snapshot) END;
  END IF;
  -- Capture the offered menu and the bounded wake features before the model runs. Preserve
  -- the original order. Free text and routine IDs stay in their source privacy domains.
  SELECT jsonb_build_object(
    'version',1,'turnTextHash',turn_hash,
    'wakeEvidenceHash',encode(sha256(convert_to(jsonb_build_array('wake-evidence-v1',t,f.world_id,f.timeline_id,f.actor_id,wakes)::text,'UTF8')),'hex'),
    'wakeKinds',coalesce((SELECT jsonb_agg(w.value->'reason'->>'kind' ORDER BY w.n)
      FROM jsonb_array_elements(wakes) WITH ORDINALITY w(value,n)),'[]'::jsonb),
    'offeredRoutineHashes',coalesce((SELECT jsonb_agg(
      encode(sha256(convert_to(jsonb_build_array('wake-routine-v1',t,f.world_id,f.timeline_id,f.actor_id,r.value)::text,'UTF8')),'hex') ORDER BY r.n)
      FROM jsonb_array_elements(routines) WITH ORDINALITY r(value,n)),'[]'::jsonb)
  ) INTO snapshot;
  IF jsonb_array_length(routines)=0 AND config->>'compiledRoutine'='policy'
     AND declared IS NOT NULL AND EXISTS (SELECT 1 FROM clockgrove.wake_declared_skill_sources(t,s,m) d
       WHERE d.document_id=declared#>>'{source,documentId}' AND d.path=declared#>>'{source,path}'
         AND d.version::text=declared#>>'{source,version}' AND d.source_hash=declared#>>'{source,sourceHash}') THEN
    snapshot := snapshot || jsonb_build_object('declaredRoutine',declared,'offeredRoutineHashes',
      jsonb_build_array(encode(sha256(convert_to(jsonb_build_array('wake-declared-skill-v1',t,f.world_id,f.timeline_id,f.actor_id,declared)::text,'UTF8')),'hex')));
  END IF;
  INSERT INTO clockgrove.wake_triage
    (tenant_id,world_id,timeline_id,space_id,session_id,message_id,principal_id,actor_id,simulation_time,day,wall_day,reserved_microusd,input_snapshot)
    VALUES (t,f.world_id,f.timeline_id,sess.space_id,s,m,f.principal_id,f.actor_id,sim,sim/day_length,wall_day,
      CASE WHEN spent+ceiling<=daily THEN ceiling ELSE 0 END,snapshot);
  RETURN jsonb_build_object('existing',false,'reserved',spent+ceiling<=daily,'simulationTime',sim::text,
    'reason',coalesce(why,'direct_message'),'partitionId',sess.partition_id,'streamId',route.stream_id,
    'wakes',wakes,'routines',routines,'inputSnapshot',snapshot);
END $$;

CREATE FUNCTION clockgrove.runtime_actor_memory_reader(row_tenant_id text, row_world_id text, row_timeline_id text, row_actor_id text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  WITH RECURSIVE descendant (timeline_id) AS (
    SELECT row_timeline_id
    UNION
    SELECT child.timeline_id
      FROM clockgrove.timelines AS child
      JOIN descendant ON child.parent_timeline_id = descendant.timeline_id
     WHERE child.tenant_id = row_tenant_id AND child.world_id = row_world_id
  )
  SELECT EXISTS (
    SELECT 1 FROM clockgrove.conversation_sessions AS session
      JOIN clockgrove.conversation_participants AS participant
        ON participant.tenant_id = session.tenant_id AND participant.session_id = session.session_id
     WHERE session.tenant_id = row_tenant_id AND session.world_id = row_world_id
       AND session.timeline_id IN (SELECT timeline_id FROM descendant)
       AND session.actor_id = row_actor_id
       AND session.state <> 'deleted'
       AND participant.principal_id = clockgrove.runtime_principal_id()
  )
$$;

CREATE FUNCTION clockgrove.runtime_wake_triage_operator(t text, w text, tl text, s text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT clockgrove.runtime_can_access(t,'operator_evidence') AND EXISTS (
    SELECT 1 FROM clockgrove.world_memberships m WHERE m.tenant_id=t AND m.world_id=w
      AND m.timeline_id=tl AND m.space_id=s AND m.principal_id=clockgrove.runtime_principal_id()
      AND m.revoked_at IS NULL AND 'runtime:world-command'=ANY(m.grants))
$$;

CREATE FUNCTION clockgrove.runtime_world_cognition_reader(row_tenant_id text, row_world_id text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT clockgrove.has_runtime_context(row_tenant_id) AND (
    clockgrove.runtime_principal_id() = 'system:world:' || row_world_id
    OR EXISTS (
      SELECT 1 FROM clockgrove.world_memberships AS membership
       WHERE membership.tenant_id = row_tenant_id AND membership.world_id = row_world_id
         AND membership.principal_id = clockgrove.runtime_principal_id()
         AND membership.revoked_at IS NULL))
$$;

CREATE TABLE clockgrove.actor_beliefs (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    actor_id text NOT NULL,
    belief_id text NOT NULL,
    revision integer NOT NULL,
    revision_event_id text NOT NULL,
    confidence integer NOT NULL,
    status text NOT NULL,
    payload jsonb NOT NULL,
    privacy_class text DEFAULT 'private_cognition'::text NOT NULL,
    principal_id text NOT NULL,
    updated_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT actor_beliefs_actor_id_check CHECK (((octet_length(actor_id) >= 1) AND (octet_length(actor_id) <= 1024))),
    CONSTRAINT actor_beliefs_belief_id_check CHECK (((octet_length(belief_id) >= 1) AND (octet_length(belief_id) <= 1024))),
    CONSTRAINT actor_beliefs_confidence_check CHECK (((confidence >= 0) AND (confidence <= 10000))),
    CONSTRAINT actor_beliefs_principal_id_check CHECK (((octet_length(principal_id) >= 1) AND (octet_length(principal_id) <= 1024))),
    CONSTRAINT actor_beliefs_privacy_class_check CHECK ((privacy_class = 'private_cognition'::text)),
    CONSTRAINT actor_beliefs_revision_check CHECK ((revision > 0)),
    CONSTRAINT actor_beliefs_status_check CHECK ((status = ANY (ARRAY['active'::text, 'weakened'::text, 'contradicted'::text, 'superseded'::text, 'consolidated'::text])))
);

ALTER TABLE ONLY clockgrove.actor_beliefs FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.actor_relationships (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    actor_id text NOT NULL,
    relationship_id text NOT NULL,
    to_actor_id text NOT NULL,
    relationship_type text NOT NULL,
    revision integer NOT NULL,
    revision_event_id text NOT NULL,
    magnitude integer NOT NULL,
    payload jsonb NOT NULL,
    privacy_class text DEFAULT 'private_cognition'::text NOT NULL,
    principal_id text NOT NULL,
    updated_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT actor_relationships_actor_id_check CHECK (((octet_length(actor_id) >= 1) AND (octet_length(actor_id) <= 1024))),
    CONSTRAINT actor_relationships_magnitude_check CHECK (((magnitude >= 0) AND (magnitude <= 10000))),
    CONSTRAINT actor_relationships_principal_id_check CHECK (((octet_length(principal_id) >= 1) AND (octet_length(principal_id) <= 1024))),
    CONSTRAINT actor_relationships_privacy_class_check CHECK ((privacy_class = 'private_cognition'::text)),
    CONSTRAINT actor_relationships_relationship_id_check CHECK (((octet_length(relationship_id) >= 1) AND (octet_length(relationship_id) <= 1024))),
    CONSTRAINT actor_relationships_relationship_type_check CHECK ((relationship_type = ANY (ARRAY['trust'::text, 'affection'::text, 'familiarity'::text, 'fear'::text]))),
    CONSTRAINT actor_relationships_revision_check CHECK ((revision > 0)),
    CONSTRAINT actor_relationships_to_actor_id_check CHECK (((octet_length(to_actor_id) >= 1) AND (octet_length(to_actor_id) <= 1024)))
);

ALTER TABLE ONLY clockgrove.actor_relationships FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.actor_reply_shadow (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    actor_id text NOT NULL,
    session_id text NOT NULL,
    message_id text NOT NULL,
    principal_id text NOT NULL,
    simulation_time bigint NOT NULL,
    record jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL
);

ALTER TABLE ONLY clockgrove.actor_reply_shadow FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.cognitive_events (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    actor_id text NOT NULL,
    actor_sequence bigint NOT NULL,
    event_id text NOT NULL,
    event_type text NOT NULL,
    schema_version integer NOT NULL,
    simulation_time bigint NOT NULL,
    recorded_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    privacy_class text NOT NULL,
    payload jsonb NOT NULL,
    payload_hash text NOT NULL,
    principal_id text NOT NULL,
    command_id text NOT NULL,
    authority_decision_id text NOT NULL,
    CONSTRAINT cognitive_events_actor_id_check CHECK (((octet_length(actor_id) >= 1) AND (octet_length(actor_id) <= 1024))),
    CONSTRAINT cognitive_events_actor_sequence_check CHECK ((actor_sequence > 0)),
    CONSTRAINT cognitive_events_event_type_check CHECK ((event_type = ANY (ARRAY['BeliefRevised'::text, 'ConsolidationRecorded'::text, 'EpisodeAccessibilityChanged'::text, 'EpisodeRecorded'::text, 'EvidenceReferenced'::text, 'FieldGuideShared'::text, 'FieldGuideShareRevoked'::text, 'PerceptionRecorded'::text, 'RelationshipRevised'::text]))),
    CONSTRAINT cognitive_events_principal_id_check CHECK (((octet_length(principal_id) >= 1) AND (octet_length(principal_id) <= 1024))),
    CONSTRAINT cognitive_events_privacy_class_check CHECK ((privacy_class = 'private_cognition'::text)),
    CONSTRAINT cognitive_events_provenance CHECK (clockgrove.cognitive_event_payload_valid(event_type, actor_id, payload)),
    CONSTRAINT cognitive_events_schema_version_check CHECK ((((event_type = ANY (ARRAY['BeliefRevised'::text, 'EpisodeRecorded'::text, 'PerceptionRecorded'::text])) AND (schema_version = 2)) OR ((event_type <> ALL (ARRAY['BeliefRevised'::text, 'EpisodeRecorded'::text, 'PerceptionRecorded'::text])) AND (schema_version = 1))))
);

ALTER TABLE ONLY clockgrove.cognitive_events FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.cognitive_search (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    actor_id text,
    event_id text NOT NULL,
    actor_sequence bigint,
    source_kind text NOT NULL,
    source_id text NOT NULL,
    revision integer NOT NULL,
    epistemic text NOT NULL,
    content text NOT NULL,
    byte_length integer NOT NULL,
    source_hash text NOT NULL,
    search_vector tsvector GENERATED ALWAYS AS (clockgrove.cognitive_search_vector(content)) STORED NOT NULL,
    privacy_class text DEFAULT 'private_cognition'::text NOT NULL,
    principal_id text NOT NULL,
    target_space_ids text[],
    target_world boolean DEFAULT false NOT NULL,
    chunk_ordinal integer,
    cognitive_event_id text GENERATED ALWAYS AS (CASE WHEN source_kind <> 'source' THEN event_id END) STORED,
    CONSTRAINT cognitive_search_actor_id_check CHECK (((octet_length(actor_id) >= 1) AND (octet_length(actor_id) <= 1024))),
    CONSTRAINT cognitive_search_actor_sequence_check CHECK ((actor_sequence > 0)),
    CONSTRAINT cognitive_search_check CHECK ((byte_length = octet_length(content))),
    CONSTRAINT cognitive_search_check1 CHECK ((source_hash = encode(sha256(convert_to(content, 'UTF8'::name)), 'hex'::text))),
    CONSTRAINT cognitive_search_content_check CHECK (((octet_length(content) >= 1) AND (octet_length(content) <= 16384))),
    CONSTRAINT cognitive_search_epistemic_check CHECK (((octet_length(epistemic) >= 1) AND (octet_length(epistemic) <= 64))),
    CONSTRAINT cognitive_search_principal_id_check CHECK (((octet_length(principal_id) >= 1) AND (octet_length(principal_id) <= 1024))),
    CONSTRAINT cognitive_search_revision_check CHECK ((revision > 0)),
    CONSTRAINT cognitive_search_source_id_check CHECK (((octet_length(source_id) >= 1) AND (octet_length(source_id) <= 1024))),
    CONSTRAINT cognitive_search_source_kind_check CHECK (
      (source_kind IN ('belief', 'episode') AND actor_id IS NOT NULL AND actor_sequence IS NOT NULL
        AND target_space_ids IS NULL AND NOT target_world AND chunk_ordinal IS NULL AND privacy_class = 'private_cognition')
      OR (source_kind = 'source' AND actor_id IS NULL AND actor_sequence IS NULL
        AND target_space_ids IS NOT NULL
        AND ((target_world AND cardinality(target_space_ids) = 0)
          OR (NOT target_world AND cardinality(target_space_ids) BETWEEN 1 AND 16))
        AND chunk_ordinal IS NOT NULL AND chunk_ordinal >= 0
        AND privacy_class IN ('private_cognition', 'conversation', 'operator_evidence')))
);

ALTER TABLE ONLY clockgrove.cognitive_search FORCE ROW LEVEL SECURITY;

CREATE VIEW clockgrove.cognitive_search_journal WITH (security_invoker='true') AS
 SELECT event.tenant_id,
    event.world_id,
    event.timeline_id,
    event.actor_id,
    event.event_id,
    event.actor_sequence,
        CASE event.event_type
            WHEN 'BeliefRevised'::text THEN 'belief'::text
            ELSE 'episode'::text
        END AS source_kind,
        CASE event.event_type
            WHEN 'BeliefRevised'::text THEN (event.payload ->> 'beliefId'::text)
            ELSE (event.payload ->> 'episodeId'::text)
        END AS source_id,
        CASE event.event_type
            WHEN 'BeliefRevised'::text THEN ((event.payload ->> 'revision'::text))::integer
            ELSE 1
        END AS revision,
    ((event.payload -> 'provenance'::text) ->> 'epistemic'::text) AS epistemic,
    text.content,
    octet_length(text.content) AS byte_length,
    encode(sha256(convert_to(text.content, 'UTF8'::name)), 'hex'::text) AS source_hash,
    event.principal_id
   FROM (clockgrove.cognitive_events event
     CROSS JOIN LATERAL ( SELECT clockgrove.cognitive_search_text(event.event_type, event.payload) AS cognitive_search_text) text(content))
  WHERE ((event.event_type = ANY (ARRAY['BeliefRevised'::text, 'EpisodeRecorded'::text])) AND (event.schema_version = 2) AND (event.principal_id = ('system:world:'::text || event.world_id)));

CREATE TABLE clockgrove.consolidation_jobs (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    actor_id text,
    audience_kind text,
    audience_id text,
    consolidation_id text NOT NULL,
    slot bigint NOT NULL,
    simulation_time bigint NOT NULL,
    policy_version text NOT NULL,
    state text NOT NULL,
    failed_step text,
    reason text,
    reserved_microusd bigint NOT NULL,
    manifest jsonb,
    manifest_hash text,
    decisions jsonb,
    proposals jsonb,
    rebuild_document_id text,
    rebuild_version integer CHECK (rebuild_version BETWEEN 1 AND 1000),
    CHECK ((rebuild_document_id IS NULL) = (rebuild_version IS NULL)),
    summary jsonb CHECK (jsonb_typeof(summary) = 'object' AND octet_length(summary::text) <= 16384),
    proposals_hash text,
    committed_event_ids jsonb,
    command_id text,
    authority_decision_id text,
    privacy_class text DEFAULT 'private_cognition'::text NOT NULL,
    principal_id text NOT NULL,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT consolidation_jobs_actor_id_check CHECK (((octet_length(actor_id) >= 1) AND (octet_length(actor_id) <= 1024))),
    CONSTRAINT consolidation_jobs_committed_event_ids_check CHECK ((jsonb_typeof(committed_event_ids) = 'array'::text)),
    CONSTRAINT consolidation_jobs_consolidation_id_check CHECK ((consolidation_id ~ '^consolidation:[0-9a-f]{64}$'::text)),
    CONSTRAINT consolidation_jobs_decisions_check CHECK ((jsonb_typeof(decisions) = 'array'::text) AND (jsonb_array_length(decisions) <= 64)),
    CONSTRAINT consolidation_jobs_failed_step_check CHECK ((failed_step = ANY (ARRAY['manifest'::text, 'decide'::text, 'commit'::text]))),
    CONSTRAINT consolidation_jobs_manifest_check CHECK ((jsonb_typeof(manifest) = 'object'::text)),
    CONSTRAINT consolidation_jobs_manifest_hash_check CHECK ((manifest_hash ~ '^sha256:[0-9a-f]{64}$'::text)),
    CONSTRAINT consolidation_jobs_policy_version_check CHECK (((octet_length(policy_version) >= 1) AND (octet_length(policy_version) <= 256))),
    CONSTRAINT consolidation_jobs_principal_id_check CHECK (((octet_length(principal_id) >= 1) AND (octet_length(principal_id) <= 1024))),
    CONSTRAINT consolidation_jobs_privacy_class_check CHECK ((privacy_class = 'private_cognition'::text)),
    CONSTRAINT consolidation_jobs_proposals_check CHECK ((jsonb_typeof(proposals) = 'array'::text)),
    CONSTRAINT consolidation_jobs_reason_check CHECK (((octet_length(reason) >= 1) AND (octet_length(reason) <= 256))),
    CONSTRAINT consolidation_jobs_reserved_microusd_check CHECK ((reserved_microusd >= 0)),
    CONSTRAINT consolidation_jobs_simulation_time_check CHECK ((simulation_time >= 0)),
    CONSTRAINT consolidation_jobs_slot_check CHECK ((slot >= 0)),
    CONSTRAINT consolidation_jobs_state_check CHECK ((state = ANY (ARRAY['requested'::text, 'manifested'::text, 'decided'::text, 'committed'::text, 'failed'::text, 'skipped'::text]))),
    CONSTRAINT consolidation_jobs_state_members CHECK ((((manifest IS NULL) = (manifest_hash IS NULL)) AND ((decisions IS NULL) = (manifest IS NULL)) AND ((proposals IS NULL) = (proposals_hash IS NULL)) AND ((proposals IS NULL) OR (decisions IS NOT NULL)) AND ((failed_step IS NULL) = (state <> 'failed'::text)) AND ((reason IS NULL) = (state <> ALL (ARRAY['failed'::text, 'skipped'::text]))) AND ((committed_event_ids IS NULL) = (state <> 'committed'::text)) AND ((command_id IS NULL) = (authority_decision_id IS NULL)) AND ((command_id IS NOT NULL) OR (state <> 'committed'::text)) AND ((manifest IS NOT NULL) OR (state = ANY (ARRAY['requested'::text, 'skipped'::text])) OR ((state = 'failed'::text) AND (failed_step = 'manifest'::text))) AND ((proposals IS NOT NULL) OR (state <> ALL (ARRAY['decided'::text, 'committed'::text]))) AND ((manifest IS NULL) OR (state <> ALL (ARRAY['requested'::text, 'skipped'::text]))) AND ((proposals IS NULL) OR (state <> 'manifested'::text)) AND ((state <> 'skipped'::text) OR (reserved_microusd = 0)))),
    CONSTRAINT consolidation_jobs_scope CHECK ((actor_id IS NOT NULL AND audience_kind IS NULL AND audience_id IS NULL) OR (actor_id IS NULL AND audience_kind IS NOT NULL AND audience_kind IN ('family','space','world') AND audience_id IS NOT NULL AND octet_length(audience_id) BETWEEN 1 AND 1024))
);

ALTER TABLE ONLY clockgrove.consolidation_jobs FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.decision_cognition_reads (
    tenant_id text NOT NULL,
    timeline_id text NOT NULL,
    partition_id text NOT NULL,
    command_id text NOT NULL,
    draft_index integer NOT NULL,
    object_id text NOT NULL,
    simulation_time bigint NOT NULL,
    privacy_class text NOT NULL,
    document_version integer NOT NULL,
    document jsonb NOT NULL,
    reads_hash text NOT NULL,
    principal_id text NOT NULL,
    authority_decision_id text NOT NULL,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT decision_cognition_reads_command_id_check CHECK (((octet_length(command_id) >= 1) AND (octet_length(command_id) <= 1024))),
    CONSTRAINT decision_cognition_reads_document_check CHECK ((jsonb_typeof(document) = 'array'::text)),
    CONSTRAINT decision_cognition_reads_document_version_check CHECK ((document_version = 1)),
    CONSTRAINT decision_cognition_reads_draft_index_check CHECK ((draft_index >= 0)),
    CONSTRAINT decision_cognition_reads_object_id_check CHECK (((octet_length(object_id) >= 1) AND (octet_length(object_id) <= 1024))),
    CONSTRAINT decision_cognition_reads_principal_id_check CHECK (((octet_length(principal_id) >= 1) AND (octet_length(principal_id) <= 1024))),
    CONSTRAINT decision_cognition_reads_privacy_class_check CHECK ((privacy_class = 'private_cognition'::text)),
    CONSTRAINT decision_cognition_reads_reads_hash_check CHECK ((reads_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT decision_cognition_reads_simulation_time_check CHECK ((simulation_time >= 0))
);

ALTER TABLE ONLY clockgrove.decision_cognition_reads FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.moderation_shadow (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    actor_id text NOT NULL,
    session_id text NOT NULL,
    message_id text NOT NULL,
    principal_id text NOT NULL,
    simulation_time bigint NOT NULL,
    record jsonb
);

ALTER TABLE ONLY clockgrove.moderation_shadow FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.partition_cognition (
    tenant_id text NOT NULL,
    timeline_id text NOT NULL,
    partition_id text NOT NULL,
    privacy_class text NOT NULL,
    document_version integer NOT NULL,
    document jsonb NOT NULL,
    cognition_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    principal_id text,
    command_id text,
    authority_decision_id text,
    CONSTRAINT partition_cognition_cognition_hash_check CHECK ((cognition_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT partition_cognition_command_id_check CHECK (((octet_length(command_id) >= 1) AND (octet_length(command_id) <= 1024))),
    CONSTRAINT partition_cognition_document_check CHECK ((jsonb_typeof(document) = 'array'::text)),
    CONSTRAINT partition_cognition_document_version_check CHECK ((document_version = 1)),
    CONSTRAINT partition_cognition_principal_id_check CHECK (((octet_length(principal_id) >= 1) AND (octet_length(principal_id) <= 1024))),
    CONSTRAINT partition_cognition_privacy_class_check CHECK ((privacy_class = 'private_cognition'::text))
);

ALTER TABLE ONLY clockgrove.partition_cognition FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.perception_cursors (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    partition_id text NOT NULL,
    covered_sequence bigint NOT NULL,
    privacy_class text DEFAULT 'private_cognition'::text NOT NULL,
    updated_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT perception_cursors_covered_sequence_check CHECK ((covered_sequence >= 0)),
    CONSTRAINT perception_cursors_privacy_class_check CHECK ((privacy_class = 'private_cognition'::text))
);

ALTER TABLE ONLY clockgrove.perception_cursors FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.snapshot_cognition (
    tenant_id text NOT NULL,
    snapshot_id text NOT NULL,
    privacy_class text NOT NULL,
    document_version integer NOT NULL,
    document jsonb NOT NULL,
    cognition_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT snapshot_cognition_cognition_hash_check CHECK ((cognition_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT snapshot_cognition_document_check CHECK ((jsonb_typeof(document) = 'array'::text)),
    CONSTRAINT snapshot_cognition_document_version_check CHECK ((document_version = 1)),
    CONSTRAINT snapshot_cognition_privacy_class_check CHECK ((privacy_class = 'private_cognition'::text))
);

ALTER TABLE ONLY clockgrove.snapshot_cognition FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.wake_triage (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    session_id text NOT NULL,
    message_id text NOT NULL,
    principal_id text NOT NULL,
    actor_id text NOT NULL,
    simulation_time bigint NOT NULL,
    day bigint NOT NULL,
    reserved_microusd bigint NOT NULL,
    record jsonb,
    input_snapshot jsonb,
    wall_day date,
    CHECK (record IS NULL OR NOT (record ? 'inputSnapshot') OR
      (input_snapshot IS NOT NULL AND record->'inputSnapshot'=input_snapshot)),
    CONSTRAINT wake_triage_reserved_microusd_check CHECK ((reserved_microusd >= 0))
);

ALTER TABLE ONLY clockgrove.wake_triage FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY clockgrove.actor_beliefs
    ADD CONSTRAINT actor_beliefs_pkey PRIMARY KEY (tenant_id, timeline_id, actor_id, belief_id);

ALTER TABLE ONLY clockgrove.actor_relationships
    ADD CONSTRAINT actor_relationships_pkey PRIMARY KEY (tenant_id, timeline_id, actor_id, relationship_id);

ALTER TABLE ONLY clockgrove.actor_reply_shadow
    ADD CONSTRAINT actor_reply_shadow_pkey PRIMARY KEY (tenant_id, session_id, message_id);

ALTER TABLE ONLY clockgrove.cognitive_events
    ADD CONSTRAINT cognitive_events_pkey PRIMARY KEY (tenant_id, event_id);

ALTER TABLE ONLY clockgrove.cognitive_events
    ADD CONSTRAINT cognitive_events_tenant_id_world_id_timeline_id_actor_id_ac_key UNIQUE (tenant_id, world_id, timeline_id, actor_id, actor_sequence);

ALTER TABLE ONLY clockgrove.cognitive_search
    ADD CONSTRAINT cognitive_search_pkey PRIMARY KEY (tenant_id, event_id);

ALTER TABLE ONLY clockgrove.consolidation_jobs
    ADD CONSTRAINT consolidation_jobs_pkey PRIMARY KEY (tenant_id, consolidation_id);

ALTER TABLE ONLY clockgrove.consolidation_jobs
    ADD CONSTRAINT consolidation_jobs_rebuild_target FOREIGN KEY (tenant_id,rebuild_document_id,rebuild_version) REFERENCES clockgrove.actor_document_versions(tenant_id,document_id,version);
CREATE UNIQUE INDEX consolidation_jobs_actor_slot ON clockgrove.consolidation_jobs (tenant_id,world_id,timeline_id,actor_id,slot) WHERE rebuild_document_id IS NULL;
CREATE UNIQUE INDEX consolidation_jobs_rebuild ON clockgrove.consolidation_jobs (tenant_id,rebuild_document_id,rebuild_version) WHERE state <> 'skipped';

ALTER TABLE ONLY clockgrove.decision_cognition_reads
    ADD CONSTRAINT decision_cognition_reads_pkey PRIMARY KEY (tenant_id, command_id, draft_index);

ALTER TABLE ONLY clockgrove.moderation_shadow
    ADD CONSTRAINT moderation_shadow_pkey PRIMARY KEY (tenant_id, session_id, message_id);

ALTER TABLE ONLY clockgrove.partition_cognition
    ADD CONSTRAINT partition_cognition_pkey PRIMARY KEY (tenant_id, timeline_id, partition_id);

ALTER TABLE clockgrove.partition_cognition
    ADD CONSTRAINT partition_cognition_writer_recorded CHECK (((principal_id IS NOT NULL) AND (command_id IS NOT NULL) AND (authority_decision_id IS NOT NULL))) NOT VALID;

ALTER TABLE ONLY clockgrove.perception_cursors
    ADD CONSTRAINT perception_cursors_pkey PRIMARY KEY (tenant_id, timeline_id, partition_id);

ALTER TABLE ONLY clockgrove.snapshot_cognition
    ADD CONSTRAINT snapshot_cognition_pkey PRIMARY KEY (tenant_id, snapshot_id);

ALTER TABLE ONLY clockgrove.wake_triage
    ADD CONSTRAINT wake_triage_pkey PRIMARY KEY (tenant_id, session_id, message_id);

CREATE INDEX actor_beliefs_held ON clockgrove.actor_beliefs USING btree (tenant_id, timeline_id, actor_id, confidence DESC, belief_id) WHERE (status = ANY (ARRAY['active'::text, 'weakened'::text, 'contradicted'::text]));

CREATE INDEX cognitive_events_belief_history ON clockgrove.cognitive_events USING btree (tenant_id, world_id, timeline_id, actor_id, ((payload ->> 'beliefId'::text)), (((payload ->> 'revision'::text))::integer)) WHERE ((event_type = 'BeliefRevised'::text) AND (schema_version = 2));

CREATE INDEX cognitive_events_direct_episodes ON clockgrove.cognitive_events USING btree (tenant_id, world_id, timeline_id, actor_id, event_id) WHERE ((event_type = 'EpisodeRecorded'::text) AND (schema_version = 2) AND (((payload -> 'provenance'::text) ->> 'epistemic'::text) = 'direct'::text));

CREATE INDEX cognitive_events_episode_source ON clockgrove.cognitive_events USING btree (tenant_id, world_id, timeline_id, actor_id, ((payload ->> 'sourceEventId'::text))) WHERE (event_type = 'EpisodeRecorded'::text);

CREATE INDEX cognitive_events_episode_cadence ON clockgrove.cognitive_events USING btree (tenant_id, world_id, timeline_id, actor_id, simulation_time DESC) WHERE (event_type = 'EpisodeRecorded'::text);

CREATE INDEX cognitive_events_relationship_history ON clockgrove.cognitive_events USING btree (tenant_id, world_id, timeline_id, actor_id, ((payload ->> 'relationshipId'::text)), (((payload ->> 'revision'::text))::integer)) WHERE ((event_type = 'RelationshipRevised'::text) AND (schema_version = 1));

CREATE INDEX actor_relationships_retrieval ON clockgrove.actor_relationships (tenant_id, world_id, timeline_id, actor_id, to_actor_id) INCLUDE (magnitude) WHERE relationship_type IN ('familiarity', 'affection');

CREATE INDEX cognitive_search_actor ON clockgrove.cognitive_search USING btree (tenant_id, world_id, timeline_id, actor_id, source_kind, source_id, revision);

CREATE INDEX cognitive_search_lexemes ON clockgrove.cognitive_search USING gin (search_vector);

-- The chunk foreign key can use this index when it cascades a source's removal.
CREATE UNIQUE INDEX cognitive_search_ingestion_chunk ON clockgrove.cognitive_search
    (tenant_id, source_id, chunk_ordinal, revision) WHERE chunk_ordinal IS NOT NULL;

CREATE INDEX consolidation_jobs_day ON clockgrove.consolidation_jobs USING btree (tenant_id, world_id, timeline_id, ((simulation_time / 86400000)));

CREATE UNIQUE INDEX consolidation_jobs_running ON clockgrove.consolidation_jobs USING btree (tenant_id, world_id, timeline_id, actor_id) WHERE (state = ANY (ARRAY['requested'::text, 'manifested'::text, 'decided'::text]));

CREATE INDEX decision_cognition_reads_actor ON clockgrove.decision_cognition_reads USING btree (tenant_id, timeline_id, partition_id, object_id, simulation_time);

CREATE INDEX wake_triage_day ON clockgrove.wake_triage USING btree (tenant_id, world_id, timeline_id, day);

CREATE INDEX wake_triage_wall_day ON clockgrove.wake_triage USING btree (tenant_id, world_id, timeline_id, wall_day);

CREATE TRIGGER actor_activation_policies_perception_cursor BEFORE INSERT OR UPDATE OF perception_cursor ON clockgrove.actor_activation_policies FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_perception_activation_cursor();

CREATE TRIGGER actor_beliefs_guard BEFORE UPDATE ON clockgrove.actor_beliefs FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_actor_belief();

CREATE TRIGGER actor_beliefs_no_delete BEFORE DELETE ON clockgrove.actor_beliefs FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER actor_beliefs_no_truncate BEFORE TRUNCATE ON clockgrove.actor_beliefs FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER actor_relationships_guard BEFORE UPDATE ON clockgrove.actor_relationships FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_actor_relationship();

CREATE TRIGGER actor_relationships_no_delete BEFORE DELETE ON clockgrove.actor_relationships FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER actor_relationships_no_truncate BEFORE TRUNCATE ON clockgrove.actor_relationships FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER actor_reply_shadow_no_delete BEFORE DELETE ON clockgrove.actor_reply_shadow FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER actor_reply_shadow_no_truncate BEFORE TRUNCATE ON clockgrove.actor_reply_shadow FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER cognitive_events_immutable_rows BEFORE DELETE OR UPDATE ON clockgrove.cognitive_events FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER cognitive_events_no_truncate BEFORE TRUNCATE ON clockgrove.cognitive_events FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER cognitive_search_no_delete BEFORE DELETE ON clockgrove.cognitive_search FOR EACH ROW WHEN (OLD.source_kind <> 'source') EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER cognitive_search_no_truncate BEFORE TRUNCATE ON clockgrove.cognitive_search FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER cognitive_search_no_update BEFORE UPDATE ON clockgrove.cognitive_search FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER consolidation_jobs_guard BEFORE UPDATE ON clockgrove.consolidation_jobs FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_consolidation_job();

CREATE TRIGGER consolidation_jobs_no_delete BEFORE DELETE ON clockgrove.consolidation_jobs FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER consolidation_jobs_no_truncate BEFORE TRUNCATE ON clockgrove.consolidation_jobs FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER decision_cognition_reads_immutable_rows BEFORE DELETE OR UPDATE ON clockgrove.decision_cognition_reads FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER decision_cognition_reads_no_truncate BEFORE TRUNCATE ON clockgrove.decision_cognition_reads FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER moderation_shadow_no_delete BEFORE DELETE OR TRUNCATE ON clockgrove.moderation_shadow FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER partition_cognition_immutable_rows BEFORE DELETE OR UPDATE ON clockgrove.partition_cognition FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER partition_cognition_no_truncate BEFORE TRUNCATE ON clockgrove.partition_cognition FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER perception_cursors_guard BEFORE UPDATE ON clockgrove.perception_cursors FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_perception_cursor();

CREATE TRIGGER perception_cursors_no_delete BEFORE DELETE ON clockgrove.perception_cursors FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER perception_cursors_no_truncate BEFORE TRUNCATE ON clockgrove.perception_cursors FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER snapshot_cognition_immutable_rows BEFORE UPDATE ON clockgrove.snapshot_cognition FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER snapshot_cognition_no_truncate BEFORE TRUNCATE ON clockgrove.snapshot_cognition FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER wake_triage_no_delete BEFORE DELETE OR TRUNCATE ON clockgrove.wake_triage FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER wake_triage_snapshot_no_update BEFORE UPDATE OF input_snapshot ON clockgrove.wake_triage FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

ALTER TABLE ONLY clockgrove.actor_beliefs
    ADD CONSTRAINT actor_beliefs_tenant_id_revision_event_id_fkey FOREIGN KEY (tenant_id, revision_event_id) REFERENCES clockgrove.cognitive_events(tenant_id, event_id);

ALTER TABLE ONLY clockgrove.actor_beliefs
    ADD CONSTRAINT actor_beliefs_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

ALTER TABLE ONLY clockgrove.actor_relationships
    ADD CONSTRAINT actor_relationships_tenant_id_revision_event_id_fkey FOREIGN KEY (tenant_id, revision_event_id) REFERENCES clockgrove.cognitive_events(tenant_id, event_id);

ALTER TABLE ONLY clockgrove.actor_relationships
    ADD CONSTRAINT actor_relationships_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

ALTER TABLE ONLY clockgrove.cognitive_events
    ADD CONSTRAINT cognitive_events_tenant_id_authority_decision_id_command_i_fkey FOREIGN KEY (tenant_id, authority_decision_id, command_id) REFERENCES clockgrove.authority_decisions(tenant_id, authority_decision_id, command_id);

ALTER TABLE ONLY clockgrove.cognitive_events
    ADD CONSTRAINT cognitive_events_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

ALTER TABLE ONLY clockgrove.cognitive_search
    ADD CONSTRAINT cognitive_search_tenant_id_event_id_fkey FOREIGN KEY (tenant_id, cognitive_event_id) REFERENCES clockgrove.cognitive_events(tenant_id, event_id);

ALTER TABLE ONLY clockgrove.cognitive_search
    ADD CONSTRAINT cognitive_search_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

ALTER TABLE ONLY clockgrove.consolidation_jobs
    ADD CONSTRAINT consolidation_jobs_tenant_id_authority_decision_id_command_fkey FOREIGN KEY (tenant_id, authority_decision_id, command_id) REFERENCES clockgrove.authority_decisions(tenant_id, authority_decision_id, command_id);

ALTER TABLE ONLY clockgrove.consolidation_jobs
    ADD CONSTRAINT consolidation_jobs_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

ALTER TABLE ONLY clockgrove.decision_cognition_reads
    ADD CONSTRAINT decision_cognition_reads_tenant_id_authority_decision_id_c_fkey FOREIGN KEY (tenant_id, authority_decision_id, command_id) REFERENCES clockgrove.authority_decisions(tenant_id, authority_decision_id, command_id);

ALTER TABLE ONLY clockgrove.decision_cognition_reads
    ADD CONSTRAINT decision_cognition_reads_tenant_id_timeline_id_partition_i_fkey FOREIGN KEY (tenant_id, timeline_id, partition_id) REFERENCES clockgrove.partition_states(tenant_id, timeline_id, partition_id);

ALTER TABLE ONLY clockgrove.partition_cognition
    ADD CONSTRAINT partition_cognition_authority_decision FOREIGN KEY (tenant_id, authority_decision_id, command_id) REFERENCES clockgrove.authority_decisions(tenant_id, authority_decision_id, command_id);

ALTER TABLE ONLY clockgrove.partition_cognition
    ADD CONSTRAINT partition_cognition_tenant_id_timeline_id_partition_id_fkey FOREIGN KEY (tenant_id, timeline_id, partition_id) REFERENCES clockgrove.partition_states(tenant_id, timeline_id, partition_id);

ALTER TABLE ONLY clockgrove.perception_cursors
    ADD CONSTRAINT perception_cursors_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

ALTER TABLE ONLY clockgrove.snapshot_cognition
    ADD CONSTRAINT snapshot_cognition_tenant_id_snapshot_id_fkey FOREIGN KEY (tenant_id, snapshot_id) REFERENCES clockgrove.snapshots(tenant_id, snapshot_id) ON DELETE CASCADE;

CREATE POLICY actor_belief_mover ON clockgrove.actor_beliefs FOR UPDATE USING ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)))) WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND (EXISTS ( SELECT 1
   FROM clockgrove.cognitive_events revision
  WHERE ((revision.tenant_id = actor_beliefs.tenant_id) AND (revision.event_id = actor_beliefs.revision_event_id) AND (revision.event_type = 'BeliefRevised'::text) AND (revision.schema_version = 2) AND (revision.world_id = actor_beliefs.world_id) AND (revision.timeline_id = actor_beliefs.timeline_id) AND (revision.actor_id = actor_beliefs.actor_id) AND ((revision.payload ->> 'beliefId'::text) = actor_beliefs.belief_id) AND (((revision.payload ->> 'revision'::text))::integer = actor_beliefs.revision) AND (revision.payload = actor_beliefs.payload) AND (((revision.payload ->> 'confidence'::text))::integer = actor_beliefs.confidence) AND ((revision.payload ->> 'status'::text) = actor_beliefs.status) AND (((revision.xmin)::text)::bigint = (((pg_current_xact_id())::text)::bigint % '4294967296'::bigint)))))));

CREATE POLICY actor_belief_reader ON clockgrove.actor_beliefs FOR SELECT USING (clockgrove.runtime_can_access(tenant_id, privacy_class));

CREATE POLICY actor_belief_writer ON clockgrove.actor_beliefs FOR INSERT WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND (EXISTS ( SELECT 1
   FROM clockgrove.cognitive_events revision
  WHERE ((revision.tenant_id = actor_beliefs.tenant_id) AND (revision.event_id = actor_beliefs.revision_event_id) AND (revision.event_type = 'BeliefRevised'::text) AND (revision.schema_version = 2) AND (revision.world_id = actor_beliefs.world_id) AND (revision.timeline_id = actor_beliefs.timeline_id) AND (revision.actor_id = actor_beliefs.actor_id) AND ((revision.payload ->> 'beliefId'::text) = actor_beliefs.belief_id) AND (((revision.payload ->> 'revision'::text))::integer = actor_beliefs.revision) AND (revision.payload = actor_beliefs.payload) AND (((revision.payload ->> 'confidence'::text))::integer = actor_beliefs.confidence) AND ((revision.payload ->> 'status'::text) = actor_beliefs.status) AND (((revision.xmin)::text)::bigint = (((pg_current_xact_id())::text)::bigint % '4294967296'::bigint)))))));

ALTER TABLE clockgrove.actor_beliefs ENABLE ROW LEVEL SECURITY;

CREATE POLICY actor_relationship_mover ON clockgrove.actor_relationships FOR UPDATE USING ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)))) WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND (EXISTS ( SELECT 1
   FROM clockgrove.cognitive_events revision
  WHERE ((revision.tenant_id = actor_relationships.tenant_id) AND (revision.event_id = actor_relationships.revision_event_id) AND (revision.event_type = 'RelationshipRevised'::text) AND (revision.schema_version = 1) AND (revision.world_id = actor_relationships.world_id) AND (revision.timeline_id = actor_relationships.timeline_id) AND (revision.actor_id = actor_relationships.actor_id) AND ((revision.payload ->> 'relationshipId'::text) = actor_relationships.relationship_id) AND (((revision.payload ->> 'revision'::text))::integer = actor_relationships.revision) AND (revision.payload = actor_relationships.payload) AND (((revision.payload ->> 'magnitude'::text))::integer = actor_relationships.magnitude) AND ((revision.payload ->> 'type'::text) = actor_relationships.relationship_type) AND ((revision.payload ->> 'toActorId'::text) = actor_relationships.to_actor_id) AND (((revision.xmin)::text)::bigint = (((pg_current_xact_id())::text)::bigint % '4294967296'::bigint)))))));

CREATE POLICY actor_relationship_reader ON clockgrove.actor_relationships FOR SELECT USING ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND clockgrove.runtime_world_cognition_reader(tenant_id, world_id)));

CREATE POLICY actor_relationship_writer ON clockgrove.actor_relationships FOR INSERT WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND (EXISTS ( SELECT 1
   FROM clockgrove.cognitive_events revision
  WHERE ((revision.tenant_id = actor_relationships.tenant_id) AND (revision.event_id = actor_relationships.revision_event_id) AND (revision.event_type = 'RelationshipRevised'::text) AND (revision.schema_version = 1) AND (revision.world_id = actor_relationships.world_id) AND (revision.timeline_id = actor_relationships.timeline_id) AND (revision.actor_id = actor_relationships.actor_id) AND ((revision.payload ->> 'relationshipId'::text) = actor_relationships.relationship_id) AND (((revision.payload ->> 'revision'::text))::integer = actor_relationships.revision) AND (revision.payload = actor_relationships.payload) AND (((revision.payload ->> 'magnitude'::text))::integer = actor_relationships.magnitude) AND ((revision.payload ->> 'type'::text) = actor_relationships.relationship_type) AND ((revision.payload ->> 'toActorId'::text) = actor_relationships.to_actor_id) AND (((revision.xmin)::text)::bigint = (((pg_current_xact_id())::text)::bigint % '4294967296'::bigint)))))));

ALTER TABLE clockgrove.actor_relationships ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.actor_reply_shadow ENABLE ROW LEVEL SECURITY;

CREATE POLICY cognitive_event_belief_reviser ON clockgrove.cognitive_events FOR INSERT WITH CHECK (((((event_type = 'BeliefRevised'::text) AND (schema_version = 2)) OR ((event_type = ANY (ARRAY['ConsolidationRecorded'::text, 'EpisodeAccessibilityChanged'::text])) AND (schema_version = 1))) AND clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND (EXISTS ( SELECT 1
   FROM clockgrove.authority_decisions decision
  WHERE ((decision.tenant_id = cognitive_events.tenant_id) AND (decision.authority_decision_id = cognitive_events.authority_decision_id) AND (decision.command_id = cognitive_events.command_id) AND (decision.outcome = 'allow'::text) AND (decision.world_id = cognitive_events.world_id) AND (decision.timeline_id = cognitive_events.timeline_id))))));

CREATE POLICY cognitive_event_episode_former ON clockgrove.cognitive_events FOR INSERT WITH CHECK (((event_type = 'EpisodeRecorded'::text) AND clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND (EXISTS ( SELECT 1
   FROM clockgrove.authority_decisions decision
  WHERE ((decision.tenant_id = cognitive_events.tenant_id) AND (decision.authority_decision_id = cognitive_events.authority_decision_id) AND (decision.command_id = cognitive_events.command_id) AND (decision.outcome = 'allow'::text) AND (decision.world_id = cognitive_events.world_id) AND (decision.timeline_id = cognitive_events.timeline_id))))));

CREATE POLICY cognitive_event_perceiver ON clockgrove.cognitive_events FOR INSERT WITH CHECK (((event_type = 'PerceptionRecorded'::text) AND clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND (EXISTS ( SELECT 1
   FROM clockgrove.authority_decisions decision
  WHERE ((decision.tenant_id = cognitive_events.tenant_id) AND (decision.authority_decision_id = cognitive_events.authority_decision_id) AND (decision.command_id = cognitive_events.command_id) AND (decision.outcome = 'allow'::text) AND (decision.world_id = cognitive_events.world_id) AND (decision.timeline_id = cognitive_events.timeline_id))))));

CREATE POLICY cognitive_event_reader ON clockgrove.cognitive_events FOR SELECT USING (clockgrove.runtime_can_access(tenant_id, privacy_class));

CREATE POLICY cognitive_event_relationship_reader ON clockgrove.cognitive_events AS RESTRICTIVE FOR SELECT USING (((event_type <> 'RelationshipRevised'::text) OR clockgrove.runtime_world_cognition_reader(tenant_id, world_id)));

CREATE POLICY cognitive_event_relationship_reviser ON clockgrove.cognitive_events FOR INSERT WITH CHECK (((event_type = 'RelationshipRevised'::text) AND (schema_version = 1) AND clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND (EXISTS ( SELECT 1
   FROM clockgrove.authority_decisions decision
  WHERE ((decision.tenant_id = cognitive_events.tenant_id) AND (decision.authority_decision_id = cognitive_events.authority_decision_id) AND (decision.command_id = cognitive_events.command_id) AND (decision.outcome = 'allow'::text) AND (decision.world_id = cognitive_events.world_id) AND (decision.timeline_id = cognitive_events.timeline_id))))));

CREATE POLICY cognitive_event_writer ON clockgrove.cognitive_events FOR INSERT WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (event_type = ANY (ARRAY['EpisodeRecorded'::text, 'EvidenceReferenced'::text, 'PerceptionRecorded'::text])) AND (EXISTS ( SELECT 1
   FROM clockgrove.authority_decisions decision
  WHERE ((decision.tenant_id = cognitive_events.tenant_id) AND (decision.authority_decision_id = cognitive_events.authority_decision_id) AND (decision.command_id = cognitive_events.command_id) AND (decision.outcome = 'allow'::text) AND (decision.world_id = cognitive_events.world_id) AND (decision.timeline_id = cognitive_events.timeline_id) AND COALESCE((((decision.inputs -> 'privacyCeiling'::text) -> 'allowedCategories'::text) ? 'private_cognition'::text), false))))));

ALTER TABLE clockgrove.cognitive_events ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.cognitive_search ENABLE ROW LEVEL SECURITY;

CREATE POLICY cognitive_search_reader ON clockgrove.cognitive_search FOR SELECT USING (source_kind <> 'source' AND (clockgrove.runtime_can_access(tenant_id, privacy_class) OR (clockgrove.has_runtime_context(tenant_id) AND clockgrove.runtime_actor_memory_reader(tenant_id, world_id, timeline_id, actor_id))));

CREATE POLICY cognitive_search_writer ON clockgrove.cognitive_search FOR INSERT WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND (EXISTS ( SELECT 1
   FROM clockgrove.cognitive_events event
  WHERE ((event.tenant_id = cognitive_search.tenant_id) AND (event.event_id = cognitive_search.event_id) AND (event.actor_sequence = cognitive_search.actor_sequence) AND (event.schema_version = 2) AND (event.world_id = cognitive_search.world_id) AND (event.timeline_id = cognitive_search.timeline_id) AND (event.actor_id = cognitive_search.actor_id) AND (event.principal_id = cognitive_search.principal_id) AND (((event.event_type = 'BeliefRevised'::text) AND (cognitive_search.source_kind = 'belief'::text) AND ((event.payload ->> 'beliefId'::text) = cognitive_search.source_id) AND (((event.payload ->> 'revision'::text))::integer = cognitive_search.revision)) OR ((event.event_type = 'EpisodeRecorded'::text) AND (cognitive_search.source_kind = 'episode'::text) AND ((event.payload ->> 'episodeId'::text) = cognitive_search.source_id) AND (cognitive_search.revision = 1))) AND (((event.payload -> 'provenance'::text) ->> 'epistemic'::text) = cognitive_search.epistemic) AND (clockgrove.cognitive_search_text(event.event_type, event.payload) = cognitive_search.content) AND (((event.xmin)::text)::bigint = (((pg_current_xact_id())::text)::bigint % '4294967296'::bigint)))))));

CREATE POLICY consolidation_job_mover ON clockgrove.consolidation_jobs FOR UPDATE USING ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)))) WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id))));



CREATE POLICY consolidation_job_writer ON clockgrove.consolidation_jobs FOR INSERT WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND (state = ANY (ARRAY['requested'::text, 'skipped'::text]))));

ALTER TABLE clockgrove.consolidation_jobs ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.decision_cognition_reads ENABLE ROW LEVEL SECURITY;

CREATE POLICY decision_cognition_reads_reader ON clockgrove.decision_cognition_reads FOR SELECT USING (clockgrove.runtime_can_access(tenant_id, privacy_class));

CREATE POLICY decision_cognition_reads_writer ON clockgrove.decision_cognition_reads FOR INSERT WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (EXISTS ( SELECT 1
   FROM clockgrove.authority_decisions decision
  WHERE ((decision.tenant_id = decision_cognition_reads.tenant_id) AND (decision.authority_decision_id = decision_cognition_reads.authority_decision_id) AND (decision.command_id = decision_cognition_reads.command_id) AND (decision.outcome = 'allow'::text) AND (decision.timeline_id = decision_cognition_reads.timeline_id) AND (((decision.xmin)::text)::bigint = (((pg_current_xact_id())::text)::bigint % '4294967296'::bigint)))))));

ALTER TABLE clockgrove.moderation_shadow ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.partition_cognition ENABLE ROW LEVEL SECURITY;

CREATE POLICY partition_cognition_reader ON clockgrove.partition_cognition FOR SELECT USING (clockgrove.runtime_can_access(tenant_id, privacy_class));

CREATE POLICY partition_cognition_writer ON clockgrove.partition_cognition FOR INSERT WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (EXISTS ( SELECT 1
   FROM clockgrove.authority_decisions decision
  WHERE ((decision.tenant_id = partition_cognition.tenant_id) AND (decision.authority_decision_id = partition_cognition.authority_decision_id) AND (decision.command_id = partition_cognition.command_id) AND (decision.outcome = 'allow'::text) AND (decision.timeline_id = partition_cognition.timeline_id) AND (((decision.xmin)::text)::bigint = (((pg_current_xact_id())::text)::bigint % '4294967296'::bigint)))))));

CREATE POLICY perception_cursor_mover ON clockgrove.perception_cursors FOR UPDATE USING ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (clockgrove.runtime_principal_id() = ('system:world:'::text || world_id)))) WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (clockgrove.runtime_principal_id() = ('system:world:'::text || world_id))));

CREATE POLICY perception_cursor_reader ON clockgrove.perception_cursors FOR SELECT USING (clockgrove.runtime_can_access(tenant_id, privacy_class));

CREATE POLICY perception_cursor_writer ON clockgrove.perception_cursors FOR INSERT WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (clockgrove.runtime_principal_id() = ('system:world:'::text || world_id))));

ALTER TABLE clockgrove.perception_cursors ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.snapshot_cognition ENABLE ROW LEVEL SECURITY;

CREATE POLICY snapshot_cognition_reader ON clockgrove.snapshot_cognition FOR SELECT USING (clockgrove.runtime_can_access(tenant_id, privacy_class));

CREATE POLICY snapshot_cognition_writer ON clockgrove.snapshot_cognition FOR INSERT WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (EXISTS ( SELECT 1
   FROM clockgrove.snapshots snapshot
  WHERE ((snapshot.tenant_id = snapshot_cognition.tenant_id) AND (snapshot.snapshot_id = snapshot_cognition.snapshot_id) AND (((snapshot.xmin)::text)::bigint = (((pg_current_xact_id())::text)::bigint % '4294967296'::bigint)))))));

ALTER TABLE clockgrove.wake_triage ENABLE ROW LEVEL SECURITY;

CREATE POLICY wake_triage_operator ON clockgrove.wake_triage FOR SELECT USING (clockgrove.runtime_wake_triage_operator(tenant_id, world_id, timeline_id, space_id));

REVOKE ALL ON FUNCTION clockgrove.activation_perception_subscribers(t text, w text, tl text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.activation_perception_subscribers(t text, w text, tl text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.activation_perceptions(t text, w text, tl text, a text, after bigint, page integer) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.activation_perceptions(t text, w text, tl text, a text, after bigint, page integer) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.actor_cognition_head(t text, w text, tl text, a text) FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.actor_context_candidates(row_tenant_id text, row_session_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.actor_context_candidates(row_tenant_id text, row_session_id text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.actor_memory_candidates(row_tenant_id text, row_session_id text, row_query text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.actor_memory_candidates(row_tenant_id text, row_session_id text, row_query text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.actor_memory_accessible_episodes(row_tenant_id text, row_session_id text, requested_episode_ids text[]) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.actor_memory_accessible_episodes(row_tenant_id text, row_session_id text, requested_episode_ids text[]) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.actor_memory_matches(row_tenant_id text, row_session_id text, row_query text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.actor_memory_matches(row_tenant_id text, row_session_id text, row_query text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.actor_memory_query(row_query text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.actor_memory_query(row_query text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.actor_memory_scope(row_tenant_id text, row_session_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.actor_memory_scope(row_tenant_id text, row_session_id text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.cognitive_event_payload_valid(event_type text, owner_actor_id text, payload jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.cognitive_event_payload_valid(event_type text, owner_actor_id text, payload jsonb) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.cognitive_search_text(row_event_type text, row_payload jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.cognitive_search_text(row_event_type text, row_payload jsonb) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.cognitive_search_vector(row_text text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.cognitive_search_vector(row_text text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.finish_moderation_shadow(t text, s text, m text, evidence jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.finish_moderation_shadow(t text, s text, m text, evidence jsonb) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.finish_wake_triage(t text, s text, m text, evidence jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.finish_wake_triage(t text, s text, m text, evidence jsonb) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.guard_actor_belief() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_actor_relationship() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_consolidation_job() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_perception_activation_cursor() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_perception_cursor() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.lock_perception_cursors(p_tenant text, p_timeline text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.lock_perception_cursors(p_tenant text, p_timeline text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.read_wake_triage_report(t text, w text, tl text, s text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.read_wake_triage_report(t text, w text, tl text, s text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.record_actor_reply_shadow(t text, s text, m text, evidence jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.record_actor_reply_shadow(t text, s text, m text, evidence jsonb) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.reserve_moderation_shadow(t text, s text, m text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.reserve_moderation_shadow(t text, s text, m text) TO clockgrove_runtime;


REVOKE ALL ON FUNCTION clockgrove.wake_declared_skill_sources(text,text,text),clockgrove.reserve_wake_triage(text,text,text,bigint,bigint,bigint,date,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.wake_declared_skill_sources(text,text,text),clockgrove.reserve_wake_triage(text,text,text,bigint,bigint,bigint,date,text,jsonb) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.runtime_actor_memory_reader(row_tenant_id text, row_world_id text, row_timeline_id text, row_actor_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.runtime_actor_memory_reader(row_tenant_id text, row_world_id text, row_timeline_id text, row_actor_id text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.runtime_wake_triage_operator(t text, w text, tl text, s text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.runtime_wake_triage_operator(t text, w text, tl text, s text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.runtime_world_cognition_reader(row_tenant_id text, row_world_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.runtime_world_cognition_reader(row_tenant_id text, row_world_id text) TO clockgrove_runtime;

GRANT UPDATE(perception_cursor) ON TABLE clockgrove.actor_activation_policies TO clockgrove_runtime;

GRANT SELECT,INSERT,UPDATE ON TABLE clockgrove.actor_beliefs TO clockgrove_runtime;

GRANT SELECT,INSERT,UPDATE ON TABLE clockgrove.actor_relationships TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.cognitive_events TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.cognitive_search TO clockgrove_runtime;

GRANT SELECT ON TABLE clockgrove.cognitive_search_journal TO clockgrove_runtime;

GRANT SELECT,INSERT,UPDATE ON TABLE clockgrove.consolidation_jobs TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.decision_cognition_reads TO clockgrove_runtime;

GRANT SELECT ON TABLE clockgrove.moderation_shadow TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.partition_cognition TO clockgrove_runtime;

GRANT SELECT,INSERT,UPDATE ON TABLE clockgrove.perception_cursors TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.snapshot_cognition TO clockgrove_runtime;

GRANT SELECT ON TABLE clockgrove.wake_triage TO clockgrove_runtime;

-- Compiled policy adoption retains immutable bytes and the exact actor-relative evidence it checked.
CREATE TABLE clockgrove.compiled_policy_artifacts (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    artifact_hash text NOT NULL CHECK (artifact_hash ~ '^[0-9a-f]{64}$'),
    artifact_bytes bytea NOT NULL CHECK (octet_length(artifact_bytes) BETWEEN 1 AND 8192),
    principal_id text NOT NULL,
    privacy_class text NOT NULL DEFAULT 'private_cognition' CHECK (privacy_class = 'private_cognition'),
    PRIMARY KEY (tenant_id, world_id, artifact_hash),
    FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove.worlds (tenant_id, world_id),
    CHECK (artifact_hash = encode(sha256(artifact_bytes), 'hex'))
);

CREATE TABLE clockgrove.actor_policy_bindings (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    actor_id text NOT NULL CHECK (octet_length(actor_id) BETWEEN 1 AND 1024),
    binding_id text NOT NULL CHECK (octet_length(binding_id) BETWEEN 1 AND 128),
    artifact_hash text NOT NULL,
    source_document_id text NOT NULL,
    source_version integer NOT NULL CHECK (source_version BETWEEN 1 AND 1000),
    source_hash text NOT NULL CHECK (source_hash ~ '^[0-9a-f]{64}$'),
    adoption_ordinal bigint NOT NULL CHECK (adoption_ordinal > 0),
    belief_citations jsonb NOT NULL CHECK (jsonb_typeof(belief_citations) = 'array'
      AND jsonb_array_length(belief_citations) <= 8192),
    confidence integer NOT NULL CHECK (confidence BETWEEN 0 AND 10000),
    validity_envelope jsonb NOT NULL CHECK (jsonb_typeof(validity_envelope) = 'array'),
    adopted_at bigint NOT NULL CHECK (adopted_at >= 0),
    expires_at bigint NOT NULL CHECK (expires_at > adopted_at),
    principal_id text NOT NULL,
    privacy_class text NOT NULL DEFAULT 'private_cognition' CHECK (privacy_class = 'private_cognition'),
    PRIMARY KEY (tenant_id, binding_id),
    UNIQUE (tenant_id, world_id, timeline_id, actor_id, source_document_id, adoption_ordinal),
    FOREIGN KEY (tenant_id, world_id, artifact_hash)
      REFERENCES clockgrove.compiled_policy_artifacts (tenant_id, world_id, artifact_hash),
    FOREIGN KEY (tenant_id, world_id, timeline_id)
      REFERENCES clockgrove.timelines (tenant_id, world_id, timeline_id),
    FOREIGN KEY (tenant_id, source_document_id, source_version)
      REFERENCES clockgrove.actor_document_versions (tenant_id, document_id, version)
);

CREATE FUNCTION clockgrove.guard_actor_policy_binding() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  document clockgrove.actor_documents%ROWTYPE;
  source clockgrove.actor_document_versions%ROWTYPE;
  artifact jsonb;
  citation jsonb;
  source_node jsonb;
  inputs_node jsonb;
BEGIN
  IF (clockgrove.runtime_can_access(NEW.tenant_id, NEW.privacy_class)
      AND NEW.principal_id = clockgrove.runtime_principal_id()
      AND NEW.principal_id = 'system:world:' || NEW.world_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'policy adoption requires its world system principal' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- The same row lock used by skill-version adoption fences both source checks and replacement order.
  SELECT * INTO document FROM clockgrove.actor_documents
   WHERE tenant_id = NEW.tenant_id AND document_id = NEW.source_document_id FOR UPDATE;
  IF NOT FOUND OR document.world_id <> NEW.world_id OR document.timeline_id <> NEW.timeline_id
     OR document.actor_id <> NEW.actor_id OR document.kind <> 'skill'
     OR document.state <> 'active' OR document.current_version <> NEW.source_version THEN
    RAISE EXCEPTION 'policy binding source is not the actor current active skill' USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO source FROM clockgrove.actor_document_versions
   WHERE tenant_id = NEW.tenant_id AND document_id = NEW.source_document_id
     AND version = NEW.source_version;
  IF NOT FOUND OR source.world_id <> NEW.world_id OR source.timeline_id <> NEW.timeline_id
     OR source.actor_id <> NEW.actor_id OR source.state <> 'active'
     OR source.source_hash <> NEW.source_hash THEN
    RAISE EXCEPTION 'policy binding source version does not match its actor' USING ERRCODE = 'check_violation';
  END IF;
  SELECT convert_from(artifact_bytes, 'UTF8')::jsonb INTO artifact
    FROM clockgrove.compiled_policy_artifacts
   WHERE tenant_id = NEW.tenant_id AND world_id = NEW.world_id AND artifact_hash = NEW.artifact_hash;
  IF NOT FOUND OR artifact ->> 0 IS DISTINCT FROM 'clockgrove-canonical-v1'
     OR artifact -> 1 ->> 0 IS DISTINCT FROM 'record'
     OR jsonb_typeof(artifact -> 1 -> 1) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'policy artifact is not a canonical record' USING ERRCODE = 'check_violation';
  END IF;
  IF (SELECT count(*) <> count(DISTINCT field ->> 0)
        FROM jsonb_array_elements(artifact -> 1 -> 1) AS field) THEN
    RAISE EXCEPTION 'policy artifact has ambiguous record fields' USING ERRCODE = 'check_violation';
  END IF;
  SELECT field -> 1 INTO source_node FROM jsonb_array_elements(artifact -> 1 -> 1) AS field
   WHERE field ->> 0 = 'source';
  SELECT field -> 1 INTO inputs_node FROM jsonb_array_elements(artifact -> 1 -> 1) AS field
   WHERE field ->> 0 = 'inputs';
  IF source_node IS DISTINCT FROM jsonb_build_array('record', jsonb_build_array(
       jsonb_build_array('documentId', jsonb_build_array('string', NEW.source_document_id)),
       jsonb_build_array('path', jsonb_build_array('string', document.path)),
       jsonb_build_array('sourceHash', jsonb_build_array('string', NEW.source_hash)),
       jsonb_build_array('version', jsonb_build_array('integer', NEW.source_version::text))))
     OR inputs_node IS DISTINCT FROM NEW.validity_envelope THEN
    RAISE EXCEPTION 'policy binding does not match its artifact source and envelope' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.adoption_ordinal <> COALESCE((SELECT max(adoption_ordinal)
       FROM clockgrove.actor_policy_bindings
      WHERE tenant_id = NEW.tenant_id AND world_id = NEW.world_id AND timeline_id = NEW.timeline_id
        AND actor_id = NEW.actor_id AND source_document_id = NEW.source_document_id), 0) + 1 THEN
    RAISE EXCEPTION 'policy binding adoption ordinal must follow its skill head' USING ERRCODE = 'check_violation';
  END IF;
  IF jsonb_typeof(NEW.belief_citations) <> 'array'
     OR jsonb_array_length(NEW.belief_citations) > 8192
     OR (SELECT count(*) <> count(DISTINCT item ->> 'beliefId')
           FROM jsonb_array_elements(NEW.belief_citations) AS item) THEN
    RAISE EXCEPTION 'policy binding belief citations are not bounded and unique' USING ERRCODE = 'check_violation';
  END IF;
  FOR citation IN SELECT * FROM jsonb_array_elements(NEW.belief_citations) LOOP
    IF jsonb_typeof(citation) <> 'object'
       OR (SELECT count(*) FROM jsonb_object_keys(citation)) <> 4
       OR NOT EXISTS (
         SELECT 1 FROM clockgrove.cognitive_events AS event
          WHERE event.tenant_id = NEW.tenant_id AND event.world_id = NEW.world_id
            AND event.timeline_id = NEW.timeline_id AND event.actor_id = NEW.actor_id
            AND event.event_type = 'BeliefRevised' AND event.schema_version = 2
            AND event.event_id = citation ->> 'eventId'
            AND event.payload -> 'beliefId' = citation -> 'beliefId'
            AND event.payload -> 'revision' = citation -> 'revision'
            AND event.payload -> 'confidence' = citation -> 'confidence'
            AND event.payload ->> 'status' = 'active') THEN
      RAISE EXCEPTION 'policy binding belief citation does not match its actor revision' USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;

CREATE FUNCTION clockgrove.guard_compiled_policy_artifact() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  IF (clockgrove.runtime_can_access(NEW.tenant_id, NEW.privacy_class)
      AND NEW.principal_id = clockgrove.runtime_principal_id()
      AND NEW.principal_id = 'system:world:' || NEW.world_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'policy adoption requires its world system principal' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER compiled_policy_artifacts_guard BEFORE INSERT ON clockgrove.compiled_policy_artifacts
  FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_compiled_policy_artifact();
CREATE TRIGGER actor_policy_bindings_guard BEFORE INSERT ON clockgrove.actor_policy_bindings
  FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_actor_policy_binding();
CREATE TRIGGER compiled_policy_artifacts_immutable_rows BEFORE UPDATE OR DELETE ON clockgrove.compiled_policy_artifacts
  FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER compiled_policy_artifacts_immutable_truncate BEFORE TRUNCATE ON clockgrove.compiled_policy_artifacts
  FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER actor_policy_bindings_immutable_rows BEFORE UPDATE OR DELETE ON clockgrove.actor_policy_bindings
  FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER actor_policy_bindings_immutable_truncate BEFORE TRUNCATE ON clockgrove.actor_policy_bindings
  FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

ALTER TABLE clockgrove.compiled_policy_artifacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.compiled_policy_artifacts FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.actor_policy_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.actor_policy_bindings FORCE ROW LEVEL SECURITY;
CREATE POLICY compiled_policy_artifact_reader ON clockgrove.compiled_policy_artifacts FOR SELECT
  USING (clockgrove.runtime_can_access(tenant_id, privacy_class)
    AND clockgrove.runtime_world_cognition_reader(tenant_id, world_id));
CREATE POLICY compiled_policy_artifact_writer ON clockgrove.compiled_policy_artifacts FOR INSERT
  WITH CHECK (clockgrove.runtime_can_access(tenant_id, privacy_class)
    AND principal_id = clockgrove.runtime_principal_id() AND principal_id = 'system:world:' || world_id);
CREATE POLICY actor_policy_binding_reader ON clockgrove.actor_policy_bindings FOR SELECT
  USING (clockgrove.runtime_can_access(tenant_id, privacy_class)
    AND clockgrove.runtime_world_cognition_reader(tenant_id, world_id));
CREATE POLICY actor_policy_binding_writer ON clockgrove.actor_policy_bindings FOR INSERT
  WITH CHECK (clockgrove.runtime_can_access(tenant_id, privacy_class)
    AND principal_id = clockgrove.runtime_principal_id() AND principal_id = 'system:world:' || world_id);
REVOKE ALL ON FUNCTION clockgrove.guard_actor_policy_binding() FROM PUBLIC;
REVOKE ALL ON FUNCTION clockgrove.guard_compiled_policy_artifact() FROM PUBLIC;
GRANT SELECT, INSERT ON clockgrove.compiled_policy_artifacts, clockgrove.actor_policy_bindings TO clockgrove_runtime;

CREATE TABLE clockgrove.actor_policy_retirements (
    tenant_id text NOT NULL,
    binding_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    actor_id text NOT NULL,
    space_id text NOT NULL,
    principal_id text NOT NULL,
    retired_at bigint NOT NULL CHECK (retired_at >= 0),
    privacy_class text NOT NULL DEFAULT 'private_cognition' CHECK (privacy_class = 'private_cognition'),
    PRIMARY KEY (tenant_id, binding_id),
    FOREIGN KEY (tenant_id, binding_id) REFERENCES clockgrove.actor_policy_bindings (tenant_id, binding_id),
    FOREIGN KEY (tenant_id, principal_id) REFERENCES clockgrove.tenant_principals (tenant_id, principal_id),
    FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines (tenant_id, world_id, timeline_id)
);
CREATE TRIGGER actor_policy_retirements_immutable_rows BEFORE UPDATE OR DELETE ON clockgrove.actor_policy_retirements
  FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER actor_policy_retirements_immutable_truncate BEFORE TRUNCATE ON clockgrove.actor_policy_retirements
  FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();
ALTER TABLE clockgrove.actor_policy_retirements ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.actor_policy_retirements FORCE ROW LEVEL SECURITY;
CREATE POLICY actor_policy_retirement_reader ON clockgrove.actor_policy_retirements FOR SELECT
  USING (clockgrove.runtime_can_access(tenant_id, privacy_class)
    AND clockgrove.runtime_world_cognition_reader(tenant_id, world_id));
GRANT SELECT ON clockgrove.actor_policy_retirements TO clockgrove_runtime;

CREATE FUNCTION clockgrove.policy_binding_simulation_time(t text, w text, tl text, s text, a text) RETURNS bigint
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  IF NOT clockgrove.runtime_can_access(t, 'private_cognition') OR NOT clockgrove.world_is_ready(t,w)
     OR NOT EXISTS (
       SELECT 1 FROM clockgrove.world_memberships m
        WHERE m.tenant_id=t AND m.world_id=w AND m.timeline_id=tl AND m.space_id=s
          AND m.principal_id=clockgrove.runtime_principal_id()
          AND m.committed_at <= statement_timestamp() AND m.revoked_at IS NULL
          AND 'runtime:world-inspect'=ANY(m.grants)
          AND m.privacy_ceiling->'allowedCategories' ? 'private_cognition'
     ) THEN RETURN NULL; END IF;
  IF NOT EXISTS (SELECT 1 FROM clockgrove.graph_edges e
       WHERE e.tenant_id=t AND e.world_id=w AND e.timeline_id=tl AND e.from_node=a
         AND e.to_node=s AND e.edge_type='located-in' AND e.valid_to IS NULL)
     AND NOT EXISTS (SELECT 1 FROM clockgrove.conversation_sessions c
       WHERE c.tenant_id=t AND c.world_id=w AND c.timeline_id=tl AND c.actor_id=a
         AND c.space_id=s AND c.state <> 'deleted'
         AND NOT EXISTS (SELECT 1 FROM clockgrove.graph_edges e
           WHERE e.tenant_id=t AND e.world_id=w AND e.timeline_id=tl AND e.from_node=a
             AND e.edge_type='located-in' AND e.valid_to IS NULL)) THEN RETURN NULL; END IF;
  RETURN (SELECT simulation_time FROM clockgrove.partition_states
    WHERE tenant_id=t AND world_id=w AND timeline_id=tl AND space_id=s);
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.policy_binding_simulation_time(text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.policy_binding_simulation_time(text,text,text,text,text) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.retire_actor_policy_binding(retire_world text, retire_timeline text,
  retire_space text, retire_actor text, retire_binding text) RETURNS clockgrove.actor_policy_retirements
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  tenant text := clockgrove.runtime_tenant_id();
  principal text := clockgrove.runtime_principal_id();
  saved clockgrove.actor_policy_retirements%ROWTYPE;
  simulation bigint;
BEGIN
  IF tenant IS NULL OR principal IS NULL
     OR NOT clockgrove.runtime_can_access(tenant, 'private_cognition')
     OR NOT EXISTS (
       SELECT 1 FROM clockgrove.world_memberships m
        WHERE m.tenant_id = tenant AND m.world_id = retire_world AND m.timeline_id = retire_timeline
          AND m.space_id = retire_space AND m.principal_id = principal AND m.revoked_at IS NULL
          AND 'runtime:actor-govern' = ANY (m.grants)
          AND m.privacy_ceiling -> 'allowedCategories' ? 'private_cognition') THEN
    RAISE EXCEPTION 'policy retirement refused' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
       SELECT 1 FROM clockgrove.actor_policy_bindings b
        WHERE b.tenant_id = tenant AND b.binding_id = retire_binding AND b.world_id = retire_world
          AND b.timeline_id = retire_timeline AND b.actor_id = retire_actor) THEN
    RAISE EXCEPTION 'policy binding not found' USING ERRCODE = 'P0002';
  END IF;
  -- A live location edge is authoritative; conversation-only actors use their session's space,
  -- as actor mute does. Neither path accepts a client-supplied actor location.
  IF NOT EXISTS (
       SELECT 1 FROM clockgrove.graph_edges e
        WHERE e.tenant_id = tenant AND e.world_id = retire_world AND e.timeline_id = retire_timeline
          AND e.from_node = retire_actor AND e.to_node = retire_space
          AND e.edge_type = 'located-in' AND e.valid_to IS NULL)
     AND NOT EXISTS (
       SELECT 1 FROM clockgrove.conversation_sessions s
        WHERE s.tenant_id = tenant AND s.world_id = retire_world AND s.timeline_id = retire_timeline
          AND s.space_id = retire_space AND s.actor_id = retire_actor AND s.state <> 'deleted'
          AND NOT EXISTS (SELECT 1 FROM clockgrove.graph_edges e
            WHERE e.tenant_id = tenant AND e.world_id = retire_world AND e.timeline_id = retire_timeline
              AND e.from_node = retire_actor AND e.edge_type = 'located-in' AND e.valid_to IS NULL)) THEN
    RAISE EXCEPTION 'policy binding not found' USING ERRCODE = 'P0002';
  END IF;
  SELECT simulation_time INTO simulation FROM clockgrove.partition_states
   WHERE tenant_id = tenant AND world_id = retire_world AND timeline_id = retire_timeline
     AND space_id = retire_space FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'policy binding not found' USING ERRCODE = 'P0002'; END IF;
  INSERT INTO clockgrove.actor_policy_retirements (tenant_id, binding_id, world_id, timeline_id,
    actor_id, space_id, principal_id, retired_at)
  VALUES (tenant, retire_binding, retire_world, retire_timeline, retire_actor, retire_space, principal, simulation)
  ON CONFLICT (tenant_id, binding_id) DO NOTHING;
  SELECT * INTO STRICT saved FROM clockgrove.actor_policy_retirements
   WHERE tenant_id = tenant AND binding_id = retire_binding;
  RETURN saved;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.retire_actor_policy_binding(text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.retire_actor_policy_binding(text,text,text,text,text) TO clockgrove_runtime;

CREATE UNIQUE INDEX consolidation_jobs_shared_slot ON clockgrove.consolidation_jobs
  (tenant_id,world_id,timeline_id,audience_kind,audience_id,slot) WHERE actor_id IS NULL AND rebuild_document_id IS NULL;
CREATE UNIQUE INDEX consolidation_jobs_shared_running ON clockgrove.consolidation_jobs
  (tenant_id,world_id,timeline_id,audience_kind,audience_id)
  WHERE actor_id IS NULL AND state IN ('requested','manifested','decided');

-- Selection is public evidence only. Family ties select source events, never subjective cognition.
CREATE FUNCTION clockgrove.shared_consolidation_source(t text,w text,tl text,s text,k text,i text,e text,h text) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
BEGIN
  RETURN EXISTS (SELECT 1 FROM clockgrove.events source
    WHERE source.tenant_id=t AND source.world_id=w AND source.timeline_id=tl
      AND source.event_id=e AND source.privacy_class='public_scene' AND source.payload_hash=h
      AND clockgrove.consolidation_source_available(t,w,tl,e,h)
      AND clockgrove.runtime_can_access(t,'public_scene')
      AND (clockgrove.runtime_principal_id()='system:world:'||w OR EXISTS (
        SELECT 1 FROM clockgrove.world_memberships member
          WHERE member.tenant_id=t AND member.world_id=w AND member.timeline_id=tl AND member.space_id=source.space_id
            AND member.principal_id=clockgrove.runtime_principal_id() AND member.revoked_at IS NULL
            AND member.committed_at<=statement_timestamp() AND 'runtime:world-observe'=ANY(member.grants)
            AND (k<>'family' OR 'runtime:world-inspect'=ANY(member.grants))
            AND member.privacy_ceiling->'allowedCategories' ? 'public_scene'))
      AND (k='world' AND i=w OR k='space' AND i=s AND source.space_id=s
        OR k='family' AND EXISTS (SELECT 1 FROM clockgrove.graph_edges edge
          WHERE edge.tenant_id=t AND edge.world_id=w AND edge.timeline_id=tl
            AND edge.source_event_id=e AND edge.access_class='public_scene' AND edge.valid_to IS NULL
            AND (edge.from_node=i AND edge.edge_type IN ('parent-of','member-of')
              OR edge.to_node=i AND edge.edge_type='parent-of'))));
END $$;

CREATE FUNCTION clockgrove.valid_shared_consolidation_manifest(t text,w text,tl text,s text,k text,i text,m jsonb) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
BEGIN
  RETURN coalesce(m->>'worldId'=w AND m->>'timelineId'=tl
    AND m->'actorId'='null'::jsonb AND m->'audience'=jsonb_build_object('kind',k,'id',i)
    AND NOT (m ? 'maintenance') AND m->'items'='[]'::jsonb AND jsonb_typeof(m->'publicSources')='array'
    AND jsonb_array_length(m->'publicSources') BETWEEN 1 AND 512
    AND (SELECT count(*)=count(DISTINCT item->>'eventId') FROM jsonb_array_elements(m->'publicSources') item)
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(m->'publicSources') item
      WHERE NOT clockgrove.shared_consolidation_source(t,w,tl,s,k,i,item->>'eventId',item->>'payloadHash')
         OR (item ? 'familyFacts' AND (k<>'family' OR jsonb_typeof(item->'familyFacts')<>'array'))
         OR NOT EXISTS (SELECT 1 FROM clockgrove.events e WHERE e.tenant_id=t AND e.world_id=w AND e.timeline_id=tl AND e.event_id=item->>'eventId' AND e.simulation_time::text=item->>'simulationTime')
         OR EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(item->'familyFacts','[]'::jsonb)) fact
           WHERE NOT EXISTS (SELECT 1 FROM clockgrove.graph_edges edge
             WHERE edge.tenant_id=t AND edge.world_id=w AND edge.timeline_id=tl
               AND edge.edge_id=fact->>'edgeId' AND edge.edge_type=fact->>'type'
               AND edge.from_node=fact->>'from' AND edge.to_node=fact->>'to'
               AND edge.source_event_id=item->>'eventId' AND edge.access_class='public_scene' AND edge.valid_to IS NULL
               AND (edge.from_node=i AND edge.edge_type IN ('parent-of','member-of') OR edge.to_node=i AND edge.edge_type='parent-of'))))
    AND (SELECT coalesce(sum(jsonb_array_length(coalesce(item->'familyFacts','[]'::jsonb))),0)<=512
      FROM jsonb_array_elements(m->'publicSources') item),false);
END $$;

CREATE FUNCTION clockgrove.scoped_summary_reader(t text,w text,tl text,d text,v integer DEFAULT NULL, reader_timeline text DEFAULT NULL) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
DECLARE head clockgrove.actor_documents%ROWTYPE; m jsonb;
BEGIN
  IF NOT clockgrove.runtime_can_access(t,'public_scene') THEN RETURN false; END IF;
  SELECT * INTO head FROM clockgrove.actor_documents WHERE tenant_id=t AND world_id=w AND timeline_id=tl AND document_id=d AND actor_id IS NULL;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT job.manifest INTO m FROM clockgrove.actor_document_versions version
    JOIN clockgrove.consolidation_jobs job ON job.tenant_id=version.tenant_id
      AND job.consolidation_id=version.summary_evidence->>'consolidationId'
    WHERE version.tenant_id=t AND version.document_id=d AND version.version=coalesce(v,head.current_version);
  IF clockgrove.valid_shared_consolidation_manifest(t,w,tl,head.scope_space_id,head.audience_kind,head.audience_id,m) IS NOT TRUE THEN RETURN false; END IF;
  RETURN clockgrove.runtime_principal_id()='system:world:'||w OR NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(m->'publicSources') item
      JOIN clockgrove.events source ON source.tenant_id=t AND source.world_id=w AND source.timeline_id=tl AND source.event_id=item->>'eventId'
      WHERE NOT EXISTS (SELECT 1 FROM clockgrove.world_memberships member
        WHERE member.tenant_id=t AND member.world_id=w AND member.timeline_id=coalesce(reader_timeline,tl) AND member.space_id=source.space_id
          AND member.principal_id=clockgrove.runtime_principal_id() AND member.revoked_at IS NULL AND member.committed_at<=statement_timestamp()
          AND 'runtime:world-observe'=ANY(member.grants)
          AND (head.audience_kind<>'family' OR 'runtime:world-inspect'=ANY(member.grants))
          AND member.privacy_ceiling->'allowedCategories' ? 'public_scene'));
END $$;
REVOKE ALL ON FUNCTION clockgrove.shared_consolidation_source(text,text,text,text,text,text,text,text), clockgrove.valid_shared_consolidation_manifest(text,text,text,text,text,text,jsonb), clockgrove.scoped_summary_reader(text,text,text,text,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.shared_consolidation_source(text,text,text,text,text,text,text,text), clockgrove.valid_shared_consolidation_manifest(text,text,text,text,text,text,jsonb), clockgrove.scoped_summary_reader(text,text,text,text,integer,text) TO clockgrove_runtime;

CREATE POLICY shared_document_reader ON clockgrove.actor_documents FOR SELECT USING (actor_id IS NULL AND clockgrove.scoped_summary_reader(tenant_id,world_id,timeline_id,document_id));
CREATE POLICY shared_version_reader ON clockgrove.actor_document_versions FOR SELECT USING (actor_id IS NULL AND clockgrove.scoped_summary_reader(tenant_id,world_id,timeline_id,document_id,version));
CREATE POLICY shared_document_read_guard ON clockgrove.actor_documents AS RESTRICTIVE FOR SELECT USING (actor_id IS NOT NULL OR clockgrove.runtime_principal_id()='system:world:'||world_id OR clockgrove.scoped_summary_reader(tenant_id,world_id,timeline_id,document_id));
CREATE POLICY shared_version_read_guard ON clockgrove.actor_document_versions AS RESTRICTIVE FOR SELECT USING (actor_id IS NOT NULL OR clockgrove.runtime_principal_id()='system:world:'||world_id OR clockgrove.scoped_summary_reader(tenant_id,world_id,timeline_id,document_id,version));
CREATE POLICY shared_document_write_guard ON clockgrove.actor_documents AS RESTRICTIVE FOR INSERT WITH CHECK (actor_id IS NOT NULL OR clockgrove.runtime_principal_id()='system:world:'||world_id);
CREATE POLICY shared_version_write_guard ON clockgrove.actor_document_versions AS RESTRICTIVE FOR INSERT WITH CHECK (actor_id IS NOT NULL OR clockgrove.runtime_principal_id()='system:world:'||world_id);
CREATE POLICY shared_change_write_guard ON clockgrove.document_change_sets AS RESTRICTIVE FOR INSERT WITH CHECK (actor_id IS NOT NULL OR (clockgrove.runtime_principal_id()='system:world:'||world_id AND proposer='operator'));

CREATE INDEX consolidation_public_events ON clockgrove.events
  (tenant_id,world_id,timeline_id,simulation_time DESC,event_id) WHERE privacy_class='public_scene';

-- Canonical source history stays immutable. Deletion of an ingested observation invalidates its
-- cognitive descendants without changing their journal rows. The existing 512-source bound also
-- bounds ancestry inspection; an oversized closure fails closed.
CREATE FUNCTION clockgrove.consolidation_source_retained(t text,w text,tl text,e text,h text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
 WITH RECURSIVE cut AS (
   SELECT parent_timeline_id,manifest FROM clockgrove.fork_manifests
    WHERE tenant_id=t AND world_id=w AND branch_timeline_id=tl
 ), cognition AS NOT MATERIALIZED (
   SELECT c.* FROM clockgrove.cognitive_events c WHERE c.tenant_id=t AND c.world_id=w
     AND (c.timeline_id=tl OR EXISTS (SELECT 1 FROM cut,jsonb_array_elements(manifest->'cognitiveHeads') head
       WHERE c.timeline_id=cut.parent_timeline_id AND c.actor_id=head->>'actorId'
         AND c.actor_sequence<=(head->>'actorSequence')::bigint))
 ), ancestry(id) AS (
   SELECT e UNION
   SELECT source->>'id' FROM ancestry a
     JOIN cognition c ON c.event_id=a.id
     CROSS JOIN LATERAL jsonb_array_elements(c.payload->'provenance'->'sources') source
 ), bounded AS MATERIALIZED (SELECT id FROM ancestry LIMIT 513)
 SELECT (EXISTS (SELECT 1 FROM cognition c WHERE c.event_id=e AND c.payload_hash=h)
     OR EXISTS (SELECT 1 FROM clockgrove.events c WHERE c.tenant_id=t AND c.world_id=w AND c.timeline_id=tl AND c.event_id=e AND c.payload_hash=h))
   AND (SELECT count(*)<=512 FROM bounded)
   AND NOT EXISTS (SELECT 1 FROM bounded a JOIN clockgrove.events event
     ON event.tenant_id=t AND event.world_id=w AND event.event_id=a.id
       AND (event.timeline_id=tl OR event.timeline_id=(SELECT parent_timeline_id FROM cut))
     JOIN clockgrove.ingestion_requests request ON request.tenant_id=t AND request.world_id=w AND request.timeline_id=event.timeline_id
       AND request.observation_interpretation->>'commandId'=event.command_id
     WHERE request.state='deleted' OR clockgrove.ingestion_due_end(t,request.request_id)='deleted')
$$;
REVOKE ALL ON FUNCTION clockgrove.consolidation_source_retained(text,text,text,text,text) FROM PUBLIC;
CREATE FUNCTION clockgrove.consolidation_source_available(t text,w text,tl text,e text,h text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
 SELECT clockgrove.has_runtime_context(t)
   AND (clockgrove.runtime_principal_id()='system:world:'||w
     OR clockgrove.runtime_can_access(t,'private_cognition') AND clockgrove.runtime_world_cognition_reader(t,w)
     OR clockgrove.runtime_can_access(t,'conversation') AND EXISTS (
       SELECT 1 FROM clockgrove.cognitive_events root JOIN clockgrove.conversation_sessions session
         ON session.tenant_id=t AND session.world_id=w AND session.timeline_id=tl AND session.actor_id=root.actor_id
       WHERE root.tenant_id=t AND root.world_id=w AND root.event_id=e AND root.payload_hash=h
         AND (root.timeline_id=tl OR EXISTS (
           SELECT 1 FROM clockgrove.fork_manifests cut,
             jsonb_array_elements(cut.manifest->'cognitiveHeads') head
            WHERE cut.tenant_id=t AND cut.world_id=w AND cut.branch_timeline_id=tl
              AND cut.parent_timeline_id=root.timeline_id AND head->>'actorId'=root.actor_id
              AND root.actor_sequence<=(head->>'actorSequence')::bigint))
         AND session.state<>'deleted' AND clockgrove.runtime_conversation_participant(t,session.session_id))
     OR EXISTS (SELECT 1 FROM clockgrove.events event JOIN clockgrove.world_memberships member
       ON member.tenant_id=t AND member.world_id=w AND member.timeline_id=tl AND member.space_id=event.space_id
       AND member.principal_id=clockgrove.runtime_principal_id() AND member.revoked_at IS NULL
       AND member.committed_at<=statement_timestamp() AND 'runtime:world-observe'=ANY(member.grants)
       AND member.privacy_ceiling->'allowedCategories' ? 'public_scene'
       WHERE event.tenant_id=t AND event.world_id=w AND event.timeline_id=tl AND event.event_id=e
         AND event.privacy_class='public_scene' AND clockgrove.runtime_can_access(t,'public_scene')))
   AND clockgrove.consolidation_source_retained(t,w,tl,e,h)
$$;
CREATE FUNCTION clockgrove.summary_reconstruction_state(t text,d text,v integer) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
 WITH sources AS (
   SELECT job.world_id w,job.timeline_id tl,item->>'eventId' id,item->>'payloadHash' h
     FROM clockgrove.actor_document_versions version JOIN clockgrove.consolidation_jobs job
       ON job.tenant_id=t AND job.consolidation_id=version.summary_evidence->>'consolidationId'
     CROSS JOIN LATERAL jsonb_array_elements(coalesce(job.manifest->'items','[]') || coalesce(job.manifest->'publicSources','[]')) item
    WHERE version.tenant_id=t AND version.document_id=d AND version.version=v
      AND clockgrove.has_runtime_context(t)
      AND (clockgrove.runtime_principal_id()='system:world:'||job.world_id
        OR version.actor_id IS NOT NULL AND clockgrove.runtime_can_access(t,'private_cognition') AND clockgrove.runtime_world_cognition_reader(t,job.world_id)
        OR version.actor_id IS NOT NULL AND clockgrove.runtime_can_access(t,'conversation') AND EXISTS (
          SELECT 1 FROM clockgrove.conversation_sessions session WHERE session.tenant_id=t AND session.world_id=job.world_id
            AND session.timeline_id=job.timeline_id AND session.actor_id=version.actor_id AND session.state<>'deleted'
            AND clockgrove.runtime_conversation_participant(t,session.session_id))
        OR version.actor_id IS NULL AND clockgrove.scoped_summary_reader(t,job.world_id,job.timeline_id,d,v))
 ), counts AS (SELECT count(*) total,count(*) FILTER (WHERE clockgrove.consolidation_source_available(t,w,tl,id,h)) available FROM sources)
 SELECT CASE WHEN total=available AND total>0 THEN 'available'
   WHEN available=0 OR EXISTS (SELECT 1 FROM clockgrove.consolidation_jobs recovery
     WHERE recovery.tenant_id=t AND recovery.rebuild_document_id=d AND recovery.rebuild_version=v AND recovery.state='failed') THEN 'non-reconstructible'
   ELSE 'pending' END FROM counts
$$;
REVOKE ALL ON FUNCTION clockgrove.consolidation_source_available(text,text,text,text,text),clockgrove.summary_reconstruction_state(text,text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.consolidation_source_available(text,text,text,text,text),clockgrove.summary_reconstruction_state(text,text,integer) TO clockgrove_runtime;
CREATE POLICY consolidation_job_reader ON clockgrove.consolidation_jobs FOR SELECT USING (
  clockgrove.runtime_can_access(tenant_id, privacy_class)
  AND clockgrove.runtime_world_cognition_reader(tenant_id,world_id)
  AND (clockgrove.runtime_principal_id()='system:world:'||world_id
    OR (actor_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(manifest->'items') source
      WHERE clockgrove.consolidation_source_available(tenant_id,world_id,timeline_id,
        source->>'eventId',source->>'payloadHash') IS NOT TRUE)
    OR actor_id IS NULL AND clockgrove.valid_shared_consolidation_manifest(
      tenant_id,world_id,timeline_id,space_id,audience_kind,audience_id,manifest))));

CREATE POLICY summary_version_available ON clockgrove.actor_document_versions AS RESTRICTIVE FOR SELECT USING (
 summary_evidence IS NULL OR clockgrove.runtime_principal_id()='system:world:'||world_id
 OR clockgrove.summary_reconstruction_state(tenant_id,document_id,version)='available');

CREATE POLICY summary_document_available ON clockgrove.actor_documents AS RESTRICTIVE FOR SELECT USING (
 kind<>'summary' OR clockgrove.runtime_principal_id()='system:world:'||world_id
 OR clockgrove.summary_reconstruction_state(tenant_id,document_id,current_version)='available');

-- Preparing a guide never publishes it, even to a principal with the private cognition ceiling.
CREATE POLICY field_guide_private ON clockgrove.actor_documents AS RESTRICTIVE FOR SELECT USING (
 kind<>'field-guide' OR clockgrove.runtime_principal_id()='system:world:'||world_id);
CREATE POLICY field_guide_version_private ON clockgrove.actor_document_versions AS RESTRICTIVE FOR SELECT USING (
 NOT coalesce(summary_evidence ? 'guide',false) OR clockgrove.runtime_principal_id()='system:world:'||world_id);
CREATE POLICY field_guide_job_private ON clockgrove.consolidation_jobs AS RESTRICTIVE FOR SELECT USING (
 NOT coalesce(summary ? 'guide',false) OR clockgrove.runtime_principal_id()='system:world:'||world_id);

-- Only the scoped world adoption writer can check these immutable operator records. A caller
-- receives one boolean for its entire citation list; the decision payload stays private.
CREATE FUNCTION clockgrove.policy_choice_citations_observed(w text, tl text, a text, ids text[])
  RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'pg_catalog', 'clockgrove' AS $$
  SELECT clockgrove.runtime_principal_id() = 'system:world:' || w
    AND clockgrove.runtime_can_access(clockgrove.runtime_tenant_id(),'private_cognition')
    AND cardinality(ids) BETWEEN 1 AND 512
    AND NOT EXISTS (SELECT 1 FROM unnest(ids) AS citation(id) WHERE NOT EXISTS (
      SELECT 1 FROM clockgrove.events e WHERE e.tenant_id=clockgrove.runtime_tenant_id() AND e.event_id=citation.id
        AND e.world_id=w AND e.timeline_id=tl AND e.event_type='WakeTriageRecorded'
        AND e.privacy_class='operator_evidence' AND e.attribution->>'effectiveActorId'='clockgrove:decision-shadow'
        AND e.payload->>'objectId'=a AND e.payload->>'pointId'='wake-triage'
        AND e.payload->>'status'='picked' AND e.payload->>'choice'='compiled_routine'
    ))
$$;
REVOKE ALL ON FUNCTION clockgrove.policy_choice_citations_observed(text,text,text,text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.policy_choice_citations_observed(text,text,text,text[]) TO clockgrove_runtime;

-- Actor consolidation can inspect the question actually offered, not the model prompt or response.
-- Never filter outcomes here. Failed or untyped votes can invalidate a candidate window.
CREATE INDEX events_consolidation_wake_choices ON clockgrove.events
  (tenant_id,world_id,timeline_id,(payload->>'objectId'),transaction_id DESC,journal_position DESC)
  WHERE event_type='WakeTriageRecorded' AND privacy_class='operator_evidence'
    AND attribution->>'effectiveActorId'='clockgrove:decision-shadow' AND payload->>'pointId'='wake-triage';

CREATE FUNCTION clockgrove.consolidation_wake_window(w text,tl text,a text,through_ms bigint,
    result_limit integer,frozen_ids text[] DEFAULT NULL)
RETURNS TABLE(event_id text,payload_hash text,choice_status text,choice text,declared_routine jsonb,session_id text,principal_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT e.event_id,e.payload_hash,e.payload->>'status',e.payload->>'choice',
         CASE WHEN q.record=e.payload THEN q.input_snapshot->'declaredRoutine' END,
         q.session_id,q.principal_id
  FROM clockgrove.events e
  LEFT JOIN clockgrove.wake_triage q
    ON (q.tenant_id,q.world_id,q.timeline_id,q.actor_id,q.session_id,q.message_id)=
       (e.tenant_id,e.world_id,e.timeline_id,e.payload->>'objectId',e.payload->>'sessionId',e.payload->>'messageId')
  WHERE e.tenant_id=clockgrove.runtime_tenant_id() AND e.world_id=w AND e.timeline_id=tl
    AND clockgrove.runtime_principal_id()='system:world:'||w
    AND clockgrove.runtime_can_access(e.tenant_id,'private_cognition')
    AND e.event_type='WakeTriageRecorded' AND e.privacy_class='operator_evidence'
    AND e.attribution->>'effectiveActorId'='clockgrove:decision-shadow'
    AND e.payload->>'pointId'='wake-triage' AND e.payload->>'objectId'=a
    AND e.simulation_time<=through_ms AND result_limit BETWEEN 1 AND 513
    AND (frozen_ids IS NULL OR cardinality(frozen_ids)<=512 AND e.event_id=ANY(frozen_ids))
  ORDER BY e.transaction_id DESC,e.journal_position DESC LIMIT least(greatest(result_limit,0),513)
$$;
REVOKE ALL ON FUNCTION clockgrove.consolidation_wake_window(text,text,text,bigint,integer,text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.consolidation_wake_window(text,text,text,bigint,integer,text[]) TO clockgrove_runtime;


-- Only the system writer can inspect the frozen event list. An actor's ordinary job manifest
-- exposes a commitment, while the adopted skill cites the observations that support its rule.
CREATE TABLE clockgrove.consolidation_wake_inputs (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  actor_id text NOT NULL,
  consolidation_id text NOT NULL,
  selection_hash text NOT NULL,
  event_ids text[] NOT NULL CHECK (cardinality(event_ids) BETWEEN 1 AND 512),
  has_older_choices boolean NOT NULL,
  minimum_choices integer NOT NULL CHECK (minimum_choices BETWEEN 1 AND window_size),
  window_size integer NOT NULL CHECK (window_size BETWEEN 1 AND 512),
  PRIMARY KEY (tenant_id,consolidation_id),
  FOREIGN KEY (tenant_id,consolidation_id) REFERENCES clockgrove.consolidation_jobs(tenant_id,consolidation_id)
);
CREATE INDEX consolidation_wake_latest ON clockgrove.consolidation_wake_inputs
  (tenant_id,world_id,timeline_id,actor_id,(event_ids[1]));
ALTER TABLE clockgrove.consolidation_wake_inputs ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.consolidation_wake_inputs FORCE ROW LEVEL SECURITY;
CREATE POLICY consolidation_wake_system ON clockgrove.consolidation_wake_inputs
  USING (clockgrove.runtime_can_access(tenant_id,'private_cognition')
    AND clockgrove.runtime_principal_id()='system:world:'||world_id)
  WITH CHECK (clockgrove.runtime_can_access(tenant_id,'private_cognition')
    AND clockgrove.runtime_principal_id()='system:world:'||world_id AND EXISTS (
      SELECT 1 FROM clockgrove.consolidation_jobs j WHERE j.tenant_id=consolidation_wake_inputs.tenant_id
        AND j.consolidation_id=consolidation_wake_inputs.consolidation_id
        AND (j.world_id,j.timeline_id,j.actor_id)=(consolidation_wake_inputs.world_id,
          consolidation_wake_inputs.timeline_id,consolidation_wake_inputs.actor_id)
        AND j.state='requested' AND j.rebuild_document_id IS NULL));
CREATE TRIGGER consolidation_wake_inputs_immutable BEFORE UPDATE OR DELETE ON clockgrove.consolidation_wake_inputs
  FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER consolidation_wake_inputs_no_truncate BEFORE TRUNCATE ON clockgrove.consolidation_wake_inputs
  FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();
GRANT SELECT,INSERT ON clockgrove.consolidation_wake_inputs TO clockgrove_runtime;

-- Only a current author of the source space can evaluate a retained decision in its direct child.
-- Confirm the captured run step existed at the immutable fork cut before recording private evidence.
CREATE FUNCTION clockgrove.policy_counterfactual_preview(t text, w text, tl text, sp text,
  member text, preview text, source_run text, evaluation text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT t = clockgrove.runtime_tenant_id()
    AND clockgrove.runtime_can_access(t, 'private_cognition') AND clockgrove.runtime_can_access(t, 'conversation')
    AND clockgrove.runtime_can_access(t, 'operator_evidence')
    AND EXISTS (
      SELECT 1 FROM clockgrove.world_memberships m
        JOIN clockgrove.timelines child ON (child.tenant_id,child.world_id,child.parent_timeline_id) = (m.tenant_id,m.world_id,m.timeline_id)
        JOIN clockgrove.fork_manifests cut ON (cut.tenant_id,cut.world_id,cut.branch_timeline_id) = (child.tenant_id,child.world_id,child.timeline_id)
        JOIN clockgrove.agent_runs r ON (r.tenant_id,r.world_id,r.timeline_id,r.space_id) = (m.tenant_id,m.world_id,m.timeline_id,m.space_id)
        JOIN clockgrove.run_steps s ON (s.tenant_id,s.run_id)=(r.tenant_id,r.run_id)
       WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.membership_id)=(t,w,tl,sp,member)
         AND m.principal_id=clockgrove.runtime_principal_id() AND m.revoked_at IS NULL AND m.banned_at IS NULL
         AND m.committed_at<=statement_timestamp() AND m.grants @> ARRAY['runtime:world-author','runtime:world-inspect']
         AND m.privacy_ceiling->'allowedCategories' ?& ARRAY['private_cognition','operator_evidence','conversation']
         AND child.timeline_id=preview AND child.kind='branch' AND child.state='active'
         AND r.run_id=source_run AND s.kind='policy_evaluation' AND s.evaluation_id=evaluation
         AND clockgrove.runtime_conversation_participant(t,r.session_id)
         AND NOT EXISTS (SELECT 1 FROM clockgrove.artifact_tombstones gone WHERE gone.tenant_id=t AND gone.artifact_id=s.input_artifact_id)
         AND pg_visible_in_snapshot(s.xmin::text::xid8,cut.barrier_snapshot))
$$;
REVOKE ALL ON FUNCTION clockgrove.policy_counterfactual_preview(text,text,text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.policy_counterfactual_preview(text,text,text,text,text,text,text,text) TO clockgrove_runtime;

-- Inspector receipts are append-only through the audit function. Expose only the caller's own
-- latest comparison for this recorded evaluation while the source and fork are still readable.
CREATE FUNCTION clockgrove.recorded_policy_comparison(t text, w text, tl text, sp text,
  member text, preview text, evaluation text)
RETURNS TABLE(selection text, actual text, hypothetical text, actual_hash text, hypothetical_hash text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT receipt->>'selection', receipt->>'actualOutcome', receipt->>'hypotheticalOutcome',
         receipt->>'actual',receipt->>'hypothetical'
    FROM clockgrove.inspector_accesses i
    CROSS JOIN LATERAL (SELECT CASE WHEN i.subject='counterfactual-why' AND i.entry_id IS JSON OBJECT
        THEN i.entry_id::jsonb END AS receipt) parsed
    JOIN clockgrove.run_steps s ON (s.tenant_id,s.evaluation_id)=(t,evaluation)
    JOIN clockgrove.agent_runs r ON (r.tenant_id,r.run_id)=(s.tenant_id,s.run_id)
    JOIN clockgrove.actor_policy_bindings b ON (b.tenant_id,b.world_id,b.timeline_id,b.actor_id,b.artifact_hash)
      =(t,w,tl,r.actor_id,receipt->>'artifactHash') AND b.binding_id=receipt->>'bindingId'
    JOIN clockgrove.actor_documents d ON (d.tenant_id,d.document_id,d.actor_id)=(t,b.source_document_id,b.actor_id)
    JOIN clockgrove.actor_document_versions v ON (v.tenant_id,v.document_id,v.version)=(t,b.source_document_id,b.source_version)
   WHERE (i.tenant_id,i.world_id,i.timeline_id,i.space_id,i.principal_id)=(t,w,preview,sp,clockgrove.runtime_principal_id())
     AND i.subject='counterfactual-why' AND i.decision='allow' AND receipt->>'evaluationId'=evaluation
     AND receipt->>'actualOutcome' IS NOT NULL AND receipt->>'hypotheticalOutcome' IS NOT NULL
     AND d.state='active' AND v.state='active' AND NOT v.summary_withheld
     AND clockgrove.runtime_actor_participant(t,w,tl,r.actor_id)
     AND (d.session_id IS NULL OR clockgrove.runtime_conversation_participant(t,d.session_id))
     AND clockgrove.policy_counterfactual_preview(t,w,tl,sp,member,preview,r.run_id,evaluation)
   ORDER BY i.access_id DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION clockgrove.recorded_policy_comparison(text,text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.recorded_policy_comparison(text,text,text,text,text,text,text) TO clockgrove_runtime;

-- Scoring inputs are private command evidence. Retention here makes no claim that a draft read cognition.
CREATE TABLE clockgrove.decision_utility_inputs (
  tenant_id text NOT NULL,
  timeline_id text NOT NULL,
  partition_id text NOT NULL,
  command_id text NOT NULL,
  draft_index integer NOT NULL CHECK (draft_index >= 0),
  principal_id text NOT NULL,
  authority_decision_id text NOT NULL,
  document jsonb NOT NULL CHECK (jsonb_typeof(document)='array'),
  input_hash text NOT NULL CHECK (input_hash ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (tenant_id,command_id,draft_index),
  FOREIGN KEY (tenant_id,timeline_id,partition_id) REFERENCES clockgrove.partition_states(tenant_id,timeline_id,partition_id),
  FOREIGN KEY (tenant_id,authority_decision_id,command_id) REFERENCES clockgrove.authority_decisions(tenant_id,authority_decision_id,command_id)
);
ALTER TABLE clockgrove.decision_utility_inputs ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.decision_utility_inputs FORCE ROW LEVEL SECURITY;
GRANT SELECT,INSERT ON clockgrove.decision_utility_inputs TO clockgrove_runtime;
CREATE POLICY decision_utility_inputs_reader ON clockgrove.decision_utility_inputs FOR SELECT USING
 (clockgrove.runtime_can_access(tenant_id,'private_cognition'));
CREATE POLICY decision_utility_inputs_writer ON clockgrove.decision_utility_inputs FOR INSERT WITH CHECK
 (clockgrove.runtime_can_access(tenant_id,'private_cognition') AND principal_id=clockgrove.runtime_principal_id()
  AND EXISTS (SELECT 1 FROM clockgrove.authority_decisions a
    WHERE (a.tenant_id,a.command_id,a.authority_decision_id,a.timeline_id) =
      (decision_utility_inputs.tenant_id,decision_utility_inputs.command_id,decision_utility_inputs.authority_decision_id,decision_utility_inputs.timeline_id)
    AND a.outcome='allow' AND a.xmin::text::bigint=pg_current_xact_id()::text::bigint % 4294967296));
CREATE TRIGGER decision_utility_inputs_immutable_rows BEFORE DELETE OR UPDATE ON clockgrove.decision_utility_inputs
  FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER decision_utility_inputs_no_truncate BEFORE TRUNCATE ON clockgrove.decision_utility_inputs
  FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

-- The private decision row and the child snapshot use the original command transaction's xid.
CREATE FUNCTION clockgrove.utility_counterfactual_preview(t text,w text,tl text,sp text,
  member text,preview text,cid text,draft integer)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT t=clockgrove.runtime_tenant_id() AND clockgrove.runtime_can_access(t,'private_cognition')
    AND clockgrove.runtime_can_access(t,'operator_evidence') AND EXISTS (
      SELECT 1 FROM clockgrove.world_memberships m
        JOIN clockgrove.timelines child ON (child.tenant_id,child.world_id,child.parent_timeline_id)=(t,w,tl)
        JOIN clockgrove.fork_manifests cut ON (cut.tenant_id,cut.world_id,cut.branch_timeline_id)=(t,w,child.timeline_id)
        JOIN clockgrove.timeline_partitions p ON (p.tenant_id,p.world_id,p.timeline_id,p.space_id)=(t,w,tl,sp)
        JOIN clockgrove.decision_utility_inputs d ON (d.tenant_id,d.timeline_id,d.partition_id,d.command_id,d.draft_index)
          =(p.tenant_id,p.timeline_id,p.partition_id,cid,draft)
       WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.membership_id,m.principal_id)=(t,w,tl,sp,member,clockgrove.runtime_principal_id())
         AND m.revoked_at IS NULL AND m.banned_at IS NULL AND m.committed_at<=statement_timestamp()
         AND m.grants @> ARRAY['runtime:world-author','runtime:world-inspect']
         AND m.privacy_ceiling->'allowedCategories' ?& ARRAY['private_cognition','operator_evidence']
         AND child.timeline_id=preview AND child.kind='branch' AND child.state='active'
         AND pg_visible_in_snapshot(d.xmin::text::xid8,cut.barrier_snapshot))
$$;
REVOKE ALL ON FUNCTION clockgrove.utility_counterfactual_preview(text,text,text,text,text,text,text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.utility_counterfactual_preview(text,text,text,text,text,text,text,integer) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.recorded_utility_comparison(t text,w text,tl text,sp text,
  member text,preview text,cid text)
RETURNS TABLE(draft_index integer,selection text,actual text,hypothetical text,actual_hash text,hypothetical_hash text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT d.draft_index,receipt->>'selection',receipt->>'actualOutcome',receipt->>'hypotheticalOutcome',
      receipt->>'actual',receipt->>'hypothetical'
    FROM clockgrove.inspector_accesses i
    CROSS JOIN LATERAL (SELECT CASE WHEN i.subject='counterfactual-why' AND i.entry_id IS JSON OBJECT
         THEN i.entry_id::jsonb END AS receipt) parsed
    JOIN clockgrove.decision_utility_inputs d ON (d.tenant_id,d.timeline_id,d.command_id)=(t,tl,cid)
     AND to_jsonb(d.draft_index)=receipt->'draftIndex'
   WHERE (i.tenant_id,i.world_id,i.timeline_id,i.space_id,i.principal_id)=(t,w,preview,sp,clockgrove.runtime_principal_id())
     AND receipt->>'commandHash'=encode(sha256(convert_to(cid,'UTF8')),'hex')
     AND i.subject='counterfactual-why' AND i.decision='allow' AND receipt->>'evaluator'='clockgrove.routine-utility'
     AND clockgrove.utility_counterfactual_preview(t,w,tl,sp,member,preview,cid,d.draft_index)
   ORDER BY i.access_id DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION clockgrove.recorded_utility_comparison(text,text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.recorded_utility_comparison(text,text,text,text,text,text,text) TO clockgrove_runtime;

-- Render an already-authorized immutable edition from its structured advice. Raw evidence,
-- private citation IDs, and the consolidation record are absent from the recipient view.
CREATE FUNCTION clockgrove.recipient_guide_edition(author_id text, doc_id text, edition integer, evidence jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE STRICT SET search_path TO 'pg_catalog' AS $$
DECLARE
  sentence jsonb;
  citation text;
  visible jsonb := '[]';
  ordinals integer[];
  next_ordinal integer := 1;
  edition_view jsonb;
BEGIN
  IF evidence->'guide'->'audience' IS DISTINCT FROM jsonb_build_object('kind','actor','actorId',author_id)
    OR jsonb_typeof(evidence->'sentences') IS DISTINCT FROM 'array' THEN RETURN NULL; END IF;
  FOR sentence IN SELECT value FROM jsonb_array_elements(evidence->'sentences') LOOP
    ordinals := ARRAY[]::integer[];
    FOR citation IN SELECT value FROM jsonb_array_elements_text(sentence->'cites') LOOP
      ordinals := array_append(ordinals, next_ordinal);
      next_ordinal := next_ordinal + 1;
    END LOOP;
    visible := visible || jsonb_build_array(jsonb_build_object(
      'text',sentence->'text','confidence',sentence->'confidence',
      'limits',sentence->'limits','citationOrdinals',ordinals));
  END LOOP;
  edition_view := jsonb_build_object('authorActorId',author_id,'documentId',doc_id,'version',edition,
    'title',evidence->'guide'->'title',
    'changes',jsonb_build_object('what',evidence->'guide'->'changes'->'what','why',evidence->'guide'->'changes'->'why'),
    'sentences',visible);
  -- An author may have included one of the private source IDs in an otherwise valid advice field.
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(evidence->'sentences') s
    CROSS JOIN LATERAL jsonb_array_elements_text(s->'cites') ref(id)
    WHERE EXISTS (SELECT 1 FROM jsonb_path_query(edition_view,'$.** ? (@.type() == "string")') rendered
      WHERE strpos(rendered #>> '{}',ref.id)>0)
  ) THEN RETURN NULL; END IF;
  RETURN edition_view;
END $$;

-- The same exact candidate must still be readable for this session. This cannot make a
-- private, undeclared edition discoverable or read the author's raw document on the kit's behalf.
CREATE FUNCTION clockgrove.session_recipient_guide(t text, session_key text, doc_id text, edition integer)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
  SELECT clockgrove.recipient_guide_edition(d.actor_id,d.document_id,v.version,v.summary_evidence)
    FROM clockgrove.conversation_sessions s
    JOIN clockgrove.actor_documents d ON d.tenant_id=s.tenant_id AND d.world_id=s.world_id
      AND d.timeline_id=s.timeline_id AND d.document_id=doc_id AND d.kind='field-guide'
    JOIN clockgrove.actor_document_versions v ON v.tenant_id=d.tenant_id AND v.document_id=d.document_id
      AND v.version=edition AND NOT v.summary_withheld
   WHERE s.tenant_id=t AND s.session_id=session_key AND s.state<>'deleted'
     AND d.state='active' AND v.state='active' AND d.actor_id<>s.actor_id
     AND clockgrove.runtime_can_access(t,'conversation')
     AND clockgrove.runtime_conversation_participant(t,session_key)
     AND EXISTS (SELECT 1 FROM clockgrove.world_memberships m WHERE m.tenant_id=t
       AND m.world_id=s.world_id AND m.timeline_id=s.timeline_id AND m.space_id=s.space_id
       AND m.principal_id=clockgrove.runtime_principal_id() AND m.revoked_at IS NULL
       AND m.committed_at<=statement_timestamp() AND 'runtime:world-observe'=ANY(m.grants)
       AND m.privacy_ceiling->'allowedCategories' ? 'conversation')
     AND NOT EXISTS (SELECT 1 FROM clockgrove.actor_capability_policy(t,s.world_id,s.timeline_id,s.actor_id) p
       WHERE 'guide.read'=ANY(p.revoked_capabilities))
     AND EXISTS (SELECT 1 FROM clockgrove.session_guide_grants(t,session_key,doc_id,edition))

$$;
REVOKE ALL ON FUNCTION clockgrove.recipient_guide_edition(text,text,integer,jsonb),
  clockgrove.session_recipient_guide(text,text,text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.session_recipient_guide(text,text,text,integer) TO clockgrove_runtime;

-- An ordinal addresses one occurrence in the exact edition's advice. Only the caller's own
-- public-scene authorization can reveal the recorded public source. Private evidence stays opaque.
CREATE FUNCTION clockgrove.session_recipient_guide_citation(t text,session_key text,doc_id text,edition integer,ordinal integer)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
  WITH approved AS MATERIALIZED (
    SELECT s.world_id,s.timeline_id,s.space_id,v.summary_evidence,job.manifest
      FROM clockgrove.conversation_sessions s
      JOIN clockgrove.actor_document_versions v ON v.tenant_id=s.tenant_id AND v.world_id=s.world_id
        AND v.timeline_id=s.timeline_id AND v.document_id=doc_id AND v.version=edition
      JOIN clockgrove.consolidation_jobs job ON job.tenant_id=v.tenant_id AND job.world_id=v.world_id
        AND job.timeline_id=v.timeline_id AND job.consolidation_id=v.summary_evidence->>'consolidationId'
     WHERE s.tenant_id=t AND s.session_id=session_key AND ordinal>0
       AND clockgrove.session_recipient_guide(t,session_key,doc_id,edition) IS NOT NULL
  ), citations AS (
    SELECT a.world_id,a.timeline_id,a.space_id,a.manifest,ref.id,
      row_number() OVER (ORDER BY sentence.idx,ref.idx) AS n
      FROM approved a
      CROSS JOIN LATERAL jsonb_array_elements(a.summary_evidence->'sentences') WITH ORDINALITY sentence(body,idx)
      CROSS JOIN LATERAL jsonb_array_elements_text(sentence.body->'cites') WITH ORDINALITY ref(id,idx)
  )
  SELECT CASE WHEN exposed.record IS NULL THEN jsonb_build_object('citationOrdinal',ordinal,'visibility','withheld')
    ELSE jsonb_build_object('citationOrdinal',ordinal,'visibility','available','source',exposed.record) END
    FROM citations c LEFT JOIN LATERAL (
      SELECT jsonb_build_object('eventId',e.event_id,'type',e.event_type,'payload',e.payload) AS record
        FROM jsonb_array_elements(c.manifest->'publicSources') item JOIN clockgrove.events e
          ON e.tenant_id=t AND e.world_id=c.world_id AND e.timeline_id=c.timeline_id
          AND e.event_id=c.id AND e.payload_hash=item->>'payloadHash' AND e.privacy_class='public_scene'
       WHERE item->>'eventId'=c.id AND clockgrove.shared_consolidation_source(t,c.world_id,c.timeline_id,
         c.space_id,'world',c.world_id,c.id,e.payload_hash)
    ) exposed ON true WHERE c.n=ordinal
$$;
REVOKE ALL ON FUNCTION clockgrove.session_recipient_guide_citation(text,text,text,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.session_recipient_guide_citation(text,text,text,integer,integer) TO clockgrove_runtime;

-- Source-bearing grant and withdrawal events remain private to their writer and protected inspectors.
CREATE POLICY guide_audit_reader ON clockgrove.cognitive_events AS RESTRICTIVE FOR SELECT USING (
  event_type NOT IN ('FieldGuideShared','FieldGuideShareRevoked')
  OR principal_id=clockgrove.runtime_principal_id() OR clockgrove.runtime_principal_id()='system:world:'||world_id
  OR (clockgrove.runtime_can_access(tenant_id,'operator_evidence')
    AND clockgrove.runtime_world_cognition_reader(tenant_id,world_id)));

-- Only the guarded procedure below appends these two types. Normal runtime INSERT cannot take this route.
CREATE POLICY governed_guide_writer ON clockgrove.cognitive_events FOR INSERT WITH CHECK (
  event_type IN ('FieldGuideShared','FieldGuideShareRevoked') AND principal_id=clockgrove.runtime_principal_id()
  AND current_user=pg_get_userbyid((SELECT nspowner FROM pg_namespace WHERE nspname='clockgrove')));

CREATE INDEX guide_shares_by_recipient ON clockgrove.cognitive_events USING gin ((payload->'recipientActorIds'))
  WHERE event_type='FieldGuideShared';
CREATE INDEX guide_share_changes ON clockgrove.cognitive_events(tenant_id,world_id,timeline_id,actor_id,(payload->>'shareId'))
  WHERE event_type IN ('FieldGuideShared','FieldGuideShareRevoked');

CREATE FUNCTION clockgrove.session_guide_grants(t text,session_key text,requested_doc text DEFAULT NULL,requested_edition integer DEFAULT NULL)
RETURNS TABLE(document_id text,edition integer,share_id text) LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO 'pg_catalog','clockgrove' AS $$
  SELECT DISTINCT ON (d.document_id,v.version) d.document_id,v.version,g.event_id
  FROM clockgrove.conversation_sessions s
  JOIN clockgrove.cognitive_events g ON g.tenant_id=s.tenant_id AND g.world_id=s.world_id
    AND g.timeline_id=s.timeline_id AND g.event_type='FieldGuideShared'
    AND (g.payload->'recipientActorIds') ? s.actor_id AND g.actor_id<>s.actor_id
  JOIN clockgrove.actor_documents d ON d.tenant_id=t AND d.world_id=s.world_id AND d.timeline_id=s.timeline_id
    AND d.actor_id=g.actor_id AND d.document_id=g.payload->>'documentId' AND d.kind='field-guide' AND d.state='active'
  JOIN clockgrove.actor_document_versions v ON v.tenant_id=t AND v.document_id=d.document_id
    AND to_jsonb(v.version)=g.payload->'version' AND v.state='active' AND NOT v.summary_withheld
  WHERE s.tenant_id=t AND s.session_id=session_key AND s.state='active'
    AND (requested_doc IS NULL OR d.document_id=requested_doc) AND (requested_edition IS NULL OR v.version=requested_edition)
    AND clockgrove.runtime_can_access(t,'conversation') AND clockgrove.runtime_conversation_participant(t,session_key)
    AND EXISTS (SELECT 1 FROM clockgrove.world_memberships m WHERE m.tenant_id=t AND m.world_id=s.world_id
      AND m.timeline_id=s.timeline_id AND m.space_id=s.space_id AND m.principal_id=clockgrove.runtime_principal_id()
      AND m.revoked_at IS NULL AND m.committed_at<=statement_timestamp() AND 'runtime:world-observe'=ANY(m.grants)
      AND m.privacy_ceiling->'allowedCategories' ? 'conversation')
    AND NOT EXISTS (SELECT 1 FROM clockgrove.actor_capability_policy(t,s.world_id,s.timeline_id,s.actor_id) p
      WHERE 'guide.read'=ANY(p.revoked_capabilities))
     AND EXISTS (SELECT 1 FROM clockgrove.consolidation_jobs job
       WHERE job.tenant_id=t AND job.world_id=s.world_id AND job.timeline_id=s.timeline_id
         AND job.actor_id=d.actor_id AND job.consolidation_id=v.summary_evidence->>'consolidationId'
         AND job.state='committed' AND jsonb_array_length(job.manifest->'items')>0
         AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(
           (job.manifest->'items') || coalesce(job.manifest->'publicSources','[]')) item
           WHERE NOT clockgrove.consolidation_source_retained(t,s.world_id,s.timeline_id,
             item->>'eventId',item->>'payloadHash')))
    AND NOT EXISTS (SELECT 1 FROM clockgrove.cognitive_events r WHERE r.tenant_id=t AND r.world_id=g.world_id
      AND r.timeline_id=g.timeline_id AND r.actor_id=g.actor_id AND r.event_type='FieldGuideShareRevoked'
      AND r.payload->>'shareId'=g.payload->>'shareId')
  ORDER BY d.document_id,v.version,g.actor_sequence DESC LIMIT 256
$$;
REVOKE ALL ON FUNCTION clockgrove.session_guide_grants(text,text,text,integer) FROM PUBLIC;

-- Resolve the actual actor IDs of this world's materialized timeline from the same physical entities
-- the interaction service uses. The canonical state identifies actors by their needs component.
CREATE FUNCTION clockgrove.guide_audience_present(t text,w text,tl text,ids jsonb)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
  WITH actors AS (
    SELECT object.value->1->>1 AS id
      FROM clockgrove.partition_states partition
      CROSS JOIN LATERAL jsonb_array_elements(partition.document->1) state(value)
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN state.value->>0='state' THEN state.value->1->1 ELSE '[]' END) field(value)
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN field.value->>0='entities' THEN field.value->1->1 ELSE '[]' END) entity(value)
      CROSS JOIN LATERAL jsonb_array_elements(entity.value->1) object(value)
     WHERE partition.tenant_id=t AND partition.world_id=w AND partition.timeline_id=tl
       AND state.value->>0='state' AND field.value->>0='entities' AND object.value->>0='objectId'
       AND EXISTS (SELECT 1 FROM jsonb_array_elements(entity.value->1) prop WHERE prop->>0='needs')
  )
  SELECT NOT EXISTS (SELECT id FROM jsonb_array_elements_text(ids) declared(id) EXCEPT SELECT id FROM actors)
$$;
REVOKE ALL ON FUNCTION clockgrove.guide_audience_present(text,text,text,jsonb) FROM PUBLIC;

-- The caller cannot supply the actor, principal, world, timeline, audit ID or provenance source.
-- The private plan binds the exact sealed model proposal to its eligible author and audience.
CREATE FUNCTION clockgrove.prepare_guide_turn(t text,session_key text,msg text,checkpoint text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
DECLARE
  proposal jsonb := checkpoint::jsonb;
  tool text := proposal->>'capability';
  args jsonb := proposal->'input';
  session clockgrove.conversation_sessions%ROWTYPE;
  principal text := clockgrove.runtime_principal_id();
  action_key text := encode(sha256(convert_to(jsonb_build_array(t,session_key,msg)::text,'UTF8')),'hex');
  fingerprint text := encode(sha256(convert_to(jsonb_build_array(tool,args)::text,'UTF8')),'hex');
  command_key text := 'guide-turn:'||action_key;
  existing record;
  source_event text;
  source_revision bigint;
  event_kind text;
  event_key text;
  payload jsonb;
  sim_time bigint;
BEGIN
  IF tool NOT IN ('guide.share','guide.revoke') OR jsonb_typeof(args) IS DISTINCT FROM 'object'
    OR NOT clockgrove.runtime_can_access(t,'conversation') OR NOT clockgrove.runtime_conversation_participant(t,session_key)
    THEN RETURN NULL; END IF;
  SELECT s.* INTO session FROM clockgrove.conversation_sessions s
    JOIN clockgrove.conversation_turn_fibers f ON f.tenant_id=s.tenant_id AND f.session_id=s.session_id
     AND f.world_id=s.world_id AND f.timeline_id=s.timeline_id AND f.actor_id=s.actor_id
   WHERE s.tenant_id=t AND s.session_id=session_key AND s.state='active' AND f.message_id=msg
     AND f.principal_id=principal AND f.phase='proposal_validating'
     AND right(f.proposal_artifact_id,65)=':'||encode(sha256(convert_to(
       left(f.proposal_artifact_id,-65)||chr(10)||checkpoint,'UTF8')),'hex');
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF NOT EXISTS (SELECT 1 FROM clockgrove.world_memberships m WHERE m.tenant_id=t AND m.world_id=session.world_id
     AND m.timeline_id=session.timeline_id AND m.space_id=session.space_id AND m.principal_id=principal
     AND m.revoked_at IS NULL AND m.committed_at<=statement_timestamp() AND 'runtime:world-command'=ANY(m.grants)
     AND m.privacy_ceiling->'allowedCategories' ? 'conversation')
     OR EXISTS (SELECT 1 FROM clockgrove.actor_capability_policy(t,session.world_id,session.timeline_id,session.actor_id) p
       WHERE NOT p.owned OR tool=ANY(p.revoked_capabilities)) THEN RETURN NULL; END IF;

  SELECT receipt.result,decision.inputs,decision.attribution INTO existing
    FROM clockgrove.command_receipts receipt JOIN clockgrove.authority_decisions decision
      ON decision.tenant_id=t AND decision.command_id=receipt.command_id
     AND decision.authority_decision_id=receipt.authority_decision_id AND decision.outcome='allow'
   WHERE receipt.tenant_id=t AND receipt.command_id=command_key AND receipt.status='committed'
     AND decision.world_id=session.world_id AND decision.timeline_id=session.timeline_id;
  IF FOUND THEN
    IF existing.inputs->>'guideRequestHash'=fingerprint AND existing.attribution->>'principalId'=principal
     AND existing.attribution->>'effectiveActorId'=session.actor_id THEN
      RETURN jsonb_build_object('committed',existing.result);
    END IF;
    RETURN NULL;
  END IF;
  IF tool='guide.share' THEN
    IF args - ARRAY['documentId','version','audienceActorIds','recipientActorIds'] <> '{}'::jsonb THEN RETURN NULL; END IF;
    event_kind := 'FieldGuideShared';
    event_key := 'guide-share:'||action_key;
    SELECT c.event_id,c.actor_sequence INTO source_event,source_revision
      FROM clockgrove.actor_documents d JOIN clockgrove.actor_document_versions v
        ON v.tenant_id=d.tenant_id AND v.document_id=d.document_id AND to_jsonb(v.version)=args->'version'
      JOIN clockgrove.cognitive_events c ON c.tenant_id=t AND c.world_id=d.world_id AND c.timeline_id=d.timeline_id
        AND c.actor_id=d.actor_id AND c.event_type='ConsolidationRecorded' AND c.event_id=v.summary_evidence->>'consolidationId'
     WHERE d.tenant_id=t AND d.world_id=session.world_id AND d.timeline_id=session.timeline_id AND d.actor_id=session.actor_id
       AND d.document_id=args->>'documentId' AND d.kind='field-guide' AND d.state='active' AND v.state='active'
       AND NOT v.summary_withheld AND v.summary_evidence ? 'guide'
       AND EXISTS (SELECT 1 FROM clockgrove.consolidation_jobs j WHERE j.tenant_id=t AND j.world_id=d.world_id
         AND j.timeline_id=d.timeline_id AND j.actor_id=d.actor_id AND j.consolidation_id=c.event_id AND j.state='committed'
         AND jsonb_array_length(j.manifest->'items')>0 AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(
          (j.manifest->'items')||coalesce(j.manifest->'publicSources','[]')) item WHERE NOT clockgrove.consolidation_source_retained(
          t,d.world_id,d.timeline_id,item->>'eventId',item->>'payloadHash')));
    payload := args||jsonb_build_object('shareId',event_key);
  ELSE
    IF args - 'shareId' <> '{}'::jsonb THEN RETURN NULL; END IF;
    event_kind := 'FieldGuideShareRevoked';
    event_key := 'guide-revoke:'||action_key;
    SELECT c.event_id,c.actor_sequence INTO source_event,source_revision
      FROM clockgrove.cognitive_events c WHERE c.tenant_id=t AND c.world_id=session.world_id
       AND c.timeline_id=session.timeline_id AND c.actor_id=session.actor_id AND c.principal_id=principal
       AND c.event_type='FieldGuideShared' AND c.payload->>'shareId'=args->>'shareId'
       AND NOT EXISTS (SELECT 1 FROM clockgrove.cognitive_events r WHERE r.tenant_id=t AND r.world_id=c.world_id
         AND r.timeline_id=c.timeline_id AND r.actor_id=c.actor_id AND r.event_type='FieldGuideShareRevoked'
         AND r.payload->>'shareId'=c.payload->>'shareId');
    payload := args;
  END IF;
  IF source_event IS NULL THEN RETURN NULL; END IF;
  payload := payload || jsonb_build_object('provenance',jsonb_build_object('ownerActorId',session.actor_id,
    'acquisition','document-tool','epistemic','direct','policyVersion','field-guide-sharing@1','modelVersion','none',
    'sources',jsonb_build_array(jsonb_build_object('kind','event','id',source_event,'revision',source_revision))));
  IF NOT clockgrove.cognitive_event_payload_valid(event_kind,session.actor_id,payload) THEN RETURN NULL; END IF;
  IF tool='guide.share' AND NOT clockgrove.guide_audience_present(t,session.world_id,session.timeline_id,args->'audienceActorIds')
     THEN RETURN NULL; END IF;
  SELECT p.simulation_time INTO sim_time FROM clockgrove.partition_states p WHERE p.tenant_id=t AND p.world_id=session.world_id
    AND p.timeline_id=session.timeline_id AND p.partition_id=session.partition_id;
  IF sim_time IS NULL THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('eventId',event_key,'eventType',event_kind,'payload',payload,'commandId',command_key,
    'fingerprint',fingerprint,'scope',jsonb_build_object('worldId',session.world_id,'timelineId',session.timeline_id,
    'spaceId',session.space_id,'actorId',session.actor_id),'simulationTime',sim_time);
END $$;

-- The bounded guide event contains strings, safe integers, arrays and fixed ASCII record keys.
-- Encode exactly these types using clockgrove-canonical-v1 before hashing the persisted evidence.
CREATE FUNCTION clockgrove.guide_canonical_node(v jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE STRICT SET search_path TO 'pg_catalog','clockgrove' AS $$
DECLARE body text;
BEGIN
  CASE jsonb_typeof(v)
    WHEN 'string' THEN RETURN '["string",'||v::text||']';
    WHEN 'number' THEN RETURN '["integer",'||to_json(trunc((v #>> '{}')::numeric)::text)::text||']';
    WHEN 'array' THEN
      SELECT string_agg(clockgrove.guide_canonical_node(item),',' ORDER BY idx) INTO body
      FROM jsonb_array_elements(v) WITH ORDINALITY AS items(item,idx);
      RETURN '["array",['||coalesce(body,'')||']]';
    WHEN 'object' THEN
      SELECT string_agg('['||to_json(key)::text||','||clockgrove.guide_canonical_node(value)||']',',' ORDER BY key COLLATE "C")
        INTO body FROM jsonb_each(v);
      RETURN '["record",['||coalesce(body,'')||']]';
    ELSE RAISE EXCEPTION 'unsupported guide payload value';
  END CASE;
END $$;
REVOKE ALL ON FUNCTION clockgrove.guide_canonical_node(jsonb) FROM PUBLIC;

CREATE FUNCTION clockgrove.write_guide_turn(t text,session_key text,msg text,checkpoint text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
DECLARE
  operation jsonb;
  expected jsonb;
  content_hash text;
  tool text := checkpoint::jsonb->>'capability';
  principal text := clockgrove.runtime_principal_id();
  scope jsonb;
  command_key text;
  decision_key text;
  attribution jsonb;
  result_value jsonb;
  next_owner record;
  bytes bytea;
  next_sequence bigint;
BEGIN
  SELECT s.actor_id,s.world_id,s.timeline_id INTO next_owner FROM clockgrove.conversation_sessions s
    WHERE s.tenant_id=t AND s.session_id=session_key AND clockgrove.runtime_conversation_participant(t,session_key);
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('cognitive:'||t||':'||next_owner.world_id||':'||
    next_owner.timeline_id||':'||next_owner.actor_id,0));
  operation := clockgrove.prepare_guide_turn(t,session_key,msg,checkpoint);
  IF operation IS NULL THEN RETURN NULL; END IF;
  IF operation ? 'committed' THEN RETURN operation->'committed'; END IF;
  expected := operation->'payload';
  content_hash := 'sha256:'||encode(sha256(convert_to('["clockgrove-canonical-v1",'||clockgrove.guide_canonical_node(expected)||']','UTF8')),'hex');
  scope := operation->'scope';
  command_key := operation->>'commandId';
  decision_key := 'authority:'||command_key;
  attribution := jsonb_build_object('principalId',principal,'effectiveActorId',scope->>'actorId','causalRootActionId',command_key);
  result_value := jsonb_build_object('shareId',expected->>'shareId');
  bytes := convert_to(operation->>'fingerprint','UTF8');
  INSERT INTO clockgrove.actor_activation_policies(tenant_id,world_id,timeline_id,actor_id,principal_id,space_id,event_cursor_transaction)
    VALUES(t,scope->>'worldId',scope->>'timelineId',scope->>'actorId',principal,scope->>'spaceId',pg_snapshot_xmax(pg_current_snapshot()))
    ON CONFLICT DO NOTHING;
  IF NOT EXISTS (SELECT 1 FROM clockgrove.actor_capability_policy(t,scope->>'worldId',scope->>'timelineId',scope->>'actorId') p
    WHERE p.owned AND NOT tool=ANY(p.revoked_capabilities)) THEN RETURN NULL; END IF;
  INSERT INTO clockgrove.command_receipts(tenant_id,command_id,request_hash,command_bytes,target_address,routed_space_id,
    status,provenance,attribution,action_id,correlation_id,expected)
    VALUES(t,command_key,'sha256:'||encode(sha256(bytes),'hex'),bytes,jsonb_build_object('version',1,'tenantId',t,
      'worldId',scope->>'worldId','timelineId',scope->>'timelineId','kind','space','id',scope->>'spaceId'),
      scope->>'spaceId','pending','attributed',attribution,command_key,command_key,'{}');
  INSERT INTO clockgrove.authority_decisions(tenant_id,authority_decision_id,command_id,outcome,world_id,timeline_id,action_id,attribution,inputs)
    VALUES(t,decision_key,command_key,'allow',scope->>'worldId',scope->>'timelineId',command_key,attribution,
      jsonb_build_object('capability',tool,'guideRequestHash',operation->>'fingerprint'));
  SELECT coalesce(max(actor_sequence),0)+1 INTO next_sequence FROM clockgrove.cognitive_events WHERE tenant_id=t
    AND world_id=scope->>'worldId' AND timeline_id=scope->>'timelineId' AND actor_id=scope->>'actorId';
  INSERT INTO clockgrove.cognitive_events(tenant_id,world_id,timeline_id,actor_id,actor_sequence,event_id,event_type,
    schema_version,simulation_time,privacy_class,payload,payload_hash,principal_id,command_id,authority_decision_id)
    VALUES(t,scope->>'worldId',scope->>'timelineId',scope->>'actorId',next_sequence,operation->>'eventId',operation->>'eventType',
      1,(operation->>'simulationTime')::bigint,'private_cognition',expected,content_hash,principal,command_key,decision_key);
  UPDATE clockgrove.command_receipts SET status='committed',authority_decision_id=decision_key,committed_at=statement_timestamp(),
    result=result_value WHERE tenant_id=t AND command_id=command_key;
  RETURN result_value;
END $$;
REVOKE ALL ON FUNCTION clockgrove.prepare_guide_turn(text,text,text,text),clockgrove.write_guide_turn(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.write_guide_turn(text,text,text,text) TO clockgrove_runtime;

-- A sealed read offers one immutable edition to a recipient. Only its successfully recorded
-- run step admits that observation to the world-system perception queue.
CREATE TABLE clockgrove.guide_readings (
  tenant_id text NOT NULL, world_id text NOT NULL, timeline_id text NOT NULL,
  partition_id text NOT NULL, space_id text NOT NULL, actor_id text NOT NULL,
  session_id text NOT NULL, run_id text NOT NULL, share_id text NOT NULL,
  author_id text NOT NULL, document_id text NOT NULL, edition integer NOT NULL,
  share_sequence bigint NOT NULL, source_revision bigint NOT NULL, covered_sequence bigint NOT NULL, simulation_time bigint NOT NULL, claims jsonb NOT NULL,
  state text NOT NULL DEFAULT 'offered' CHECK (state IN ('offered','read','processed')),
  applied_sequence bigint, CHECK ((state='processed')=(applied_sequence IS NOT NULL)),
  PRIMARY KEY (tenant_id,session_id,run_id),
  FOREIGN KEY (tenant_id,share_id) REFERENCES clockgrove.cognitive_events(tenant_id,event_id)
);
CREATE INDEX pending_guide_readings ON clockgrove.guide_readings
  (tenant_id,world_id,timeline_id,partition_id,source_revision,run_id) WHERE state='read';
CREATE INDEX processed_guide_readings ON clockgrove.guide_readings
  (tenant_id,world_id,timeline_id,partition_id,applied_sequence,source_revision,run_id) WHERE state='processed';
ALTER TABLE clockgrove.guide_readings ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.guide_readings FORCE ROW LEVEL SECURITY;
GRANT SELECT,UPDATE(state,applied_sequence) ON clockgrove.guide_readings TO clockgrove_runtime;
CREATE POLICY guide_reading_system_reader ON clockgrove.guide_readings FOR SELECT USING
 (clockgrove.runtime_world_cognition_reader(tenant_id,world_id) AND clockgrove.runtime_principal_id()='system:world:'||world_id);
CREATE POLICY guide_reading_system_complete ON clockgrove.guide_readings FOR UPDATE USING
 (clockgrove.runtime_world_cognition_reader(tenant_id,world_id) AND clockgrove.runtime_principal_id()='system:world:'||world_id AND state='read')
 WITH CHECK (state='processed' AND clockgrove.runtime_principal_id()='system:world:'||world_id);

-- Only literal, affirmative advice whose complete sentence states the cited typed proposition
-- teaches that proposition. Arbitrary historical prose remains visible on its original edition.
CREATE FUNCTION clockgrove.disclosed_guide_advice_v1(relation text,subject text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path TO pg_catalog AS $$
  SELECT CASE relation WHEN 'shelters' THEN 'Shelter in '||subject||'.'
    WHEN 'relieves-hunger' THEN 'Eat from '||subject||' when hungry.'
    WHEN 'relieves-thirst' THEN 'Drink from '||subject||' when thirsty.' END
$$;
REVOKE ALL ON FUNCTION clockgrove.disclosed_guide_advice_v1(text,text) FROM PUBLIC;

CREATE FUNCTION clockgrove.read_guide_turn(t text,sid text,msg text,checkpoint text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
DECLARE
  args jsonb := checkpoint::jsonb->'input';
  witness record;
  advice jsonb;
BEGIN
  IF checkpoint::jsonb->>'capability' IS DISTINCT FROM 'guide.read'
     OR args ? 'citationOrdinal' OR NOT clockgrove.runtime_conversation_participant(t,sid) THEN RETURN NULL; END IF;
  SELECT s.*,f.run_id,g.share_id INTO witness
    FROM clockgrove.conversation_sessions s JOIN clockgrove.conversation_turn_fibers f USING(tenant_id,session_id,world_id,timeline_id,actor_id)
    CROSS JOIN LATERAL clockgrove.session_guide_grants(t,sid,args->>'documentId',(args->>'version')::int) g
    WHERE s.tenant_id=t AND s.session_id=sid AND f.message_id=msg AND f.phase='proposal_validating'
      AND f.principal_id=clockgrove.runtime_principal_id() AND f.run_id IS NOT NULL AND
      right(f.proposal_artifact_id,65)=':'||encode(sha256(convert_to(left(f.proposal_artifact_id,-65)||chr(10)||checkpoint,'UTF8')),'hex');
  IF NOT FOUND THEN RETURN NULL; END IF;
  advice := clockgrove.session_recipient_guide(t,sid,args->>'documentId',(args->>'version')::int);
  IF advice IS NULL THEN RETURN NULL; END IF;
  INSERT INTO clockgrove.guide_readings(tenant_id,world_id,timeline_id,partition_id,space_id,actor_id,
      session_id,run_id,share_id,author_id,document_id,edition,share_sequence,source_revision,covered_sequence,simulation_time,claims)
    SELECT t,witness.world_id,witness.timeline_id,witness.partition_id,witness.space_id,witness.actor_id,
      sid,witness.run_id,witness.share_id,advice->>'authorActorId',v.document_id,v.version,g.actor_sequence,p.revision,p.covered_head_sequence,p.simulation_time,
      coalesce((SELECT jsonb_agg(c.claim ORDER BY c.claim::text) FROM (
        SELECT DISTINCT jsonb_build_object('subject',b.payload->'proposition'->'subject','relation',b.payload->'proposition'->'relation',
          'epistemic',b.payload->'provenance'->'epistemic','confidence',b.payload->'confidence') AS claim
          FROM jsonb_array_elements(v.summary_evidence->'sentences') sentence
          CROSS JOIN LATERAL jsonb_array_elements_text(sentence->'cites') ref(id)
          JOIN clockgrove.cognitive_events b ON b.tenant_id=t AND b.event_id=ref.id AND b.world_id=witness.world_id
            AND b.timeline_id=witness.timeline_id AND b.actor_id=advice->>'authorActorId'
            AND b.event_type='BeliefRevised' AND b.schema_version=2 AND b.principal_id='system:world:'||witness.world_id
            AND b.payload->>'status'='active' AND b.payload->>'evidence'='supports'
            AND b.payload->'proposition'->>'object'=b.actor_id
            AND (sentence->>'confidence')::integer>0
            AND sentence->>'text'=clockgrove.disclosed_guide_advice_v1(
              b.payload->'proposition'->>'relation',b.payload->'proposition'->>'subject')
      ) c),'[]'::jsonb)
    FROM clockgrove.partition_states p JOIN clockgrove.cognitive_events g ON g.tenant_id=t AND g.event_id=witness.share_id
    JOIN clockgrove.actor_document_versions v ON v.tenant_id=t AND v.document_id=args->>'documentId' AND v.version=(args->>'version')::int
    WHERE p.tenant_id=t AND p.world_id=witness.world_id AND p.timeline_id=witness.timeline_id AND p.partition_id=witness.partition_id
    ON CONFLICT (tenant_id,session_id,run_id) DO NOTHING;
  RETURN advice;
END $$;
REVOKE ALL ON FUNCTION clockgrove.read_guide_turn(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.read_guide_turn(text,text,text,text) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.admit_recorded_guide_read() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
BEGIN
  UPDATE clockgrove.guide_readings SET state='read'
   WHERE (tenant_id,session_id,run_id)=(NEW.tenant_id,NEW.session_id,NEW.run_id) AND state='offered'
     AND ((NEW.capability_evidence->'arguments'=jsonb_build_object('documentId',document_id,'version',edition)
     AND NEW.capability_evidence->'result'->>'authorActorId'=author_id
     AND NEW.capability_evidence->'result'->>'documentId'=document_id
     AND NEW.capability_evidence->'result'->'version'=to_jsonb(edition))
       OR (NEW.capability_evidence->'arguments'='{"truncated":true}'::jsonb AND NEW.capability_evidence->'result'='{"truncated":true}'::jsonb));
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION clockgrove.admit_recorded_guide_read() FROM PUBLIC;
CREATE TRIGGER record_successful_guide_read AFTER INSERT ON clockgrove.run_steps FOR EACH ROW
  WHEN (NEW.kind='world_command_proposal' AND NEW.tool='guide.read' AND NEW.status='succeeded')
  EXECUTE FUNCTION clockgrove.admit_recorded_guide_read();
