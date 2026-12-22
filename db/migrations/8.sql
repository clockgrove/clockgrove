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

CREATE OR REPLACE FUNCTION clockgrove.turn_vector_candidates(t text,sid text,scope_name text,q text,
 route_alias text,route_version text,query_embedding public.vector(1536),rules jsonb) RETURNS jsonb
 LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
 SELECT clockgrove.turn_vector_candidates(t,sid,scope_name,q,route_alias,route_version,query_embedding,rules,NULL)
$$;

CREATE OR REPLACE FUNCTION clockgrove.turn_vector_candidates(t text,sid text,scope_name text,q text,
 route_alias text,route_version text,query_embedding public.vector(1536)) RETURNS jsonb
 LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
 SELECT coalesce(
   clockgrove.turn_vector_candidates(t,sid,scope_name,q,route_alias,route_version,query_embedding,'[]'::jsonb),
   clockgrove.turn_retrieval_candidates(t,sid,scope_name,q))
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
      AND e.principal_id=p.principal_id
      AND e.attribution->'principalId'=to_jsonb(p.principal_id)
      AND e.attribution->'personaId'=to_jsonb(p.persona_id)
      AND jsonb_typeof(e.attribution->'worldMembershipId')='string'
      -- computePayloadHash over the exact three-field discovery record in canonical key order.
      AND e.payload_hash='sha256:'||encode(sha256(convert_to(
        '["clockgrove-canonical-v1",["record",[["kind",["string","discovered"]],["objectId",["string",'
        ||to_jsonb(entity->>'id')::text||']],["personaId",["string",'||to_jsonb(p.persona_id)::text||']]]]]',
        'UTF8')),'hex')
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

-- Checkpoint a single bounded selector outcome on the turn. A NULL value means no selection.
ALTER TABLE clockgrove.conversation_turn_fibers
  ADD COLUMN memory_selection jsonb,
  ADD CONSTRAINT conversation_turn_fibers_memory_selection_check CHECK (memory_selection IS NULL OR
      (jsonb_typeof(memory_selection)='object' AND octet_length(memory_selection::text)<=4096));

