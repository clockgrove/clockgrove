-- Issue 543, part 2: the world graph's bounded traversal read and its audit subject.
--
-- - `traverse_world_graph` walks the graph from one node under the caller's own authority: row-level
--   security (0097) admits only the caller's tenant and the access classes its ceiling holds, so an
--   edge or node of another tenant, or of a class the ceiling lacks, is never read; world and
--   timeline are its parameters. Bounds (owner decision): depth 4 and 256 nodes. A walk reaching more
--   nodes than its cap is refused whole (CG028), never answered in part; a request outside the bounds
--   is refused (CG029). The runtime sets the 2 s statement deadline on the calling transaction.
-- - Each traversal is audited in `inspector_accesses` with subject `world-graph`, its entry the start
--   node.

ALTER TABLE clockgrove.inspector_accesses
  DROP CONSTRAINT inspector_accesses_subject_check,
  DROP CONSTRAINT inspector_accesses_subject_entry,
  ADD CONSTRAINT inspector_accesses_subject_check CHECK (
    subject IN (
      'causal-chain', 'runtime-state', 'event', 'scheduled-action', 'client-view', 'agent-runs',
      'context-manifest', 'actor-documents', 'usage-events', 'actor-mute', 'journal',
      'usage-webhook', 'usage-budget', 'usage-admission-hook', 'world-mode', 'world-offer',
      'world-graph'
    )
  ),
  ADD CONSTRAINT inspector_accesses_subject_entry
    CHECK ((subject IN ('event', 'scheduled-action', 'usage-webhook', 'usage-budget',
      'usage-admission-hook', 'world-mode', 'world-offer', 'world-graph')) = (entry_id IS NOT NULL));

