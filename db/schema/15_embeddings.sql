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

-- Candidates by meaning (issue 1753): the authorized lexical matches with their similarity, joined by
-- the exactly named and the nearest authorized memories or sources, at most 20 per scope; with no
-- query embedding, the exactly named memories alone join the lexical matches
-- (RETRIEVAL_CANDIDATE_LIMIT, issue 486). Exact first, then semantic, rank, relationship.
CREATE FUNCTION clockgrove.turn_vector_candidates(t text,sid text,scope_name text,q text,
 route_alias text,route_version text,query_embedding public.vector(1536),exact_ids text[] DEFAULT NULL) RETURNS jsonb
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
DECLARE candidates jsonb; candidate jsonb; session_row clockgrove.conversation_sessions%ROWTYPE;
 origin_timeline text; distance double precision; result jsonb := '[]'::jsonb; nearest jsonb;
BEGIN
 -- Run authorization before reading any embedding, including when the candidate list is empty.
 candidates := clockgrove.turn_retrieval_candidates_private(t,sid,scope_name,q);
 SELECT * INTO session_row FROM clockgrove.conversation_sessions WHERE tenant_id=t AND session_id=sid;
 IF query_embedding IS NOT NULL AND public.vector_norm(query_embedding)=0 THEN query_embedding := NULL; END IF;
 -- Without a query embedding only the exactly named memories join the lexical matches.
 IF query_embedding IS NULL AND (scope_name<>'actor' OR coalesce(cardinality(exact_ids),0)=0) THEN
  SELECT coalesce(jsonb_agg(value - '_origin_timeline' ORDER BY ordinal),'[]'::jsonb)
   INTO result FROM jsonb_array_elements(candidates) WITH ORDINALITY AS c(value,ordinal);
  RETURN result;
 END IF;
 FOR candidate IN SELECT value FROM jsonb_array_elements(candidates) LOOP
  origin_timeline := coalesce(candidate->>'_origin_timeline',session_row.timeline_id);
  candidate := candidate - '_origin_timeline';
  -- A primary-key lookup per already authorized candidate keeps distance evaluation out of other scopes.
  SELECT e.embedding OPERATOR(public.<=>) query_embedding INTO distance
  FROM clockgrove.cognitive_embeddings e
  WHERE e.tenant_id=t AND e.world_id=session_row.world_id AND e.timeline_id=origin_timeline
   AND e.source_kind=candidate->>'source_kind' AND e.source_id=candidate->>'source_id'
   AND e.revision=(candidate->>'revision')::integer
   AND e.chunk_ordinal=coalesce((candidate->>'chunk_ordinal')::integer,0)
   AND e.source_hash=candidate->>'source_hash' AND e.alias=route_alias AND e.version=route_version;
  result := result || jsonb_build_array(CASE WHEN distance IS NULL THEN candidate
    ELSE candidate || jsonb_build_object('semantic',1-distance) END);
 END LOOP;
 IF NOT clockgrove.turn_retrieval_authorized(t,sid,scope_name) THEN RETURN '[]'::jsonb; END IF;
 IF scope_name='actor' THEN
  SELECT coalesce(jsonb_agg(jsonb_build_object('source_kind',i.source_kind,'source_id',i.source_id,
    'revision',i.revision,'byte_length',i.byte_length,'source_hash',i.source_hash,'rank',0,
    'relationship',clockgrove.actor_memory_relationship(t,sid,i.event_id),
    'disclosure_text',i.content,'scope','actor','chunk_ordinal',NULL)
    || CASE WHEN r.semantic IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('semantic',r.semantic) END
    || CASE WHEN r.exact THEN '{"exact":true}'::jsonb ELSE '{}'::jsonb END),'[]'::jsonb) INTO nearest
  FROM clockgrove.actor_memory_recall(t,sid,route_alias,route_version,query_embedding,exact_ids) r
  JOIN clockgrove.cognitive_search i ON i.tenant_id=t AND i.event_id=r.event_id;
 ELSE
  SELECT coalesce(jsonb_agg(jsonb_build_object('source_kind','source','source_id',n.source_id,
    'revision',n.revision,'byte_length',n.byte_length,'source_hash',n.source_hash,'rank',0,
    'relationship',0,'disclosure_text',NULL,'scope',scope_name,'chunk_ordinal',n.chunk_ordinal,
    'semantic',1-n.distance)),'[]'::jsonb) INTO nearest
  FROM (
   SELECT i.source_id,i.revision,i.byte_length,i.source_hash,i.chunk_ordinal,
    e.embedding OPERATOR(public.<=>) query_embedding AS distance
   FROM clockgrove.turn_source_readable(t,sid,ARRAY[scope_name]) i
   JOIN clockgrove.cognitive_embeddings e
     ON e.tenant_id=t AND e.world_id=i.world_id AND e.timeline_id=i.timeline_id
    AND e.source_kind=i.source_kind AND e.source_id=i.source_id AND e.revision=i.revision
    AND e.chunk_ordinal=i.chunk_ordinal AND e.source_hash=i.source_hash
    AND e.alias=route_alias AND e.version=route_version
   ORDER BY distance,i.source_id,i.chunk_ordinal LIMIT 20) n;
 END IF;
 -- A memory found both ways keeps its lexical rank and gains the exact flag.
 WITH found AS (
  SELECT value,0 AS route FROM jsonb_array_elements(result)
  UNION ALL SELECT value,1 FROM jsonb_array_elements(nearest)
 ), merged AS (
  SELECT (array_agg(value ORDER BY route))[1]
    || CASE WHEN bool_or(value ? 'exact') THEN '{"exact":true}'::jsonb ELSE '{}'::jsonb END AS value
  FROM found
  GROUP BY value->>'source_kind',value->>'source_id',value->>'revision',value->>'chunk_ordinal'
 ), ordered AS (
  SELECT value,row_number() OVER (ORDER BY value ? 'exact' DESC,(value->>'semantic')::double precision DESC NULLS LAST,
    (value->>'rank')::integer DESC,(value->>'relationship')::integer DESC,value->>'source_kind',value->>'source_id',
    (value->>'revision')::integer,(value->>'chunk_ordinal')::integer) AS position
  FROM merged
 )
 SELECT coalesce(jsonb_agg(value ORDER BY position),'[]'::jsonb) INTO result FROM ordered WHERE position<=20;
 RETURN result;
END
$$;
REVOKE ALL ON FUNCTION clockgrove.turn_vector_candidates(text,text,text,text,text,text,public.vector,text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.turn_vector_candidates(text,text,text,text,text,text,public.vector,text[]) TO clockgrove_runtime;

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
     'chunkOrdinal',coalesce(i.chunk_ordinal,0),'byteStart',0,'byteEnd',i.byte_length) END)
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