CREATE TABLE clockgrove.turn_memory_selections (
    tenant_id text NOT NULL,
    session_id text NOT NULL,
    message_id text NOT NULL,
    candidate text NOT NULL CHECK (octet_length(candidate) BETWEEN 1 AND 4096),
    PRIMARY KEY (tenant_id,session_id,message_id),
    FOREIGN KEY (tenant_id,session_id,message_id)
      REFERENCES clockgrove.conversation_turn_fibers(tenant_id,session_id,message_id) ON DELETE CASCADE
);
ALTER TABLE clockgrove.turn_memory_selections ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.turn_memory_selections FORCE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION clockgrove.guard_turn_fiber() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  phases constant text[] := ARRAY[
    'accepted', 'context_pending', 'context_ready', 'model_running', 'proposal_validating',
    'committing', 'finalizing', 'completed'
  ];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.preview_fixture_run_key IS NOT NULL THEN
      PERFORM clockgrove.require_paired_fixture(NEW.tenant_id,NEW.world_id,NEW.timeline_id,
        NEW.session_id,NEW.actor_id,NEW.principal_id,NEW.preview_fixture_run_key);
    END IF;
    IF NEW.preview_fixture_admission IS NOT NULL OR NEW.phase <> 'accepted' OR NEW.attempt <> 0 OR NEW.lease_epoch <> 0
       OR NEW.run_id IS NOT NULL OR NEW.reply_artifact_id IS NOT NULL
       OR NEW.proposal_artifact_id IS NOT NULL OR NEW.research_artifact_id IS NOT NULL
       OR NEW.research_model_steps<>0 OR NEW.research_model_answers<>0
       OR NEW.research_reserved_microusd<>0 OR NEW.research_known_cost_microusd<>0
       OR NEW.research_unknown_cost_count<>0 OR NEW.research_max_model_steps IS NOT NULL
       OR NEW.research_max_cost_microusd IS NOT NULL OR NEW.referral_checked OR NEW.referral IS NOT NULL
       OR NEW.referral_dispatched OR NEW.scene_reference IS NOT NULL
       OR NEW.scene_reference_reserved_microusd IS NOT NULL OR NEW.scene_reference_dispatch IS NOT NULL
       OR NEW.scene_reference_settled OR NEW.memory_selection IS NOT NULL THEN
      RAISE EXCEPTION 'a turn starts accepted' USING ERRCODE = 'CG020';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtext('turn-fibers:' || NEW.tenant_id || ':' || NEW.session_id));
    IF (SELECT count(*) FROM clockgrove.conversation_turn_fibers
         WHERE tenant_id = NEW.tenant_id AND session_id = NEW.session_id) >= 1000 THEN
      RAISE EXCEPTION 'session turn limit reached' USING ERRCODE = 'CG021';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.preview_fixture_run_key IS DISTINCT FROM OLD.preview_fixture_run_key
     OR (OLD.preview_fixture_admission IS NOT NULL AND NEW.preview_fixture_admission IS DISTINCT FROM OLD.preview_fixture_admission) THEN
    RAISE EXCEPTION 'paired turn origin and decision are immutable' USING ERRCODE='CG020';
  END IF;
  IF OLD.referral_checked AND (NOT NEW.referral_checked OR NEW.referral IS DISTINCT FROM OLD.referral) THEN
    RAISE EXCEPTION 'a turn records its referral decision once' USING ERRCODE='CG020';
  END IF;
  IF OLD.memory_selection ? 'selected' AND NEW.memory_selection IS DISTINCT FROM OLD.memory_selection THEN
    RAISE EXCEPTION 'a turn settles its memory selection once' USING ERRCODE='CG020';
  END IF;
  IF OLD.scene_reference IS NOT NULL AND NEW.scene_reference IS DISTINCT FROM OLD.scene_reference THEN
    RAISE EXCEPTION 'a turn records its scene reference once' USING ERRCODE='CG020';
  END IF;
  IF OLD.scene_reference_reserved_microusd IS NOT NULL
     AND NEW.scene_reference_reserved_microusd IS DISTINCT FROM OLD.scene_reference_reserved_microusd THEN
    RAISE EXCEPTION 'a turn dispatches its scene reference decision once' USING ERRCODE='CG020';
  END IF;
  IF OLD.scene_reference_dispatch IS NOT NULL
     AND NEW.scene_reference_dispatch IS DISTINCT FROM OLD.scene_reference_dispatch
     OR OLD.scene_reference_settled AND NOT NEW.scene_reference_settled THEN
    RAISE EXCEPTION 'a turn settles its scene reference decision once' USING ERRCODE='CG020';
  END IF;
  IF OLD.referral_dispatched AND NOT NEW.referral_dispatched THEN
    RAISE EXCEPTION 'a turn dispatches its referral judgement once' USING ERRCODE='CG020';
  END IF;
  IF OLD.phase IN ('completed', 'rejected', 'cancelled', 'failed', 'abandoned') THEN
    RAISE EXCEPTION 'a finished turn never changes' USING ERRCODE = 'CG020';
  END IF;
  IF NEW.lease_epoch < OLD.lease_epoch
     OR (NEW.lease_epoch = OLD.lease_epoch AND NEW.attempt <> OLD.attempt)
     OR NEW.attempt < OLD.attempt THEN
    RAISE EXCEPTION 'a turn lease only moves forward' USING ERRCODE = 'CG020';
  END IF;
  IF NOT (OLD.phase = 'tool_completed' AND NEW.phase = 'model_running')
     AND NEW.phase = ANY (phases)
     AND array_position(phases, NEW.phase) < array_position(phases, OLD.phase) THEN
    RAISE EXCEPTION 'a turn phase only moves forward' USING ERRCODE = 'CG020';
  END IF;
  IF NOT (OLD.phase = 'tool_completed' AND NEW.phase = 'model_running' AND NEW.reply_artifact_id IS NULL AND NEW.proposal_artifact_id IS NULL OR OLD.phase='proposal_validating' AND NEW.phase='committing' AND NEW.proposal_artifact_id IS NULL AND NEW.outcome_code IN ('model_unavailable','model_steps_exhausted','cost_budget_exhausted','tool_calls_exhausted'))
     AND OLD.reply_artifact_id IS NOT NULL
     AND NEW.reply_artifact_id IS DISTINCT FROM OLD.reply_artifact_id THEN
    RAISE EXCEPTION 'a checkpointed answer never changes' USING ERRCODE = 'CG020';
  END IF;
  IF NOT (OLD.phase = 'tool_completed' AND NEW.phase = 'model_running'
          AND NEW.reply_artifact_id IS NULL AND NEW.proposal_artifact_id IS NULL)
     AND OLD.reply_artifact_id IS NOT NULL
     AND NEW.answer_grounding IS DISTINCT FROM OLD.answer_grounding THEN
    RAISE EXCEPTION 'a checkpointed answer never changes' USING ERRCODE = 'CG020';
  END IF;
  IF NOT (OLD.phase = 'tool_completed' AND NEW.phase = 'model_running' AND NEW.reply_artifact_id IS NULL AND NEW.proposal_artifact_id IS NULL OR OLD.phase='proposal_validating' AND NEW.phase='committing' AND NEW.proposal_artifact_id IS NULL AND NEW.outcome_code IN ('model_unavailable','model_steps_exhausted','cost_budget_exhausted','tool_calls_exhausted'))
     AND NEW.proposal_artifact_id IS DISTINCT FROM OLD.proposal_artifact_id
     AND (OLD.reply_artifact_id IS NOT NULL OR NEW.reply_artifact_id IS NULL) THEN
    RAISE EXCEPTION 'a proposal is checkpointed only with its answer' USING ERRCODE = 'CG020';
  END IF;
  IF NEW.phase IN ('tool_waiting','approval_waiting','tool_completed') AND NOT (
      OLD.phase='proposal_validating' AND NEW.phase='tool_waiting' OR
      OLD.phase='tool_waiting' AND NEW.phase IN ('approval_waiting','tool_completed') OR
      OLD.phase='approval_waiting' AND NEW.phase IN ('tool_waiting','tool_completed') OR OLD.phase=NEW.phase) THEN
    RAISE EXCEPTION 'invalid tool checkpoint' USING ERRCODE='CG020';
  END IF;
  IF OLD.phase IN ('tool_waiting','approval_waiting','tool_completed') AND NEW.phase NOT IN
      (OLD.phase,'tool_completed','cancelled','failed','abandoned')
      AND NOT (OLD.phase='tool_waiting' AND NEW.phase='approval_waiting' OR OLD.phase='approval_waiting' AND NEW.phase='tool_waiting')
      AND NOT (OLD.phase='tool_completed' AND NEW.phase='model_running') THEN
    RAISE EXCEPTION 'tool result required before resume' USING ERRCODE='CG020';
  END IF;
  IF OLD.research_max_model_steps IS NOT NULL AND NEW.research_max_model_steps IS DISTINCT FROM OLD.research_max_model_steps
     OR OLD.research_max_cost_microusd IS NOT NULL AND NEW.research_max_cost_microusd IS DISTINCT FROM OLD.research_max_cost_microusd THEN
    RAISE EXCEPTION 'initial research envelope is immutable' USING ERRCODE='CG020';
  END IF;
  IF NEW.research_model_answers < OLD.research_model_answers
     OR NEW.research_model_steps < OLD.research_model_steps
     OR NEW.research_reserved_microusd < OLD.research_reserved_microusd
     OR NEW.research_known_cost_microusd < OLD.research_known_cost_microusd
     OR NEW.research_unknown_cost_count < OLD.research_unknown_cost_count THEN
    RAISE EXCEPTION 'research accounting never decreases' USING ERRCODE='CG020';
  END IF;
  -- The manifest takes over at claim. A cancelled turn also drops its private candidate.
  IF OLD.phase='accepted' AND NEW.phase<>'accepted' AND OLD.memory_selection->'selected'='true'::jsonb THEN
    DELETE FROM clockgrove.turn_memory_selections
      WHERE tenant_id=OLD.tenant_id AND session_id=OLD.session_id AND message_id=OLD.message_id;
  END IF;
  -- Claim advances the first lease only after retrieval. A pending selector at that boundary
  -- lost its owner. Settle it before the reply can reuse the run_step admission.
  IF OLD.memory_selection IS NOT NULL AND NOT (OLD.memory_selection ? 'selected')
     AND (NEW.lease_epoch<>OLD.lease_epoch OR NEW.phase<>'accepted') THEN
    NEW.memory_selection := jsonb_build_object('callId',OLD.memory_selection->'callId','selected',false);
    NEW.research_model_answers := 1;
    IF OLD.memory_selection ? 'dispatched' THEN
      NEW.research_unknown_cost_count := OLD.research_unknown_cost_count+1;
    ELSE
      NEW.research_released_microusd := OLD.research_released_microusd+OLD.research_step_reserved_microusd;
    END IF;
    NEW.research_step_reserved_microusd := 0;
    PERFORM clockgrove.meter_memory_selection(OLD.tenant_id,OLD.session_id,OLD.message_id,
      clockgrove.shadow_usage_quantities(jsonb_build_object('usage',
        CASE WHEN OLD.memory_selection ? 'dispatched' THEN '{"calls":1}'::jsonb
          ELSE '{"calls":0,"inputTokens":0,"outputTokens":0}'::jsonb END)), 'unsettled');
  END IF;
  -- A turn never finishes with its scene reference decision unaccounted for (issue 1754): one
  -- claimed but never recorded is metered when the turn ends, as one call of unknown tokens.
  IF NEW.phase IN ('completed', 'rejected', 'cancelled', 'failed', 'abandoned')
     AND NEW.scene_reference_dispatch IS NOT NULL AND NOT NEW.scene_reference_settled THEN
    NEW.scene_reference_settled := true;
    PERFORM clockgrove.meter_turn_scene_reference(NEW.tenant_id, NEW.session_id, NEW.message_id, NULL, 'unsettled');
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END;
$$;

