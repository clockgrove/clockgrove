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
 FOREIGN KEY (tenant_id,world_id,alias,version,model,dimension)
 REFERENCES clockgrove.embedding_routes(tenant_id,world_id,alias,version,model,dimension),
 PRIMARY KEY (tenant_id,world_id,timeline_id,source_kind,source_id,revision,chunk_ordinal,source_hash,alias,version)
);
ALTER TABLE clockgrove.cognitive_embeddings ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.cognitive_embeddings FORCE ROW LEVEL SECURITY;
CREATE FUNCTION clockgrove.write_cognitive_embedding(item jsonb) RETURNS boolean
 LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
DECLARE e clockgrove.cognitive_embeddings%ROWTYPE; inserted integer;
BEGIN
 e := jsonb_populate_record(NULL::clockgrove.cognitive_embeddings,item);
 IF NOT clockgrove.has_runtime_context(e.tenant_id)
  OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:'||e.world_id
  OR e.principal_id IS DISTINCT FROM clockgrove.runtime_principal_id()
  OR NOT EXISTS (SELECT 1 FROM clockgrove.cognitive_search i
   WHERE i.tenant_id=e.tenant_id AND i.world_id=e.world_id AND i.timeline_id=e.timeline_id
    AND i.source_kind=e.source_kind AND i.source_id=e.source_id AND i.revision=e.revision
    AND coalesce(i.chunk_ordinal,0)=e.chunk_ordinal AND i.source_hash=e.source_hash) THEN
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

CREATE FUNCTION clockgrove.turn_vector_candidates(t text,sid text,scope_name text,q text,
 route_alias text,route_version text,query_embedding public.vector(1536)) RETURNS jsonb
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
DECLARE candidates jsonb; candidate jsonb; session_row clockgrove.conversation_sessions%ROWTYPE;
 origin_timeline text; distance double precision; result jsonb := '[]'::jsonb;
BEGIN
 -- Run authorization before reading any embedding, including when the candidate list is empty.
 candidates := clockgrove.turn_retrieval_candidates(t,sid,scope_name,q);
 SELECT * INTO session_row FROM clockgrove.conversation_sessions WHERE tenant_id=t AND session_id=sid;
 IF query_embedding IS NULL OR public.vector_norm(query_embedding)=0 THEN RETURN candidates; END IF;
 FOR candidate IN SELECT value FROM jsonb_array_elements(candidates) LOOP
  origin_timeline := session_row.timeline_id;
  IF scope_name='actor' THEN
   SELECT i.timeline_id INTO origin_timeline
   FROM clockgrove.actor_memory_candidates(t,sid,q) a
   JOIN clockgrove.cognitive_search i ON i.tenant_id=t AND i.event_id=a.event_id
   WHERE a.source_kind=candidate->>'source_kind' AND a.source_id=candidate->>'source_id'
    AND a.revision=(candidate->>'revision')::integer AND a.source_hash=candidate->>'source_hash';
  END IF;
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
 RETURN result;
END
$$;
REVOKE ALL ON FUNCTION clockgrove.turn_vector_candidates(text,text,text,text,text,text,public.vector) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.turn_vector_candidates(text,text,text,text,text,text,public.vector) TO clockgrove_runtime;
