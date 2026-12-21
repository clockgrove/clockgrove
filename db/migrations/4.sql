CREATE SCHEMA clockgrove_release;

CREATE TABLE clockgrove_release.schema_upgrades (
    version integer PRIMARY KEY CHECK (version > 0),
    digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$')
);

CREATE TRIGGER schema_upgrades_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
    ON clockgrove_release.schema_upgrades FOR EACH STATEMENT
    EXECUTE FUNCTION clockgrove.reject_journal_mutation();

-- Rank visible memories by distance before the per-scope limit (#1753).
CREATE OR REPLACE FUNCTION clockgrove.actor_memory_accessible_episodes(row_tenant_id text, row_session_id text, requested_episode_ids text[]) RETURNS TABLE(source_id text)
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
   WHERE item.source_kind = 'episode' AND (item.epistemic = 'direct' OR (item.epistemic = 'hearsay' AND EXISTS (
         SELECT 1 FROM clockgrove.cognitive_events testimony
          WHERE testimony.tenant_id=item.tenant_id AND testimony.event_id=item.event_id
            AND testimony.payload->>'sourceEventType'='social.told')))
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

-- Only vector search may omit the lexical predicate. Testimony retains its hearsay provenance.
CREATE OR REPLACE FUNCTION clockgrove.actor_memory_matches_private(row_tenant_id text, row_session_id text, row_query text) RETURNS TABLE(event_id text)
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
   WHERE (row_query IS NULL OR item.search_vector @@ clockgrove.actor_memory_query(row_query))
     AND (item.source_kind = 'episode' AND (item.epistemic = 'direct' OR (row_query IS NULL AND item.epistemic = 'hearsay' AND EXISTS (
         SELECT 1 FROM clockgrove.cognitive_events testimony
          WHERE testimony.tenant_id=item.tenant_id AND testimony.event_id=item.event_id
            AND testimony.payload->>'sourceEventType'='social.told')))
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
REVOKE ALL ON FUNCTION clockgrove.actor_memory_matches_private(text,text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION clockgrove.actor_memory_matches(row_tenant_id text, row_session_id text, row_query text) RETURNS TABLE(event_id text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT event_id FROM clockgrove.actor_memory_matches_private(row_tenant_id,row_session_id,row_query)
   WHERE row_query IS NOT NULL
$$;

CREATE FUNCTION clockgrove.turn_vector_candidates(t text,sid text,scope_name text,q text,
 route_alias text,route_version text,query_embedding public.vector(1536),rules jsonb) RETURNS jsonb
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
DECLARE lexical jsonb; session_row clockgrove.conversation_sessions%ROWTYPE;
 result jsonb; expand_search boolean;
BEGIN
 IF scope_name IS NULL OR scope_name NOT IN ('actor','space','world')
  OR NOT clockgrove.has_runtime_context(t) OR NOT clockgrove.runtime_conversation_participant(t,sid)
  THEN RETURN '[]'::jsonb; END IF;
 SELECT * INTO session_row FROM clockgrove.conversation_sessions
 WHERE tenant_id=t AND session_id=sid AND state<>'deleted'
  AND clockgrove.runtime_can_access(tenant_id,privacy_class);
 IF NOT FOUND OR clockgrove.actor_is_dead(t,session_row.world_id,session_row.timeline_id,session_row.actor_id)
  THEN RETURN '[]'::jsonb; END IF;
 IF scope_name<>'actor' AND NOT clockgrove.turn_source_authorized(t,sid) THEN RETURN '[]'::jsonb; END IF;
 lexical := clockgrove.turn_retrieval_candidates_private(t,sid,scope_name,q);
 IF query_embedding IS NULL OR public.vector_norm(query_embedding)=0 THEN
  SELECT coalesce(jsonb_agg(value - '_origin_timeline' ORDER BY ordinal),'[]'::jsonb)
   INTO result FROM jsonb_array_elements(lexical) WITH ORDINALITY AS c(value,ordinal);
  RETURN result;
 END IF;

 -- Word buckets annotate the lexical fixture without changing its cached order.
 SELECT model<>'scripted/word-count-sha256-v1' INTO expand_search
 FROM clockgrove.embedding_routes
 WHERE tenant_id=t AND world_id=session_row.world_id AND alias=route_alias AND version=route_version;

 WITH authorized AS MATERIALIZED (
  SELECT i.* FROM clockgrove.actor_memory_matches_private(t,sid,NULL) m
   JOIN clockgrove.cognitive_search i ON i.tenant_id=t AND i.event_id=m.event_id
   WHERE expand_search AND scope_name='actor'
  UNION ALL
  SELECT i.* FROM clockgrove.cognitive_search i
   WHERE expand_search AND scope_name IN ('space','world')
    AND i.tenant_id=t AND i.world_id=session_row.world_id AND i.timeline_id=session_row.timeline_id
    AND i.source_kind='source' AND i.privacy_class IN ('public_scene','conversation','private_cognition')
    AND (CASE WHEN i.target_world THEN 'world' ELSE 'space' END)=scope_name
    AND (i.target_world OR session_row.space_id=ANY(i.target_space_ids))
    AND clockgrove.ingestion_source_search_readable(t,i.world_id,i.timeline_id,i.source_id,i.privacy_class,NULL)
    AND clockgrove.ingestion_source_search_readable(t,i.world_id,i.timeline_id,i.source_id,i.privacy_class,session_row.space_id)
 ), cached AS (
  SELECT value-'_origin_timeline' AS candidate,
         coalesce(value->>'_origin_timeline',session_row.timeline_id) AS origin_timeline,
         ordinal FROM jsonb_array_elements(lexical) WITH ORDINALITY AS c(value,ordinal)
 ), eligible AS (
  SELECT * FROM cached
  UNION ALL
  SELECT jsonb_build_object('source_kind',i.source_kind,'source_id',i.source_id,'revision',i.revision,
           'byte_length',i.byte_length,'source_hash',i.source_hash,'scope',scope_name,
           'chunk_ordinal',i.chunk_ordinal,'disclosure_text',CASE WHEN scope_name='actor' THEN i.content END,
           'rank',round(ts_rank(i.search_vector,clockgrove.actor_memory_query(q))*1000000)::integer,
           'relationship',0),
         i.timeline_id,NULL::bigint
  FROM authorized i
  WHERE NOT EXISTS (SELECT 1 FROM cached c
    WHERE c.origin_timeline=i.timeline_id AND c.candidate->>'source_kind'=i.source_kind
     AND c.candidate->>'source_id'=i.source_id AND (c.candidate->>'revision')::integer=i.revision
     AND (c.candidate->>'chunk_ordinal')::integer IS NOT DISTINCT FROM i.chunk_ordinal)
 ), ranked AS (
  SELECT candidate,distance,
         row_number() OVER (ORDER BY CASE WHEN expand_search THEN distance ELSE ordinal END,
           (candidate->>'rank')::integer DESC,(candidate->>'relationship')::integer DESC,
           candidate->>'source_kind',candidate->>'source_id',
           (candidate->>'chunk_ordinal')::integer) AS position,
         policy.rule_id
  FROM eligible
  LEFT JOIN LATERAL (
   SELECT e.embedding OPERATOR(public.<=>) query_embedding AS distance,e.source_event_id
   FROM clockgrove.cognitive_embeddings e
   WHERE e.tenant_id=t AND e.world_id=session_row.world_id AND e.timeline_id=origin_timeline
    AND e.source_kind=candidate->>'source_kind' AND e.source_id=candidate->>'source_id'
    AND e.revision=(candidate->>'revision')::integer
    AND e.chunk_ordinal=coalesce((candidate->>'chunk_ordinal')::integer,0)
    AND e.source_hash=candidate->>'source_hash' AND e.alias=route_alias AND e.version=route_version
  ) AS matched ON true
  -- The subject of testimony is not necessarily a participant. Read only the
  -- public source event for this episode, never changing its indexed text/hash.
  LEFT JOIN LATERAL (
   SELECT field #>> '{1,1}' AS subject
   FROM clockgrove.cognitive_events c
   JOIN clockgrove.events e ON e.tenant_id=c.tenant_id AND e.world_id=c.world_id
    AND e.timeline_id=c.timeline_id AND e.event_id=c.payload->>'sourceEventId'
    AND e.event_type='social.told' AND e.privacy_class='public_scene'
   CROSS JOIN LATERAL jsonb_array_elements(e.payload #> '{kernelEvent,1}') member
   CROSS JOIN LATERAL jsonb_array_elements(
     CASE WHEN member->>0='payload' THEN member #> '{1,1}' END) field
   WHERE field->>0='subjectId' AND rules<>'[]'::jsonb AND candidate->>'source_kind'='episode'
    AND c.tenant_id=t AND c.event_id=matched.source_event_id AND c.actor_id=session_row.actor_id
    AND c.payload->>'sourceEventType'='social.told'
  ) testimony ON true
  -- Mirror withholdingRule: first matching kind and exact object selector.
  LEFT JOIN LATERAL (
   SELECT rule->>'id' AS rule_id FROM jsonb_array_elements(rules) WITH ORDINALITY AS r(rule,n)
   WHERE scope_name='actor'
    AND (NOT rule ? 'kinds' OR rule->'kinds' ? (candidate->>'source_kind'))
    AND (NOT rule ? 'about' OR rule->'about' ? testimony.subject
         OR rule->'about' ?| regexp_split_to_array(candidate->>'disclosure_text','\s+'))
   ORDER BY n LIMIT 1
  ) policy ON true
  WHERE ordinal IS NOT NULL OR distance IS NOT NULL
 ), nearest AS (
  -- Fill the menu first, then retain exclusion evidence in spare manifest slots.
  SELECT * FROM ranked ORDER BY rule_id IS NOT NULL,position LIMIT 20
 )
 SELECT coalesce(jsonb_agg(candidate
         || CASE WHEN distance IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('semantic',1-distance) END
         || CASE WHEN rule_id IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('withheld_by',rule_id) END
         ORDER BY position),'[]'::jsonb)
 INTO result FROM nearest;
 RETURN result;
END
$$;
REVOKE ALL ON FUNCTION clockgrove.turn_vector_candidates(text,text,text,text,text,text,public.vector,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.turn_vector_candidates(text,text,text,text,text,text,public.vector,jsonb) TO clockgrove_runtime;

CREATE OR REPLACE FUNCTION clockgrove.turn_vector_candidates(t text,sid text,scope_name text,q text,
 route_alias text,route_version text,query_embedding public.vector(1536)) RETURNS jsonb
 LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
 SELECT clockgrove.turn_vector_candidates(t,sid,scope_name,q,route_alias,route_version,query_embedding,'[]'::jsonb)
$$;