CREATE FUNCTION clockgrove.usage_budget_refusal(f clockgrove.conversation_turn_fibers, sp text, cat text, src text) RETURNS text
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  t text := f.tenant_id;
  sess text := f.session_id;
  b record;
  y clockgrove.usage_tallies%ROWTYPE;
  used bigint;
  unknown_at timestamptz;
  held bigint;
  subject text;
  why text;
BEGIN
  FOR b IN
    SELECT u.scope, u.quantity, u.period, u.max_quantity, u.acknowledged_at
      FROM clockgrove.usage_budgets u
     WHERE u.tenant_id = t AND u.world_id = f.world_id AND u.timeline_id = f.timeline_id
       AND u.space_id = sp AND u.category = cat AND u.max_quantity IS NOT NULL
     ORDER BY u.scope, u.quantity, u.period
  LOOP
    subject := CASE b.scope WHEN 'world' THEN '' WHEN 'player' THEN f.principal_id ELSE sess END;
    used := 0;
    unknown_at := NULL;
    SELECT * INTO y FROM clockgrove.usage_tallies x
     WHERE x.tenant_id = t AND x.world_id = f.world_id AND x.scope = b.scope
       AND x.subject_id = subject AND x.category = cat AND x.period = b.period
       AND x.period_start = CASE b.period WHEN 'day'
         THEN (statement_timestamp() AT TIME ZONE 'UTC')::date ELSE DATE '1970-01-01' END;
    IF FOUND THEN
      used := CASE b.quantity WHEN 'calls' THEN y.calls WHEN 'inputTokens' THEN y.input_tokens
        ELSE y.output_tokens END;
      unknown_at := CASE b.quantity WHEN 'calls' THEN y.calls_unknown_at
        WHEN 'inputTokens' THEN y.input_tokens_unknown_at ELSE y.output_tokens_unknown_at END;
    END IF;
    IF unknown_at > b.acknowledged_at THEN
      why := 'usage_budget_unknown';
      EXIT;
    END IF;
    held := 0;
    IF b.quantity = 'calls' THEN
      SELECT count(*) INTO held FROM clockgrove.usage_reservations v
       WHERE v.tenant_id = t AND v.world_id = f.world_id AND v.category = cat
         AND v.expires_at > statement_timestamp()
         AND NOT (v.session_id = sess AND v.source = src)
         AND CASE b.scope WHEN 'world' THEN true
           WHEN 'player' THEN v.principal_id = f.principal_id ELSE v.session_id = sess END;
    END IF;
    IF used + held + 1 > b.max_quantity THEN why := 'usage_budget_exhausted'; EXIT; END IF;
  END LOOP;
  RETURN why;
