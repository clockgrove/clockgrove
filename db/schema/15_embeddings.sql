-- Rebuildable, version-separated embeddings. Canonical memory and source records never change.
-- Dimension 1536 is the pinned Google route decision in issue #550 (2026-12-01).
SET search_path = '';

CREATE TABLE clockgrove.embedding_routes (
 tenant_id text NOT NULL, world_id text NOT NULL, alias text NOT NULL, version text NOT NULL,
 model text NOT NULL, dimension integer NOT NULL CHECK (dimension=1536),
 PRIMARY KEY (tenant_id,world_id,alias,version),
 UNIQUE (tenant_id,world_id,alias,version,model,dimension)
);
ALTER TABLE clockgrove.embedding_routes ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.embedding_routes FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.cognitive_embeddings (
 tenant_id text NOT NULL,
 world_id text NOT NULL,
 timeline_id text NOT NULL,
 source_event_id text NOT NULL,
 source_kind text NOT NULL CHECK (source_kind IN ('source','belief','episode')),
 source_id text NOT NULL,
 revision integer NOT NULL CHECK (revision>0),
 chunk_ordinal integer NOT NULL CHECK (chunk_ordinal>=0),
 source_hash text NOT NULL CHECK (source_hash ~ '^[0-9a-f]{64}$'),
 source_span jsonb NOT NULL CHECK (jsonb_typeof(source_span)='object'),
 alias text NOT NULL CHECK (length(alias) BETWEEN 1 AND 256),
 version text NOT NULL CHECK (length(version) BETWEEN 1 AND 256),
 model text NOT NULL CHECK (length(model) BETWEEN 1 AND 256),
 dimension integer NOT NULL CHECK (dimension=1536),
 embedding public.vector(1536) NOT NULL CHECK (public.vector_norm(embedding)>0),
 principal_id text NOT NULL CHECK (principal_id='system:world:'||world_id),
 FOREIGN KEY (tenant_id,source_event_id) REFERENCES clockgrove.cognitive_search(tenant_id,event_id) ON DELETE CASCADE,
 FOREIGN KEY (tenant_id,world_id,alias,version,model,dimension)
 REFERENCES clockgrove.embedding_routes(tenant_id,world_id,alias,version,model,dimension),
 PRIMARY KEY (tenant_id,world_id,timeline_id,source_kind,source_id,revision,chunk_ordinal,source_hash,alias,version)
);
CREATE INDEX cognitive_embeddings_source_event ON clockgrove.cognitive_embeddings(source_event_id,tenant_id);
ALTER TABLE clockgrove.cognitive_embeddings ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.cognitive_embeddings FORCE ROW LEVEL SECURITY;
CREATE FUNCTION clockgrove.write_cognitive_embedding(item jsonb) RETURNS boolean
 LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
DECLARE e clockgrove.cognitive_embeddings; inserted integer;
BEGIN
 e := jsonb_populate_record(NULL::clockgrove.cognitive_embeddings,item);
 SELECT i.event_id INTO e.source_event_id FROM clockgrove.cognitive_search i
  WHERE i.tenant_id=e.tenant_id AND i.world_id=e.world_id AND i.timeline_id=e.timeline_id
    AND clockgrove.runtime_principal_id()='system:world:'||e.world_id AND e.principal_id=clockgrove.runtime_principal_id()
    AND clockgrove.runtime_can_access(i.tenant_id,i.privacy_class)
    AND i.source_kind=e.source_kind AND i.source_id=e.source_id AND i.revision=e.revision
    AND coalesce(i.chunk_ordinal,0)=e.chunk_ordinal AND i.source_hash=e.source_hash;
 IF e.source_event_id IS NULL THEN
  RAISE EXCEPTION 'embedding write denied' USING ERRCODE='42501';
 END IF;
 INSERT INTO clockgrove.embedding_routes VALUES(e.tenant_id,e.world_id,e.alias,e.version,e.model,e.dimension)
 ON CONFLICT DO NOTHING;
 INSERT INTO clockgrove.cognitive_embeddings SELECT e.* ON CONFLICT DO NOTHING;
 GET DIAGNOSTICS inserted = ROW_COUNT;
 RETURN inserted=1;
