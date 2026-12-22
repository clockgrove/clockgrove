-- The object of a public offer or subject of testimony may not be a participant.
CREATE FUNCTION clockgrove.episode_event_refs(t text,w text,tl text,episode jsonb) RETURNS text[]
 LANGUAGE sql STABLE SET search_path TO 'pg_catalog','clockgrove' AS $$
 SELECT ARRAY(
  SELECT field #>> '{1,1}' FROM clockgrove.events e
  CROSS JOIN LATERAL jsonb_array_elements(e.payload #> '{kernelEvent,1}') member
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN member->>0='payload' THEN member #> '{1,1}' END) field
  WHERE e.tenant_id=t AND e.world_id=w AND e.timeline_id=tl AND e.event_id=episode->>'sourceEventId'
   AND e.event_type=episode->>'sourceEventType' AND e.privacy_class='public_scene'
   AND field->>0 IN ('objectId','subjectId')
 )
$$;
REVOKE ALL ON FUNCTION clockgrove.episode_event_refs(text,text,text,jsonb) FROM PUBLIC;

CREATE OR REPLACE FUNCTION clockgrove.turn_vector_candidates(t text,sid text,scope_name text,q text,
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
 -- A lexical recovery still applies event-reference disclosure, even without a projection.
 IF query_embedding IS NULL OR public.vector_norm(query_embedding)=0 THEN
  expand_search := false;
  query_embedding := NULL;
 ELSE
  -- Word buckets annotate the lexical fixture without changing its cached order.
  SELECT model<>'scripted/word-count-sha256-v1' INTO expand_search
  FROM clockgrove.embedding_routes
  WHERE tenant_id=t AND world_id=session_row.world_id AND alias=route_alias AND version=route_version;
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
     LEFT JOIN LATERAL clockgrove.public_graph_fork_cut(t,s.world_id,s.timeline_id) cut
      ON cut.partition_id=s.partition_id
     JOIN clockgrove.events e ON e.tenant_id=t AND e.world_id=s.world_id
      AND e.partition_id=s.partition_id AND e.space_id=s.space_id
      AND (e.timeline_id=s.timeline_id OR
           (e.timeline_id=cut.parent_timeline_id AND e.partition_sequence<=cut.head_sequence))
     WHERE e.event_type='visitor.sense' AND e.schema_version=2 AND e.privacy_class='operator_evidence'
      AND e.principal_id=p.principal_id AND e.attribution->>'personaId'=p.persona_id
      AND e.payload=jsonb_build_object('kind','discovered','personaId',p.persona_id,'objectId',entity->>'id')
      AND clockgrove.visitor_authorized(t,s.world_id,s.timeline_id,s.partition_id,s.space_id,
        e.attribution->>'worldMembershipId',p.persona_id)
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
      OR c.payload #>> '{place,spaceId}'=ANY(entities.ids) OR event_refs.ids && entities.ids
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

-- Before the first run, only memory selection can hold a model step. Leave room for the reply.
CREATE FUNCTION clockgrove.reserve_memory_selection(t text,s text,m text,epoch bigint,max_steps integer,max_cost bigint,ceiling_cost bigint,reply_cost bigint) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE f clockgrove.conversation_turn_fibers%ROWTYPE;
BEGIN
  IF NOT clockgrove.runtime_can_access(t,'conversation')
     OR NOT clockgrove.runtime_conversation_participant(t,s)
     OR ceiling_cost IS NULL OR ceiling_cost<=0 OR reply_cost IS NULL OR reply_cost<0
     OR (max_steps IS NULL)<>(max_cost IS NULL) THEN
    RAISE EXCEPTION 'memory selection reservation refused' USING ERRCODE='42501';
  END IF;
  SELECT * INTO f FROM clockgrove.conversation_turn_fibers
    WHERE tenant_id=t AND session_id=s AND message_id=m AND principal_id=clockgrove.runtime_principal_id() FOR UPDATE;
  IF NOT FOUND OR f.lease_epoch IS DISTINCT FROM epoch OR f.phase<>'accepted'
     OR f.preview_fixture_run_key IS NOT NULL OR f.research_model_steps<>0 THEN RETURN false; END IF;
  max_steps:=least(max_steps,f.research_max_model_steps);
  max_cost:=least(max_cost,f.research_max_cost_microusd);
  IF max_steps<2 OR ceiling_cost+reply_cost>max_cost-(f.research_reserved_microusd-f.research_released_microusd)
     THEN RETURN false; END IF;
  UPDATE clockgrove.conversation_turn_fibers
    SET research_max_model_steps=coalesce(research_max_model_steps,max_steps),
        research_max_cost_microusd=coalesce(research_max_cost_microusd,max_cost),
        research_model_steps=1,
        research_reserved_microusd=research_reserved_microusd+ceiling_cost,
        research_step_reserved_microusd=ceiling_cost
    WHERE tenant_id=t AND session_id=s AND message_id=m;
  RETURN true;
END $$;

CREATE FUNCTION clockgrove.settle_memory_selection(t text,s text,m text,epoch bigint,usage jsonb) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE f clockgrove.conversation_turn_fibers%ROWTYPE; sp text; q jsonb; cost bigint;
BEGIN
  IF NOT clockgrove.runtime_can_access(t,'conversation')
     OR NOT clockgrove.runtime_conversation_participant(t,s)
     OR jsonb_typeof(usage) IS DISTINCT FROM 'object' OR coalesce(usage->>'status','') NOT IN ('succeeded','failed') THEN
    RAISE EXCEPTION 'memory selection settlement refused' USING ERRCODE='42501';
  END IF;
  SELECT * INTO f FROM clockgrove.conversation_turn_fibers
    WHERE tenant_id=t AND session_id=s AND message_id=m AND principal_id=clockgrove.runtime_principal_id() FOR UPDATE;
  IF NOT FOUND OR f.lease_epoch IS DISTINCT FROM epoch OR f.phase<>'accepted'
     OR f.research_model_steps<>1 OR f.research_step_reserved_microusd=0 THEN
    RAISE EXCEPTION 'memory selection reservation required' USING ERRCODE='42501';
  END IF;
  q:=clockgrove.shadow_usage_quantities(jsonb_build_object('usage',usage));
  IF q->'calls' IS DISTINCT FROM '0'::jsonb AND NOT EXISTS (
    SELECT 1 FROM clockgrove.usage_reservations r WHERE r.tenant_id=t AND r.session_id=s
      AND r.category='model_call' AND r.source='run_step') THEN
    RAISE EXCEPTION 'memory selection was not admitted' USING ERRCODE='42501';
  END IF;
  cost:=CASE WHEN q->'calls'='0'::jsonb THEN 0
    WHEN jsonb_typeof(usage->'costMicrousd')='number' AND (usage->>'costMicrousd') ~ '^[0-9]+$'
    THEN least((usage->>'costMicrousd')::numeric, f.research_step_reserved_microusd)::bigint END;
  UPDATE clockgrove.conversation_turn_fibers
    SET research_model_answers=1,
        research_known_cost_microusd=research_known_cost_microusd+coalesce(cost,0),
        research_unknown_cost_count=research_unknown_cost_count+CASE WHEN cost IS NULL THEN 1 ELSE 0 END,
        research_released_microusd=research_released_microusd+coalesce(research_step_reserved_microusd-cost,0),
        research_step_reserved_microusd=0
    WHERE tenant_id=t AND session_id=s AND message_id=m;
  SELECT space_id INTO STRICT sp FROM clockgrove.conversation_sessions WHERE tenant_id=t AND session_id=s;
  PERFORM clockgrove.usage_feed_lock(t,f.world_id,f.timeline_id);
  INSERT INTO clockgrove.usage_events (
    tenant_id,event_id,world_id,timeline_id,space_id,category,source,resource,status,
    principal_id,persona_id,actor_id,session_id,quantities,occurred_at,world_time
  ) VALUES (
    t,'memory_selection:' || encode(sha256(convert_to(jsonb_build_array(s,m)::text,'UTF8')),'hex'),
    f.world_id,f.timeline_id,sp,'model_call','run_step','memory.selection',usage->>'status',
    f.principal_id,f.persona_id,f.actor_id,s,q,statement_timestamp(),
    clockgrove.usage_world_time(t,f.world_id,f.timeline_id,sp)
  );
END $$;

REVOKE ALL ON FUNCTION clockgrove.reserve_memory_selection(text,text,text,bigint,integer,bigint,bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.reserve_memory_selection(text,text,text,bigint,integer,bigint,bigint,bigint) TO clockgrove_runtime;
REVOKE ALL ON FUNCTION clockgrove.settle_memory_selection(text,text,text,bigint,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.settle_memory_selection(text,text,text,bigint,jsonb) TO clockgrove_runtime;