END $$;
REVOKE ALL ON FUNCTION clockgrove.usage_budget_refusal(clockgrove.conversation_turn_fibers,text,text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION clockgrove.admit_usage(t text, sess text, msg text, cat text, res text, src text, preview_provider_withheld boolean DEFAULT false, audit_paired_provider boolean DEFAULT false) RETURNS TABLE(decision text, cause text, hook_id text, hook_url text, world_id text, timeline_id text, space_id text, principal_id text, persona_id text, actor_id text, run_id text, resource text, preview_model boolean, budget_snapshots jsonb)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
#variable_conflict use_column
DECLARE
  f clockgrove.conversation_turn_fibers%ROWTYPE;
  sp text;
  why text := NULL;
  hook clockgrove.usage_admission_hooks%ROWTYPE;
  qualified boolean;
  md text;
  reservation bigint;
BEGIN
  IF cat NOT IN ('model_call', 'tool_call')
     OR src NOT IN ('run_step', 'wake_triage', 'moderation_shadow', 'actor_reply_shadow',
       'scene_reference')
     OR (src <> 'run_step' AND cat <> 'model_call')
     OR NOT clockgrove.runtime_can_access(t, 'conversation')
     OR NOT clockgrove.runtime_conversation_participant(t, sess) THEN
    RAISE EXCEPTION 'usage admission refused' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO f FROM clockgrove.conversation_turn_fibers x
   WHERE x.tenant_id = t AND x.session_id = sess AND x.message_id = msg;
  IF NOT FOUND OR f.principal_id IS DISTINCT FROM clockgrove.runtime_principal_id() THEN
    RAISE EXCEPTION 'usage admission refused' USING ERRCODE = '42501';
  END IF;
  SELECT c.space_id INTO STRICT sp FROM clockgrove.conversation_sessions c
   WHERE c.tenant_id = t AND c.session_id = sess;
  -- Serialize the selector's admission with cancellation, including before the external hook.
  IF res='memory.selection' AND cat='model_call' AND src='run_step' THEN
    SELECT * INTO f FROM clockgrove.conversation_turn_fibers x
      WHERE x.tenant_id=t AND x.session_id=sess AND x.message_id=msg FOR UPDATE;
    IF NOT FOUND OR f.phase<>'accepted' OR f.memory_selection IS NULL
       OR f.memory_selection ?| ARRAY['selected','dispatched'] THEN
      RAISE EXCEPTION 'memory selection reservation required' USING ERRCODE='42501';
    END IF;
  END IF;
  IF res IS NULL AND cat = 'model_call' AND src = 'run_step' THEN
    SELECT r.model INTO res FROM clockgrove.agent_runs r
     WHERE r.tenant_id = t AND r.run_id = f.run_id;
  END IF;
  IF f.preview_fixture_run_key IS NOT NULL THEN
    PERFORM clockgrove.require_paired_fixture(t,f.world_id,f.timeline_id,sess,f.actor_id,f.principal_id,f.preview_fixture_run_key);
    IF cat <> 'model_call' OR src <> 'run_step' OR res IS DISTINCT FROM 'scripted.paired-greeting-v1' THEN
      RAISE EXCEPTION 'paired turn admits only its declared fixture' USING ERRCODE='42501';
    END IF;
    SELECT * INTO STRICT f FROM clockgrove.conversation_turn_fibers x
      WHERE x.tenant_id=t AND x.session_id=sess AND x.message_id=msg FOR UPDATE;
    IF f.preview_fixture_admission IS NOT NULL THEN
      -- A retry reuses this reservation, subject to the current branch activity gate.
      IF NOT clockgrove.admit_preview_activity(t,f.world_id,f.timeline_id) THEN
        RETURN QUERY SELECT 'refused'::text,'branch_stopped'::text,NULL::text,NULL::text,f.world_id,
          f.timeline_id,sp,f.principal_id,f.persona_id,f.actor_id,f.run_id,res,true,NULL::jsonb;
        RETURN;
      END IF;
      RETURN QUERY SELECT CASE WHEN f.preview_fixture_admission='admitted' THEN 'admitted' ELSE 'refused' END,
        nullif(f.preview_fixture_admission,'admitted'), NULL::text,NULL::text,f.world_id,f.timeline_id,sp,
        f.principal_id,f.persona_id,f.actor_id,f.run_id,res,true,NULL::jsonb;
      RETURN;
    END IF;
  END IF;
  PERFORM clockgrove.usage_admission_lock(t, f.world_id);
  -- A restricted or paused space spends nothing: refused before any budget or the hook is asked.
  SELECT m.mode INTO md FROM clockgrove.world_modes m
   WHERE m.tenant_id = t AND m.world_id = f.world_id AND m.timeline_id = f.timeline_id
     AND m.space_id = sp;
  IF md IN ('restricted', 'paused') THEN why := 'world_mode_' || md; END IF;
  IF cat = 'model_call' AND NOT EXISTS (
    SELECT 1 FROM clockgrove.timelines tl WHERE tl.tenant_id = t AND tl.world_id = f.world_id
      AND tl.timeline_id = f.timeline_id AND tl.kind = 'live'
  ) THEN
    -- Hold the same world gate as physical branch activity until this reservation commits.
    IF why IS NULL AND NOT clockgrove.admit_preview_activity(t, f.world_id, f.timeline_id) THEN
      why := 'branch_stopped';
    END IF;
    IF why IS NULL THEN
      -- Reserve one dispatch before invoking the model. An interrupted attempt stays charged.
      UPDATE clockgrove.timelines tl SET model_calls_admitted = tl.model_calls_admitted + 1
        FROM clockgrove.fork_manifests fm
       WHERE tl.tenant_id = t AND tl.world_id = f.world_id AND tl.timeline_id = f.timeline_id
         AND tl.kind = 'branch' AND tl.state = 'active'
         AND fm.tenant_id = tl.tenant_id AND fm.world_id = tl.world_id
         AND fm.branch_timeline_id = tl.timeline_id
         AND tl.model_calls_admitted < coalesce((fm.manifest->>'modelCallLimit')::bigint, 0)
       RETURNING tl.model_calls_admitted INTO reservation;
      IF NOT FOUND THEN
        why := 'preview_model_budget_exhausted';
      ELSIF preview_provider_withheld AND src='run_step' THEN
        INSERT INTO clockgrove.preview_model_binding_denials
          (tenant_id,world_id,timeline_id,reservation_ordinal,space_id,principal_id,actor_id,session_id,message_id,run_id)
          VALUES (t,f.world_id,f.timeline_id,reservation,sp,f.principal_id,f.actor_id,sess,msg,f.run_id);
        PERFORM clockgrove.record_inspector_access(f.world_id,f.timeline_id,sp,NULL,'deny',
          'preview_credential_denied','model-provider-credential',NULL);
      END IF;
    END IF;
    IF f.preview_fixture_run_key IS NOT NULL AND (why IS NULL OR why='preview_model_budget_exhausted') THEN
      -- Recovery returns the saved result above, so this audit and its funded reservation happen once.
      IF why IS NULL AND audit_paired_provider THEN
        PERFORM clockgrove.record_inspector_access(f.world_id,f.timeline_id,sp,NULL,'deny',
          'preview_credential_denied','model-provider-credential',NULL);
      END IF;
      UPDATE clockgrove.conversation_turn_fibers x SET preview_fixture_admission=coalesce(why,'admitted')
        WHERE x.tenant_id=t AND x.session_id=sess AND x.message_id=msg;
    END IF;
    RETURN QUERY SELECT CASE WHEN why IS NULL THEN 'admitted' ELSE 'refused' END, why,
      NULL::text, NULL::text, f.world_id, f.timeline_id, sp, f.principal_id, f.persona_id,
      f.actor_id, f.run_id, res, true, NULL::jsonb;
    RETURN;
  END IF;
  IF cat = 'tool_call' AND NOT EXISTS (
    SELECT 1 FROM clockgrove.timelines tl WHERE tl.tenant_id=t AND tl.world_id=f.world_id
      AND tl.timeline_id=f.timeline_id AND tl.kind='live'
  ) AND why IS NULL AND NOT clockgrove.admit_preview_activity(t,f.world_id,f.timeline_id) THEN
    why := 'branch_stopped';
  END IF;
  budget_snapshots := CASE WHEN why IS NULL
    THEN clockgrove.usage_budget_snapshots(t, f.world_id, cat) ELSE '[]'::jsonb END;
  IF why IS NULL THEN
    why := clockgrove.usage_budget_refusal(f,sp,cat,src);
  END IF;
  SELECT h.* INTO hook FROM clockgrove.usage_admission_hooks h
   WHERE h.tenant_id = t AND h.world_id = f.world_id AND h.timeline_id = f.timeline_id
     AND h.space_id = sp AND h.url IS NOT NULL
     AND EXISTS (SELECT 1 FROM clockgrove.timelines tl WHERE tl.tenant_id=t
       AND tl.world_id=f.world_id AND tl.timeline_id=f.timeline_id AND tl.kind='live');
  IF FOUND AND why IS NULL THEN
    qualified := EXISTS (
      SELECT 1 FROM clockgrove.world_memberships m
       WHERE m.tenant_id = hook.tenant_id AND m.world_id = hook.world_id
         AND m.timeline_id = hook.timeline_id AND m.space_id = hook.space_id
         AND m.principal_id = hook.principal_id AND clockgrove.membership_in_force(m)
         AND 'runtime:world-inspect' = ANY(m.grants)
         AND clockgrove.usage_webhook_authority(m.roles, m.grants, m.principal_id)
         AND m.privacy_ceiling->'allowedCategories' ? 'operator_evidence');
    -- A hook is a limit on spend: one whose registrar lost the authority is not asked, and its
    -- space refuses rather than lose the limit.
    IF NOT qualified THEN
      why := coalesce(why, 'usage_admission_unavailable');
      hook := NULL;
    END IF;
  END IF;
  IF why IS NULL AND src <> 'actor_reply_shadow' THEN
    INSERT INTO clockgrove.usage_reservations AS v (tenant_id, session_id, category, source,
      world_id, timeline_id, space_id, principal_id, expires_at)
    VALUES (t, sess, cat, src, f.world_id, f.timeline_id, sp, f.principal_id,
      statement_timestamp() + interval '300 seconds')
    ON CONFLICT (tenant_id, session_id, category, source)
    DO UPDATE SET world_id = EXCLUDED.world_id, timeline_id = EXCLUDED.timeline_id,
      space_id = EXCLUDED.space_id, principal_id = EXCLUDED.principal_id,
      expires_at = EXCLUDED.expires_at;
  END IF;
  IF why IS NOT NULL THEN hook := NULL; END IF;
  RETURN QUERY SELECT CASE WHEN why IS NULL THEN 'admitted' ELSE 'refused' END, why,
    hook.hook_id, hook.url, f.world_id, f.timeline_id, sp, f.principal_id, f.persona_id,
    f.actor_id, f.run_id, res, false, budget_snapshots;
END $$;

CREATE FUNCTION clockgrove.memory_recall_state(t text,s text,m text,epoch bigint) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE f clockgrove.conversation_turn_fibers%ROWTYPE; sp text; available boolean;
BEGIN
  IF NOT clockgrove.runtime_can_access(t,'conversation')
     OR NOT clockgrove.runtime_conversation_participant(t,s) THEN
    RAISE EXCEPTION 'memory recall refused' USING ERRCODE='42501';
  END IF;
  SELECT * INTO STRICT f FROM clockgrove.conversation_turn_fibers
    WHERE tenant_id=t AND session_id=s AND message_id=m AND lease_epoch=epoch
      AND principal_id=clockgrove.runtime_principal_id();
  IF clockgrove.actor_memory_access(t,s) IS DISTINCT FROM 'readable' THEN
    RETURN jsonb_build_object('available',false,'selection',NULL);
  END IF;
  IF f.memory_selection IS NOT NULL THEN
    RETURN jsonb_build_object('available',false,'selection',jsonb_build_object(
      'callId',f.memory_selection->'callId','selected',
      (SELECT candidate FROM clockgrove.turn_memory_selections
        WHERE tenant_id=t AND session_id=s AND message_id=m)));
  END IF;
  SELECT space_id INTO STRICT sp FROM clockgrove.conversation_sessions WHERE tenant_id=t AND session_id=s;
  SELECT CASE WHEN tl.kind='live'
      THEN clockgrove.usage_budget_refusal(f,sp,'model_call','run_step') IS NULL
      ELSE tl.state='active' AND tl.model_calls_admitted<coalesce((fm.manifest->>'modelCallLimit')::bigint,0)
    END INTO available
    FROM clockgrove.timelines tl LEFT JOIN clockgrove.fork_manifests fm
      ON fm.tenant_id=tl.tenant_id AND fm.world_id=tl.world_id AND fm.branch_timeline_id=tl.timeline_id
    WHERE tl.tenant_id=t AND tl.world_id=f.world_id AND tl.timeline_id=f.timeline_id;
  RETURN jsonb_build_object('available',coalesce(available,false),'selection',NULL);
END $$;

-- Before the first run, only memory selection can hold a model step. Leave room for the reply.
CREATE FUNCTION clockgrove.reserve_memory_selection(t text,s text,m text,epoch bigint,max_steps integer,max_cost bigint,ceiling_cost bigint,reply_cost bigint,call_id text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE f clockgrove.conversation_turn_fibers%ROWTYPE;
BEGIN
  IF NOT clockgrove.runtime_can_access(t,'conversation')
     OR NOT clockgrove.runtime_conversation_participant(t,s)
     OR call_id IS NULL OR octet_length(call_id) NOT BETWEEN 1 AND 256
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
    SET memory_selection=jsonb_build_object('callId',call_id),
        research_max_model_steps=coalesce(research_max_model_steps,max_steps),
        research_max_cost_microusd=coalesce(research_max_cost_microusd,max_cost),
        research_model_steps=1,
        research_reserved_microusd=research_reserved_microusd+ceiling_cost,
        research_step_reserved_microusd=ceiling_cost
    WHERE tenant_id=t AND session_id=s AND message_id=m;
  RETURN true;
END $$;

CREATE FUNCTION clockgrove.dispatch_memory_selection(t text,s text,m text,epoch bigint) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  IF NOT clockgrove.runtime_can_access(t,'conversation')
     OR NOT clockgrove.runtime_conversation_participant(t,s) THEN
    RAISE EXCEPTION 'memory selection dispatch refused' USING ERRCODE='42501';
  END IF;
  UPDATE clockgrove.conversation_turn_fibers f
    SET memory_selection=f.memory_selection || '{"dispatched":true}'::jsonb
    WHERE f.tenant_id=t AND f.session_id=s AND f.message_id=m AND f.lease_epoch=epoch
      AND f.phase='accepted' AND f.principal_id=clockgrove.runtime_principal_id()
      AND f.memory_selection IS NOT NULL AND NOT (f.memory_selection ?| ARRAY['selected','dispatched'])
      AND (EXISTS (SELECT 1 FROM clockgrove.usage_reservations r WHERE r.tenant_id=t AND r.session_id=s
        AND r.category='model_call' AND r.source='run_step' AND r.expires_at>statement_timestamp())
        OR EXISTS (SELECT 1 FROM clockgrove.timelines tl WHERE tl.tenant_id=t
          AND tl.world_id=f.world_id AND tl.timeline_id=f.timeline_id AND tl.kind='branch'));
  RETURN FOUND;
END $$;

CREATE FUNCTION clockgrove.meter_memory_selection(t text,s text,m text,q jsonb,st text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE f clockgrove.conversation_turn_fibers%ROWTYPE; sp text;
BEGIN
  SELECT * INTO STRICT f FROM clockgrove.conversation_turn_fibers
    WHERE tenant_id=t AND session_id=s AND message_id=m;
  SELECT space_id INTO STRICT sp FROM clockgrove.conversation_sessions WHERE tenant_id=t AND session_id=s;
  PERFORM clockgrove.usage_feed_lock(t,f.world_id,f.timeline_id);
  INSERT INTO clockgrove.usage_events (
    tenant_id,event_id,world_id,timeline_id,space_id,category,source,resource,status,
    principal_id,persona_id,actor_id,session_id,quantities,occurred_at,world_time
  ) VALUES (
    t,'memory_selection:' || encode(sha256(convert_to(jsonb_build_array(s,m)::text,'UTF8')),'hex'),
    f.world_id,f.timeline_id,sp,'model_call','run_step','memory.selection',st,
    f.principal_id,f.persona_id,f.actor_id,s,q,statement_timestamp(),
    clockgrove.usage_world_time(t,f.world_id,f.timeline_id,sp)
  );
END $$;

CREATE FUNCTION clockgrove.settle_memory_selection(t text,s text,m text,epoch bigint,usage jsonb) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE f clockgrove.conversation_turn_fibers%ROWTYPE; q jsonb; cost bigint; picked text;
BEGIN
  IF NOT clockgrove.runtime_can_access(t,'conversation')
     OR NOT clockgrove.runtime_conversation_participant(t,s)
     OR jsonb_typeof(usage->'selected') NOT IN ('null','string')
     OR jsonb_typeof(usage) IS DISTINCT FROM 'object' OR coalesce(usage->>'status','') NOT IN ('succeeded','failed') THEN
    RAISE EXCEPTION 'memory selection settlement refused' USING ERRCODE='42501';
  END IF;
  SELECT * INTO f FROM clockgrove.conversation_turn_fibers
    WHERE tenant_id=t AND session_id=s AND message_id=m AND principal_id=clockgrove.runtime_principal_id() FOR UPDATE;
  IF f.memory_selection ? 'selected' THEN RETURN; END IF;
  IF NOT FOUND OR f.lease_epoch IS DISTINCT FROM epoch OR f.phase<>'accepted'
     OR f.memory_selection IS NULL OR f.research_model_steps<>1 OR f.research_step_reserved_microusd=0 THEN
    RAISE EXCEPTION 'memory selection reservation required' USING ERRCODE='42501';
  END IF;
  q:=clockgrove.shadow_usage_quantities(jsonb_build_object('usage',usage));
  IF q->'calls' IS DISTINCT FROM '0'::jsonb AND NOT (f.memory_selection ? 'dispatched') THEN
    RAISE EXCEPTION 'memory selection was not admitted' USING ERRCODE='42501';
  END IF;
  cost:=CASE WHEN q->'calls'='0'::jsonb THEN 0
    WHEN jsonb_typeof(usage->'costMicrousd')='number' AND (usage->>'costMicrousd') ~ '^[0-9]+$'
    THEN least((usage->>'costMicrousd')::numeric, f.research_step_reserved_microusd)::bigint END;
  IF usage->>'status'='succeeded' AND q->'calls'='1'::jsonb THEN picked:=usage->>'selected'; END IF;
  IF picked IS NOT NULL THEN
    INSERT INTO clockgrove.turn_memory_selections(tenant_id,session_id,message_id,candidate)
      VALUES (t,s,m,picked);
  END IF;
  UPDATE clockgrove.conversation_turn_fibers
    SET memory_selection=jsonb_build_object('callId',f.memory_selection->'callId','selected',picked IS NOT NULL),
        research_model_answers=1,
        research_known_cost_microusd=research_known_cost_microusd+coalesce(cost,0),
        research_unknown_cost_count=research_unknown_cost_count+CASE WHEN cost IS NULL THEN 1 ELSE 0 END,
        research_released_microusd=research_released_microusd+coalesce(research_step_reserved_microusd-cost,0),
        research_step_reserved_microusd=0
    WHERE tenant_id=t AND session_id=s AND message_id=m;
  PERFORM clockgrove.meter_memory_selection(t,s,m,q,usage->>'status');
END $$;

REVOKE ALL ON FUNCTION clockgrove.memory_recall_state(text,text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.memory_recall_state(text,text,text,bigint) TO clockgrove_runtime;
REVOKE ALL ON FUNCTION clockgrove.dispatch_memory_selection(text,text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.dispatch_memory_selection(text,text,text,bigint) TO clockgrove_runtime;
REVOKE ALL ON FUNCTION clockgrove.meter_memory_selection(text,text,text,jsonb,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION clockgrove.reserve_memory_selection(text,text,text,bigint,integer,bigint,bigint,bigint,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.reserve_memory_selection(text,text,text,bigint,integer,bigint,bigint,bigint,text) TO clockgrove_runtime;
REVOKE ALL ON FUNCTION clockgrove.settle_memory_selection(text,text,text,bigint,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.settle_memory_selection(text,text,text,bigint,jsonb) TO clockgrove_runtime;