-- The walk is breadth first: each level reads the edges of the given types incident to the frontier
-- (`out`: from it, `in`: to it, `both`), open ones or, with `p_as_of`, those valid at that simulation
-- time, whose far node the caller may read. Returns NULL when the start node is absent or unreadable;
-- else { nodes: [{ nodeId, kind, depth }], edges: [{ edgeId, type, from, to, validFrom, validTo,
-- recordedFrom, recordedTo, supersededBy, accessClass, evidence: [{ role, eventId, eventType,
-- simulationTime, recordedAt, commandId }] }] }, with simulation times as decimal strings, recorded
-- times in UTC to the microsecond, and evidence source first.
CREATE FUNCTION clockgrove.traverse_world_graph(
  p_tenant_id text,
  p_world_id text,
  p_timeline_id text,
  p_start text,
  p_edge_types text[],
  p_direction text,
  p_max_depth integer,
  p_max_nodes integer,
  p_as_of bigint
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, clockgrove
AS $$
DECLARE
  seen jsonb;
  frontier text[];
  reached text[];
  edge_ids text[] := '{}';
  level integer := 0;
BEGIN
  IF p_max_depth IS NULL OR p_max_depth NOT BETWEEN 1 AND 4
    OR p_max_nodes IS NULL OR p_max_nodes NOT BETWEEN 1 AND 256
    OR p_direction IS NULL OR p_direction NOT IN ('out', 'in', 'both')
    OR coalesce(cardinality(p_edge_types), 0) = 0
    OR NOT p_edge_types <@ ARRAY['parent-of', 'member-of', 'located-in', 'asserted', 'supports',
                                 'contradicts', 'derived-from', 'promised'] THEN
    RAISE EXCEPTION 'graph traversal request out of bounds' USING ERRCODE = 'CG029';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM clockgrove.graph_nodes
     WHERE tenant_id = p_tenant_id AND world_id = p_world_id AND timeline_id = p_timeline_id
       AND node_id = p_start
  ) THEN
    RETURN NULL;
  END IF;
  seen := jsonb_build_object(p_start, 0);
  frontier := ARRAY[p_start];
  WHILE level < p_max_depth AND cardinality(frontier) > 0 LOOP
    level := level + 1;
    WITH step AS (
      SELECT edge.edge_id, CASE WHEN edge.from_node = ANY (frontier) AND p_direction <> 'in'
                                THEN edge.to_node ELSE edge.from_node END AS far
        FROM clockgrove.graph_edges AS edge
       WHERE edge.tenant_id = p_tenant_id AND edge.world_id = p_world_id
         AND edge.timeline_id = p_timeline_id AND edge.edge_type = ANY (p_edge_types)
         AND ((p_direction <> 'in' AND edge.from_node = ANY (frontier))
              OR (p_direction <> 'out' AND edge.to_node = ANY (frontier)))
         AND CASE WHEN p_as_of IS NULL THEN edge.valid_to IS NULL
                  ELSE edge.valid_from <= p_as_of AND (edge.valid_to IS NULL OR edge.valid_to > p_as_of)
             END
    ), readable AS (
      SELECT step.edge_id, step.far
        FROM step
        JOIN clockgrove.graph_nodes AS node
          ON node.tenant_id = p_tenant_id AND node.world_id = p_world_id
         AND node.timeline_id = p_timeline_id AND node.node_id = step.far
    )
    SELECT coalesce(array_agg(DISTINCT readable.edge_id), '{}'),
           coalesce(array_agg(DISTINCT readable.far) FILTER (WHERE NOT seen ? readable.far), '{}')
      INTO reached, frontier
      FROM readable;
    edge_ids := ARRAY(SELECT DISTINCT unnest(edge_ids || reached));
    seen := seen || coalesce(
      (SELECT jsonb_object_agg(far, level) FROM unnest(frontier) AS far), '{}'::jsonb
    );
    IF (SELECT count(*) FROM jsonb_object_keys(seen)) > p_max_nodes THEN
      RAISE EXCEPTION 'graph traversal reached more than % nodes', p_max_nodes USING ERRCODE = 'CG028';
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'nodes', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
               'nodeId', node.node_id, 'kind', node.node_kind, 'depth', (seen ->> node.node_id)::integer
             ) ORDER BY (seen ->> node.node_id)::integer, node.node_id), '[]'::jsonb)
        FROM clockgrove.graph_nodes AS node
       WHERE node.tenant_id = p_tenant_id AND node.world_id = p_world_id
         AND node.timeline_id = p_timeline_id AND seen ? node.node_id
    ),
    'edges', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
               'edgeId', edge.edge_id, 'type', edge.edge_type, 'from', edge.from_node,
               'to', edge.to_node, 'validFrom', edge.valid_from::text, 'validTo', edge.valid_to::text,
               'recordedFrom', to_char(edge.recorded_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
               'recordedTo', to_char(edge.recorded_to AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
               'supersededBy', edge.superseded_by, 'accessClass', edge.access_class,
               'evidence', (
                 SELECT coalesce(jsonb_agg(jsonb_build_object(
                          'role', evidence.role, 'eventId', event.event_id,
                          'eventType', event.event_type,
                          'simulationTime', event.simulation_time::text,
                          'recordedAt', to_char(event.recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
                          'commandId', event.command_id
                        ) ORDER BY evidence.role = 'ended'), '[]'::jsonb)
                   FROM clockgrove.graph_evidence AS evidence
                   JOIN clockgrove.events AS event
                     ON event.tenant_id = evidence.tenant_id AND event.event_id = evidence.event_id
                  WHERE evidence.tenant_id = edge.tenant_id AND evidence.edge_id = edge.edge_id
               )
             ) ORDER BY edge.valid_from, edge.edge_id), '[]'::jsonb)
        FROM clockgrove.graph_edges AS edge
       WHERE edge.tenant_id = p_tenant_id AND edge.edge_id = ANY (edge_ids)
    )
  );
END;
$$;
REVOKE ALL ON FUNCTION
  clockgrove.traverse_world_graph(text, text, text, text, text[], text, integer, integer, bigint)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  clockgrove.traverse_world_graph(text, text, text, text, text[], text, integer, integer, bigint)
  TO clockgrove_runtime;