END
$$;
REVOKE ALL ON FUNCTION clockgrove.write_cognitive_embedding(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.write_cognitive_embedding(jsonb) TO clockgrove_runtime;
-- No runtime table privileges: even a world system principal reads only authorized candidates.

-- References omitted from perception may withhold an episode, never select it.
CREATE FUNCTION clockgrove.episode_event_refs(t text,w text,tl text,episode jsonb) RETURNS text[]
 LANGUAGE sql STABLE SET search_path TO 'pg_catalog','clockgrove' AS $$
 SELECT ARRAY(
  SELECT ref FROM clockgrove.events e
  CROSS JOIN LATERAL unnest(CASE
   WHEN e.event_type IN ('VisitorSpeech','visitor.quiet') THEN ARRAY[e.payload #>> '{dialogue,residentId}']
   WHEN e.event_type='visitor.brought' THEN ARRAY[e.payload ->> 'objectId']
   WHEN e.event_type IN ('visitor.fastening','visitor.use','visitor.commons') AND e.payload ? 'work' THEN
    ARRAY[e.payload #>> '{work,targetId}',e.payload #>> '{work,toolId}']
   WHEN e.event_type='visitor.commons' AND e.payload #> '{miss,work}' IS NOT NULL THEN
    ARRAY[e.payload #>> '{miss,work,targetId}',e.payload #>> '{miss,work,toolId}']
   WHEN e.event_type='visitor.mobility' AND e.payload ? 'handling' THEN
    ARRAY[e.payload #>> '{action,objectId}',e.payload #>> '{action,containerId}',e.payload ->> 'barTarget']
   WHEN e.event_type='visitor.commons' AND e.payload ? 'handling' THEN
    ARRAY[e.payload #>> '{fact,gift,objectId}',e.payload #>> '{fact,objectId}']
   ELSE ARRAY(
    SELECT field #>> '{1,1}' FROM jsonb_array_elements(e.payload #> '{kernelEvent,1}') member
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN member->>0='payload' THEN member #> '{1,1}' END) field
    WHERE field->>0 IN ('objectId','subjectId')
   )
  END) ref
  WHERE e.tenant_id=t AND e.world_id=w AND e.timeline_id=tl AND e.event_id=episode->>'sourceEventId'
   AND e.event_type=episode->>'sourceEventType' AND e.privacy_class='public_scene'
   AND ref IS NOT NULL
 )
$$;
REVOKE ALL ON FUNCTION clockgrove.episode_event_refs(text,text,text,jsonb) FROM PUBLIC;

-- Recheck only cited episodes. Keep the selector IDs inside the policy decision.
CREATE FUNCTION clockgrove.actor_episode_rules(t text,sid text,ids text[],historical boolean,rules jsonb)
 RETURNS TABLE(source_id text,rule_id text)
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
 SELECT i.source_id, policy.rule_id
 FROM clockgrove.actor_memory_scope(t,sid,historical) s
 JOIN clockgrove.cognitive_search i ON i.tenant_id=t AND i.world_id=s.world_id
  AND i.timeline_id=s.timeline_id AND i.actor_id=s.actor_id AND i.actor_sequence<=s.through_sequence
 JOIN clockgrove.cognitive_events c ON c.tenant_id=i.tenant_id AND c.event_id=i.event_id
 CROSS JOIN LATERAL (
   SELECT rule->>'id' AS rule_id FROM jsonb_array_elements(rules) WITH ORDINALITY AS r(rule,n)
   WHERE (NOT rule ? 'kinds' OR rule->'kinds' ? 'episode')
    AND (NOT rule ? 'about' OR rule->'about' ?| regexp_split_to_array(i.content,'\s+')
         OR rule->'about' ?| clockgrove.episode_event_refs(t,i.world_id,i.timeline_id,c.payload))
   ORDER BY n LIMIT 1
 ) policy
 WHERE i.source_kind='episode' AND i.source_id=ANY(ids)
  AND clockgrove.runtime_can_access(t,'private_cognition')
  AND clockgrove.runtime_can_access(t,'conversation')
$$;
REVOKE ALL ON FUNCTION clockgrove.actor_episode_rules(text,text,text[],boolean,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.actor_episode_rules(text,text,text[],boolean,jsonb) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.turn_vector_candidates(t text,sid text,scope_name text,q text,
 route_alias text,route_version text,query_embedding public.vector(1536),rules jsonb,saved jsonb) RETURNS jsonb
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
 IF saved IS NOT NULL THEN
  -- Reauthorize a settled selection independently of the current ranking and route.
  lexical := '[]'::jsonb;
  expand_search := true;
  query_embedding := NULL;
 ELSE
  IF query_embedding IS NOT NULL THEN
   -- Word buckets annotate the lexical fixture without changing its cached order.
   SELECT model<>'scripted/word-count-sha256-v1' INTO expand_search
   FROM clockgrove.embedding_routes
   WHERE tenant_id=t AND world_id=session_row.world_id AND alias=route_alias AND version=route_version;
   -- Distinguish an absent projection route from a successful search with no matches.
   IF NOT FOUND THEN RETURN NULL; END IF;
  END IF;
  lexical := clockgrove.turn_retrieval_candidates_private(t,sid,scope_name,q);
  -- A lexical recovery still applies event-reference disclosure, even without a projection.
  IF query_embedding IS NULL OR public.vector_norm(query_embedding)=0 THEN
   expand_search := false;
   query_embedding := NULL;
  END IF;
 END IF;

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
  WHERE (saved IS NULL OR (saved->>'scope'=scope_name AND saved->>'kind'=i.source_kind
    AND saved->>'sourceId'=i.source_id AND saved->>'revision'=i.revision::text
    AND saved->>'sourceHash'=i.source_hash
    AND saved->>'chunkOrdinal' IS NOT DISTINCT FROM i.chunk_ordinal::text))
   AND NOT EXISTS (SELECT 1 FROM cached c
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
   SELECT e.embedding OPERATOR(public.<=>) query_embedding AS distance
   FROM clockgrove.cognitive_embeddings e
   WHERE e.tenant_id=t AND e.world_id=session_row.world_id AND e.timeline_id=origin_timeline
    AND e.source_kind=candidate->>'source_kind' AND e.source_id=candidate->>'source_id'
    AND e.revision=(candidate->>'revision')::integer
    AND e.chunk_ordinal=coalesce((candidate->>'chunk_ordinal')::integer,0)
    AND e.source_hash=candidate->>'source_hash' AND e.alias=route_alias AND e.version=route_version
  ) AS matched ON true
  LEFT JOIN LATERAL (
   SELECT clockgrove.episode_event_refs(t,i.world_id,i.timeline_id,c.payload) AS ids
   FROM clockgrove.cognitive_search i
   JOIN clockgrove.cognitive_events c ON c.tenant_id=t AND c.event_id=i.event_id
   WHERE rules<>'[]'::jsonb AND candidate->>'source_kind'='episode'
    AND i.tenant_id=t AND i.world_id=session_row.world_id AND i.timeline_id=origin_timeline
    AND i.actor_id=session_row.actor_id AND i.source_kind='episode'
    AND i.source_id=candidate->>'source_id' AND i.revision=(candidate->>'revision')::integer
    AND i.source_hash=candidate->>'source_hash'
  ) event_refs ON true
  -- Mirror withholdingRule: first matching kind and exact object selector.
  LEFT JOIN LATERAL (
   SELECT rule->>'id' AS rule_id FROM jsonb_array_elements(rules) WITH ORDINALITY AS r(rule,n)
   WHERE scope_name='actor'
    AND (NOT rule ? 'kinds' OR rule->'kinds' ? (candidate->>'source_kind'))
    AND (NOT rule ? 'about' OR rule->'about' ?| event_refs.ids
         OR rule->'about' ?| regexp_split_to_array(candidate->>'disclosure_text','\s+'))
   ORDER BY n LIMIT 1
  ) policy ON true
  WHERE saved IS NOT NULL OR ordinal IS NOT NULL OR distance IS NOT NULL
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
REVOKE ALL ON FUNCTION clockgrove.turn_vector_candidates(text,text,text,text,text,text,public.vector,jsonb,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.turn_vector_candidates(text,text,text,text,text,text,public.vector,jsonb,jsonb) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.turn_vector_candidates(t text,sid text,scope_name text,q text,
 route_alias text,route_version text,query_embedding public.vector(1536),rules jsonb) RETURNS jsonb
 LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
 SELECT clockgrove.turn_vector_candidates(t,sid,scope_name,q,route_alias,route_version,query_embedding,rules,NULL)
$$;
REVOKE ALL ON FUNCTION clockgrove.turn_vector_candidates(text,text,text,text,text,text,public.vector,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.turn_vector_candidates(text,text,text,text,text,text,public.vector,jsonb) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.turn_vector_candidates(t text,sid text,scope_name text,q text,
 route_alias text,route_version text,query_embedding public.vector(1536)) RETURNS jsonb
 LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
 SELECT coalesce(
   clockgrove.turn_vector_candidates(t,sid,scope_name,q,route_alias,route_version,query_embedding,'[]'::jsonb),
   clockgrove.turn_retrieval_candidates(t,sid,scope_name,q))
$$;
REVOKE ALL ON FUNCTION clockgrove.turn_vector_candidates(text,text,text,text,text,text,public.vector) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.turn_vector_candidates(text,text,text,text,text,text,public.vector) TO clockgrove_runtime;

-- The recovery cron rotates through ready worlds regardless of whether any private
-- cognition exists. Only a world's own system reader can resolve pending items.
CREATE TABLE clockgrove.embedding_sweeps (
 tenant_id text NOT NULL, world_id text NOT NULL, attempted_at timestamptz NOT NULL,
 PRIMARY KEY (tenant_id,world_id),
 FOREIGN KEY (tenant_id,world_id) REFERENCES clockgrove.worlds(tenant_id,world_id) ON DELETE CASCADE
);
ALTER TABLE clockgrove.embedding_sweeps ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.embedding_sweeps FORCE ROW LEVEL SECURITY;

CREATE FUNCTION clockgrove.next_embedding_sweeps() RETURNS TABLE(tenant_id text,world_id text)
 LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
 WITH selected AS MATERIALIZED (
  SELECT w.tenant_id,w.world_id
   FROM clockgrove.worlds w
   JOIN clockgrove.tenant_principals p ON p.tenant_id=w.tenant_id AND p.system_world_id=w.world_id
   LEFT JOIN clockgrove.embedding_sweeps e ON e.tenant_id=w.tenant_id AND e.world_id=w.world_id
   WHERE w.lifecycle_status='ready' AND EXISTS (SELECT 1 FROM clockgrove.timelines tl
     WHERE tl.tenant_id=w.tenant_id AND tl.world_id=w.world_id AND tl.kind='live' AND tl.state='active')
    AND clockgrove.runtime_principal_id() IS NULL AND clockgrove.runtime_tenant_id() IS NULL
    AND (e.attempted_at IS NULL OR e.attempted_at<statement_timestamp()-interval '1 minute')
   ORDER BY e.attempted_at NULLS FIRST,w.tenant_id,w.world_id LIMIT 4
 ), stamped AS (
  INSERT INTO clockgrove.embedding_sweeps SELECT tenant_id,world_id,statement_timestamp() FROM selected
  ON CONFLICT ON CONSTRAINT embedding_sweeps_pkey DO UPDATE SET attempted_at=excluded.attempted_at
   WHERE clockgrove.embedding_sweeps.attempted_at<statement_timestamp()-interval '1 minute'
  RETURNING embedding_sweeps.tenant_id,embedding_sweeps.world_id
 )
 SELECT stamped.tenant_id,stamped.world_id FROM stamped
$$;
REVOKE ALL ON FUNCTION clockgrove.next_embedding_sweeps() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.next_embedding_sweeps() TO clockgrove_runtime;

-- Missing projection rows are durable pending work: failed publication is rediscovered next cron.
-- At most four worlds each receive 25 items per recovery invocation.
CREATE FUNCTION clockgrove.pending_cognitive_embeddings(t text,w text,route_alias text,route_version text)
 RETURNS SETOF jsonb LANGUAGE sql SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
 SELECT DISTINCT jsonb_build_object('tenantId',i.tenant_id,'worldId',i.world_id,'timelineId',i.timeline_id,
   'sourceKind',i.source_kind,'sourceId',i.source_id,'revision',i.revision,
   'chunkOrdinal',coalesce(i.chunk_ordinal,0),'sourceHash',i.source_hash)
 FROM clockgrove.cognitive_search i
 WHERE i.tenant_id=t AND i.world_id=w AND clockgrove.runtime_principal_id()='system:world:'||w
   AND clockgrove.runtime_can_access(t,i.privacy_class)
   AND NOT EXISTS (SELECT 1 FROM clockgrove.cognitive_embeddings e
   WHERE e.tenant_id=i.tenant_id AND e.world_id=i.world_id AND e.timeline_id=i.timeline_id
     AND e.source_kind=i.source_kind AND e.source_id=i.source_id AND e.revision=i.revision
     AND e.chunk_ordinal=coalesce(i.chunk_ordinal,0) AND e.source_hash=i.source_hash
     AND e.alias=route_alias AND e.version=route_version)
 ORDER BY 1 LIMIT 25
$$;
REVOKE ALL ON FUNCTION clockgrove.pending_cognitive_embeddings(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.pending_cognitive_embeddings(text,text,text,text) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.cognitive_embedding_input(item jsonb,route_alias text,route_version text)
 RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
 SELECT jsonb_build_object('content',i.content,'sourceSpan',
   CASE WHEN i.source_kind='source' THEN (SELECT jsonb_strip_nulls(jsonb_build_object(
     'byteStart',c.byte_start,'byteEnd',c.byte_end,'page',c.page,'startMs',c.start_ms,'endMs',c.end_ms))
     FROM clockgrove.ingestion_chunks c WHERE c.tenant_id=i.tenant_id AND c.world_id=i.world_id
       AND c.timeline_id=i.timeline_id AND c.request_id=i.source_id AND c.ordinal=i.chunk_ordinal)
   ELSE jsonb_build_object('sourceKind',i.source_kind,'sourceId',i.source_id,'revision',i.revision,
     'chunkOrdinal',coalesce(i.chunk_ordinal,0),'byteStart',0,'byteEnd',i.byte_length) END,
  -- Whose budgets the call spends: where the source was sent or the memory happened, else the
  -- world's first space, which spends the same world's budgets.
  'spaceId',(SELECT s.space_id FROM clockgrove.streams s
    WHERE s.tenant_id=i.tenant_id AND s.world_id=i.world_id AND s.timeline_id=i.timeline_id
    ORDER BY s.space_id=coalesce(
      (SELECT q.space_id FROM clockgrove.ingestion_requests q WHERE i.source_kind='source'
        AND q.tenant_id=i.tenant_id AND q.request_id=i.source_id),
      (SELECT m.payload #>> '{place,spaceId}' FROM clockgrove.cognitive_events m
        WHERE m.tenant_id=i.tenant_id AND m.event_id=i.event_id),'') DESC, s.space_id LIMIT 1))
 FROM clockgrove.cognitive_search i
 WHERE clockgrove.runtime_can_access(item->>'tenantId',i.privacy_class)
   AND clockgrove.runtime_principal_id()='system:world:'||(item->>'worldId')
   AND i.tenant_id=item->>'tenantId' AND i.world_id=item->>'worldId'
   AND i.timeline_id=item->>'timelineId' AND i.source_kind=item->>'sourceKind'
   AND i.source_id=item->>'sourceId' AND i.revision=(item->>'revision')::integer
   AND coalesce(i.chunk_ordinal,0)=(item->>'chunkOrdinal')::integer
   AND i.source_hash=item->>'sourceHash'
   AND NOT EXISTS (SELECT 1 FROM clockgrove.cognitive_embeddings e
     WHERE e.tenant_id=i.tenant_id AND e.world_id=i.world_id AND e.timeline_id=i.timeline_id
       AND e.source_kind=i.source_kind AND e.source_id=i.source_id AND e.revision=i.revision
       AND e.chunk_ordinal=coalesce(i.chunk_ordinal,0) AND e.source_hash=i.source_hash
       AND e.alias=route_alias AND e.version=route_version)
$$;
REVOKE ALL ON FUNCTION clockgrove.cognitive_embedding_input(jsonb,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.cognitive_embedding_input(jsonb,text,text) TO clockgrove_runtime;

-- An exact turn hit is an entity reference, never a stem in the indexed sentence.
CREATE FUNCTION clockgrove.turn_exact_candidates(t text,sid text,tokens text[],rules jsonb) RETURNS jsonb
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
 WITH session AS MATERIALIZED (
  SELECT world_id,timeline_id,partition_id,space_id FROM clockgrove.conversation_sessions
   WHERE tenant_id=t AND session_id=sid AND state<>'deleted'
    AND clockgrove.has_runtime_context(t) AND clockgrove.runtime_conversation_participant(t,sid)
    AND clockgrove.runtime_can_access(t,privacy_class)
    AND NOT clockgrove.actor_is_dead(t,world_id,timeline_id,actor_id)
 ), visitor AS MATERIALIZED (
  SELECT convert_from(r.content,'UTF8')::jsonb AS policy FROM session s
    JOIN clockgrove_birth.pack_installations p ON p.tenant_id=t AND p.world_id=s.world_id
    JOIN clockgrove_birth.pack_artifact_resources r USING (tenant_id,pack_id,pack_version)
   WHERE r.resource_kind='policies' AND convert_from(r.content,'UTF8')::jsonb->>'type'='clockgrove.visitor-policy'
 ), entities AS MATERIALIZED (
  SELECT tokens || ARRAY(
   SELECT entity->>'id' FROM visitor
    CROSS JOIN LATERAL jsonb_array_elements(
     coalesce(policy->'entities','[]'::jsonb) || coalesce(policy->'spaces','[]'::jsonb)) entity
   WHERE entity->>'name'=ANY(tokens)
    AND ((NOT entity ? 'discoverBy' AND NOT entity ? 'group')
     OR (entity ? 'discoverBy' AND EXISTS (
     SELECT 1 FROM session s
     JOIN clockgrove.conversation_participants p ON p.tenant_id=t AND p.session_id=sid
      AND p.principal_id=clockgrove.runtime_principal_id()
     JOIN clockgrove.partition_state_rows body ON body.tenant_id=t AND body.timeline_id=s.timeline_id
      AND body.partition_id=s.partition_id AND body.collection='visitor'
      AND body.row_key::jsonb->>0=p.principal_id AND body.row_key::jsonb->>2=p.persona_id
     -- By equality: containment would find the id 'string' in every canonical string.
     WHERE jsonb_build_array('string',entity->>'id') IN (SELECT jsonb_array_elements(member #> '{1,1}')
        FROM jsonb_array_elements(body.value->1) AS member WHERE member->>0='discoveries')
      AND clockgrove.visitor_authorized(t,s.world_id,s.timeline_id,s.partition_id,s.space_id,
        body.row_key::jsonb->>1,p.persona_id)
    )))
  ) AS ids
 ), hits AS (
  SELECT i.*,policy.rule_id
  FROM session s CROSS JOIN entities
  CROSS JOIN clockgrove.actor_memory_matches_private(t,sid,NULL) m
  JOIN clockgrove.cognitive_search i ON i.tenant_id=t AND i.event_id=m.event_id
  JOIN clockgrove.cognitive_events c ON c.tenant_id=t AND c.event_id=i.event_id
  LEFT JOIN LATERAL (
   SELECT clockgrove.episode_event_refs(t,i.world_id,i.timeline_id,c.payload) AS ids
   WHERE i.source_kind='episode'
  ) event_refs ON true
  LEFT JOIN LATERAL (
   SELECT rule->>'id' AS rule_id FROM jsonb_array_elements(rules) WITH ORDINALITY AS r(rule,n)
   WHERE (NOT rule ? 'kinds' OR rule->'kinds' ? i.source_kind)
    AND (NOT rule ? 'about' OR rule->'about' ?| event_refs.ids
         OR rule->'about' ?| regexp_split_to_array(i.content,'\s+'))
   ORDER BY n LIMIT 1
  ) policy ON true
  WHERE i.world_id=s.world_id AND CASE i.source_kind
    WHEN 'episode' THEN c.payload->'participants' ?| entities.ids
      OR c.payload #>> '{place,spaceId}'=ANY(entities.ids)
    WHEN 'belief' THEN c.payload #>> '{proposition,subject}'=ANY(entities.ids)
      OR c.payload #>> '{proposition,object}'=ANY(entities.ids)
    ELSE false END
  ORDER BY policy.rule_id IS NOT NULL,i.actor_sequence DESC,i.event_id LIMIT 20
 )
 SELECT coalesce(jsonb_agg(jsonb_build_object(
   'source_kind',source_kind,'source_id',source_id,'revision',revision,'scope','actor',
   'byte_length',byte_length,'source_hash',source_hash,'chunk_ordinal',NULL,
   'disclosure_text',content,'withheld_by',rule_id,'rank',0,'relationship',0)
   ORDER BY rule_id IS NOT NULL,actor_sequence DESC,event_id),'[]'::jsonb)
 FROM hits
$$;
REVOKE ALL ON FUNCTION clockgrove.turn_exact_candidates(text,text,text[],jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.turn_exact_candidates(text,text,text[],jsonb) TO clockgrove_runtime;
