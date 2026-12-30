-- The world graph.
-- An earlier area's constraint, trigger or policy that needs an object of this area follows it here.

SET check_function_bodies = false;
SELECT pg_catalog.set_config('search_path', '', false);

CREATE FUNCTION clockgrove.graph_open_edge(p_tenant_id text, p_world_id text, p_timeline_id text, p_from text, p_type text, p_before bigint) RETURNS text
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT edge.edge_id
    FROM clockgrove.graph_edges AS edge
    JOIN clockgrove.events AS opened
      ON opened.tenant_id = edge.tenant_id AND opened.event_id = edge.source_event_id
   WHERE edge.tenant_id = p_tenant_id AND edge.world_id = p_world_id
     AND edge.timeline_id = p_timeline_id AND edge.from_node = p_from AND edge.edge_type = p_type
     AND edge.valid_to IS NULL AND opened.journal_position < p_before
   ORDER BY opened.journal_position DESC, edge.edge_id DESC
   LIMIT 1
$$;

CREATE FUNCTION clockgrove.guard_graph_edge() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF OLD.valid_to IS NOT NULL
    OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.world_id IS DISTINCT FROM OLD.world_id
    OR NEW.timeline_id IS DISTINCT FROM OLD.timeline_id
    OR NEW.edge_id IS DISTINCT FROM OLD.edge_id
    OR NEW.edge_type IS DISTINCT FROM OLD.edge_type
    OR NEW.from_node IS DISTINCT FROM OLD.from_node
    OR NEW.to_node IS DISTINCT FROM OLD.to_node
    OR NEW.source_event_id IS DISTINCT FROM OLD.source_event_id
    OR NEW.valid_from IS DISTINCT FROM OLD.valid_from
    OR NEW.recorded_from IS DISTINCT FROM OLD.recorded_from
    OR NEW.access_class IS DISTINCT FROM OLD.access_class
    OR NEW.principal_id IS DISTINCT FROM OLD.principal_id THEN
    RAISE EXCEPTION 'a graph edge only closes, once' USING ERRCODE = 'CG006';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION clockgrove.guard_graph_node() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.world_id IS DISTINCT FROM OLD.world_id
    OR NEW.timeline_id IS DISTINCT FROM OLD.timeline_id
    OR NEW.node_id IS DISTINCT FROM OLD.node_id
    OR NEW.node_kind IS DISTINCT FROM OLD.node_kind
    OR NEW.access_class IS DISTINCT FROM OLD.access_class
    OR NEW.principal_id IS DISTINCT FROM OLD.principal_id
    OR NOT EXISTS (
      SELECT 1
        FROM clockgrove.events AS earlier
        JOIN clockgrove.events AS named
          ON named.tenant_id = OLD.tenant_id AND named.event_id = OLD.first_event_id
       WHERE earlier.tenant_id = NEW.tenant_id AND earlier.event_id = NEW.first_event_id
         AND earlier.world_id = NEW.world_id AND earlier.timeline_id = NEW.timeline_id
         AND earlier.journal_position < named.journal_position
    ) THEN
    RAISE EXCEPTION 'a graph node only names an earlier first event' USING ERRCODE = 'CG006';
  END IF;
  RETURN NEW;
END;
$$;

-- Adds a batch to a world's graph, after the world's birth graph if nobody has asked for that yet.
CREATE FUNCTION clockgrove.project_world_graph(p_tenant_id text, p_world_id text, p_timeline_id text, p_batch jsonb) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  PERFORM clockgrove.ensure_world_graph(p_tenant_id, p_world_id);
  RETURN clockgrove.write_world_graph(p_tenant_id, p_world_id, p_timeline_id, p_batch);
END;
$$;

CREATE FUNCTION clockgrove.write_world_graph(p_tenant_id text, p_world_id text, p_timeline_id text, p_batch jsonb) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  principal text := clockgrove.runtime_principal_id();
  node jsonb;
  op jsonb;
  source record;
  open_edge text;
  changed integer := 0;
  affected integer;
BEGIN
  FOR node IN SELECT value FROM jsonb_array_elements(coalesce(p_batch->'nodes', '[]'::jsonb)) LOOP
    INSERT INTO clockgrove.graph_nodes
      (tenant_id, world_id, timeline_id, node_id, node_kind, first_event_id, access_class, principal_id)
    SELECT p_tenant_id, p_world_id, p_timeline_id, node->>'nodeId', node->>'kind', event.event_id,
           event.privacy_class, principal
      FROM clockgrove.events AS event
     WHERE event.tenant_id = p_tenant_id AND event.event_id = node->>'eventId'
       AND event.world_id = p_world_id AND event.timeline_id = p_timeline_id
    ON CONFLICT (tenant_id, world_id, timeline_id, node_id) DO NOTHING;
    GET DIAGNOSTICS affected = ROW_COUNT;
    changed := changed + affected;
    IF affected = 0 THEN
      -- The name is another kind of thing's: nothing of this batch may be told of that one.
      -- One the writer cannot see is another kind's too: it writes and reads what is public.
      IF NOT EXISTS (
        SELECT 1 FROM clockgrove.graph_nodes AS kept
         WHERE kept.tenant_id = p_tenant_id AND kept.world_id = p_world_id
           AND kept.timeline_id = p_timeline_id AND kept.node_id = node->>'nodeId'
           AND kept.node_kind = node->>'kind'
      ) THEN
        RAISE EXCEPTION 'a graph node keeps its kind: %', node->>'nodeId' USING ERRCODE = 'CG006';
      END IF;
      UPDATE clockgrove.graph_nodes AS kept SET first_event_id = earlier.event_id
        FROM clockgrove.events AS earlier, clockgrove.events AS named
       WHERE kept.tenant_id = p_tenant_id AND kept.world_id = p_world_id
         AND kept.timeline_id = p_timeline_id AND kept.node_id = node->>'nodeId'
         AND earlier.tenant_id = p_tenant_id AND earlier.event_id = node->>'eventId'
         AND earlier.world_id = p_world_id AND earlier.timeline_id = p_timeline_id
         AND earlier.privacy_class = kept.access_class
         AND named.tenant_id = kept.tenant_id AND named.event_id = kept.first_event_id
         AND earlier.journal_position < named.journal_position;
      GET DIAGNOSTICS affected = ROW_COUNT;
      changed := changed + affected;
    END IF;
  END LOOP;

  FOR op IN SELECT value FROM jsonb_array_elements(coalesce(p_batch->'ops', '[]'::jsonb)) LOOP
    SELECT event.event_id, event.privacy_class, event.recorded_at, event.journal_position INTO source
      FROM clockgrove.events AS event
     WHERE event.tenant_id = p_tenant_id AND event.event_id = op->>'eventId'
       AND event.world_id = p_world_id AND event.timeline_id = p_timeline_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'graph op cites no event of this world: %', op->>'eventId'
        USING ERRCODE = 'CG006';
    END IF;
    IF op->>'op' = 'open' THEN
      IF NOT EXISTS (
        SELECT 1 FROM clockgrove.graph_edges
         WHERE tenant_id = p_tenant_id AND edge_id = op->>'edgeId'
      ) THEN
        INSERT INTO clockgrove.graph_edges
          (tenant_id, world_id, timeline_id, edge_id, edge_type, from_node, to_node, source_event_id,
           valid_from, recorded_from, access_class, principal_id)
        VALUES (p_tenant_id, p_world_id, p_timeline_id, op->>'edgeId', op->>'type', op->>'from',
                op->>'to', source.event_id, (op->>'validFrom')::bigint, source.recorded_at,
                source.privacy_class, principal);
        INSERT INTO clockgrove.graph_evidence
          (tenant_id, world_id, timeline_id, edge_id, event_id, role, access_class, principal_id)
        VALUES (p_tenant_id, p_world_id, p_timeline_id, op->>'edgeId', source.event_id, 'source',
                source.privacy_class, principal);
        changed := changed + 1;
      END IF;
      -- Also when the edge was there: the command path may have opened it before a rebuild opened
      -- the subject's earlier edges, which it closes now.
      IF coalesce((op->>'closes')::boolean, false) THEN
        open_edge := clockgrove.graph_open_edge(
          p_tenant_id, p_world_id, p_timeline_id, op->>'from', op->>'type', source.journal_position
        );
        IF open_edge IS NOT NULL THEN
          UPDATE clockgrove.graph_edges
             SET valid_to = (op->>'validFrom')::bigint, recorded_to = source.recorded_at,
                 ended_by_event_id = source.event_id, superseded_by = op->>'edgeId'
           WHERE tenant_id = p_tenant_id AND edge_id = open_edge;
          INSERT INTO clockgrove.graph_evidence
            (tenant_id, world_id, timeline_id, edge_id, event_id, role, access_class, principal_id)
          VALUES (p_tenant_id, p_world_id, p_timeline_id, open_edge, source.event_id, 'ended',
                  source.privacy_class, principal);
          changed := changed + 1;
        END IF;
      END IF;
    ELSIF op->>'op' = 'end' THEN
      CONTINUE WHEN EXISTS (
        SELECT 1 FROM clockgrove.graph_evidence AS evidence
          JOIN clockgrove.graph_edges AS edge USING (tenant_id, edge_id)
         WHERE evidence.tenant_id = p_tenant_id AND evidence.event_id = source.event_id
           AND evidence.role = 'ended' AND edge.from_node = op->>'from' AND edge.edge_type = op->>'type'
      );
      open_edge := clockgrove.graph_open_edge(
        p_tenant_id, p_world_id, p_timeline_id, op->>'from', op->>'type', source.journal_position
      );
      IF open_edge IS NOT NULL THEN
        UPDATE clockgrove.graph_edges
           SET valid_to = (op->>'at')::bigint, recorded_to = source.recorded_at,
               ended_by_event_id = source.event_id
         WHERE tenant_id = p_tenant_id AND edge_id = open_edge;
        INSERT INTO clockgrove.graph_evidence
          (tenant_id, world_id, timeline_id, edge_id, event_id, role, access_class, principal_id)
        VALUES (p_tenant_id, p_world_id, p_timeline_id, open_edge, source.event_id, 'ended',
                source.privacy_class, principal);
        changed := changed + 1;
      END IF;
    ELSE
      RAISE EXCEPTION 'unknown graph op %', op->>'op' USING ERRCODE = 'CG006';
    END IF;
  END LOOP;
  RETURN changed;
END;
$$;

CREATE FUNCTION clockgrove.traverse_world_graph(p_tenant_id text, p_world_id text, p_timeline_id text, p_start text, p_edge_types text[], p_direction text, p_max_depth integer, p_max_nodes integer, p_as_of bigint) RETURNS jsonb
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'clockgrove'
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

CREATE TABLE clockgrove.graph_edges (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    edge_id text NOT NULL,
    edge_type text NOT NULL,
    from_node text NOT NULL,
    to_node text NOT NULL,
    source_event_id text NOT NULL,
    valid_from bigint NOT NULL,
    recorded_from timestamp with time zone NOT NULL,
    valid_to bigint,
    recorded_to timestamp with time zone,
    ended_by_event_id text,
    superseded_by text,
    access_class text NOT NULL,
    principal_id text NOT NULL,
    CONSTRAINT graph_edges_access_class_check CHECK ((access_class = ANY (ARRAY['public_scene'::text, 'private_cognition'::text, 'conversation'::text, 'credential'::text, 'operator_evidence'::text]))),
    CONSTRAINT graph_edges_check CHECK ((valid_to >= valid_from)),
    CONSTRAINT graph_edges_check1 CHECK ((((valid_to IS NULL) = (recorded_to IS NULL)) AND ((valid_to IS NULL) = (ended_by_event_id IS NULL)))),
    CONSTRAINT graph_edges_check2 CHECK (((superseded_by IS NULL) OR (valid_to IS NOT NULL))),
    CONSTRAINT graph_edges_edge_id_check CHECK (((octet_length(edge_id) >= 1) AND (octet_length(edge_id) <= 1100))),
    CONSTRAINT graph_edges_edge_type_check CHECK ((edge_type = ANY (ARRAY['parent-of'::text, 'member-of'::text, 'located-in'::text, 'asserted'::text, 'supports'::text, 'contradicts'::text, 'derived-from'::text, 'promised'::text]))),
    CONSTRAINT graph_edges_principal_id_check CHECK (((octet_length(principal_id) >= 1) AND (octet_length(principal_id) <= 1024)))
);

ALTER TABLE ONLY clockgrove.graph_edges FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.graph_evidence (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    edge_id text NOT NULL,
    event_id text NOT NULL,
    role text NOT NULL,
    access_class text NOT NULL,
    principal_id text NOT NULL,
    CONSTRAINT graph_evidence_access_class_check CHECK ((access_class = ANY (ARRAY['public_scene'::text, 'private_cognition'::text, 'conversation'::text, 'credential'::text, 'operator_evidence'::text]))),
    CONSTRAINT graph_evidence_principal_id_check CHECK (((octet_length(principal_id) >= 1) AND (octet_length(principal_id) <= 1024))),
    CONSTRAINT graph_evidence_role_check CHECK ((role = ANY (ARRAY['source'::text, 'ended'::text])))
);

ALTER TABLE ONLY clockgrove.graph_evidence FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.graph_nodes (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    node_id text NOT NULL,
    node_kind text NOT NULL,
    first_event_id text NOT NULL,
    access_class text NOT NULL,
    principal_id text NOT NULL,
    CONSTRAINT graph_nodes_access_class_check CHECK ((access_class = ANY (ARRAY['public_scene'::text, 'private_cognition'::text, 'conversation'::text, 'credential'::text, 'operator_evidence'::text]))),
    CONSTRAINT graph_nodes_node_id_check CHECK (((octet_length(node_id) >= 1) AND (octet_length(node_id) <= 1024))),
    CONSTRAINT graph_nodes_node_kind_check CHECK ((node_kind = ANY (ARRAY['actor'::text, 'object'::text, 'space'::text, 'household'::text, 'source'::text, 'claim'::text, 'evidence'::text]))),
    CONSTRAINT graph_nodes_principal_id_check CHECK (((octet_length(principal_id) >= 1) AND (octet_length(principal_id) <= 1024)))
);

ALTER TABLE ONLY clockgrove.graph_nodes FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY clockgrove.graph_edges
    ADD CONSTRAINT graph_edges_pkey PRIMARY KEY (tenant_id, edge_id);

ALTER TABLE ONLY clockgrove.graph_evidence
    ADD CONSTRAINT graph_evidence_pkey PRIMARY KEY (tenant_id, edge_id, role);

ALTER TABLE ONLY clockgrove.graph_nodes
    ADD CONSTRAINT graph_nodes_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, node_id);

CREATE INDEX graph_edges_from ON clockgrove.graph_edges USING btree (tenant_id, world_id, timeline_id, from_node, edge_type, valid_from);

CREATE INDEX graph_edges_open ON clockgrove.graph_edges USING btree (tenant_id, world_id, timeline_id, from_node, edge_type) WHERE (valid_to IS NULL);

CREATE INDEX graph_edges_to ON clockgrove.graph_edges USING btree (tenant_id, world_id, timeline_id, to_node, edge_type, valid_from);

CREATE INDEX graph_evidence_event ON clockgrove.graph_evidence USING btree (tenant_id, event_id);

CREATE TRIGGER graph_edges_guard BEFORE UPDATE ON clockgrove.graph_edges FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.guard_graph_edge();

CREATE TRIGGER graph_edges_no_delete BEFORE DELETE ON clockgrove.graph_edges FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER graph_edges_no_truncate BEFORE TRUNCATE ON clockgrove.graph_edges FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER graph_evidence_no_delete BEFORE DELETE ON clockgrove.graph_evidence FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER graph_evidence_no_truncate BEFORE TRUNCATE ON clockgrove.graph_evidence FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER graph_evidence_no_update BEFORE UPDATE ON clockgrove.graph_evidence FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER graph_nodes_guard BEFORE UPDATE ON clockgrove.graph_nodes FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.guard_graph_node();

CREATE TRIGGER graph_nodes_no_delete BEFORE DELETE ON clockgrove.graph_nodes FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER graph_nodes_no_truncate BEFORE TRUNCATE ON clockgrove.graph_nodes FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

ALTER TABLE ONLY clockgrove.graph_edges
    ADD CONSTRAINT graph_edges_tenant_id_ended_by_event_id_fkey FOREIGN KEY (tenant_id, ended_by_event_id) REFERENCES clockgrove.journal_events(tenant_id, event_id);

ALTER TABLE ONLY clockgrove.graph_edges
    ADD CONSTRAINT graph_edges_tenant_id_source_event_id_fkey FOREIGN KEY (tenant_id, source_event_id) REFERENCES clockgrove.journal_events(tenant_id, event_id);

ALTER TABLE ONLY clockgrove.graph_edges
    ADD CONSTRAINT graph_edges_tenant_id_superseded_by_fkey FOREIGN KEY (tenant_id, superseded_by) REFERENCES clockgrove.graph_edges(tenant_id, edge_id);

ALTER TABLE ONLY clockgrove.graph_edges
    ADD CONSTRAINT graph_edges_tenant_id_world_id_timeline_id_from_node_fkey FOREIGN KEY (tenant_id, world_id, timeline_id, from_node) REFERENCES clockgrove.graph_nodes(tenant_id, world_id, timeline_id, node_id);

ALTER TABLE ONLY clockgrove.graph_edges
    ADD CONSTRAINT graph_edges_tenant_id_world_id_timeline_id_to_node_fkey FOREIGN KEY (tenant_id, world_id, timeline_id, to_node) REFERENCES clockgrove.graph_nodes(tenant_id, world_id, timeline_id, node_id);

ALTER TABLE ONLY clockgrove.graph_evidence
    ADD CONSTRAINT graph_evidence_tenant_id_edge_id_fkey FOREIGN KEY (tenant_id, edge_id) REFERENCES clockgrove.graph_edges(tenant_id, edge_id);

ALTER TABLE ONLY clockgrove.graph_evidence
    ADD CONSTRAINT graph_evidence_tenant_id_event_id_fkey FOREIGN KEY (tenant_id, event_id) REFERENCES clockgrove.journal_events(tenant_id, event_id);

ALTER TABLE ONLY clockgrove.graph_nodes
    ADD CONSTRAINT graph_nodes_tenant_id_first_event_id_fkey FOREIGN KEY (tenant_id, first_event_id) REFERENCES clockgrove.journal_events(tenant_id, event_id);

ALTER TABLE ONLY clockgrove.graph_nodes
    ADD CONSTRAINT graph_nodes_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

-- Source-claim rows and their projection are written together by accept_graph_claim.
CREATE POLICY graph_edge_closer ON clockgrove.graph_edges FOR UPDATE USING ((edge_type NOT IN ('asserted','contradicts') AND clockgrove.runtime_can_access(tenant_id, access_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)))) WITH CHECK ((clockgrove.runtime_can_access(tenant_id, access_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND (EXISTS ( SELECT 1
   FROM clockgrove.journal_events ending
  WHERE ((ending.tenant_id = graph_edges.tenant_id) AND (ending.event_id = graph_edges.ended_by_event_id) AND (ending.world_id = graph_edges.world_id) AND (ending.timeline_id = graph_edges.timeline_id) AND (ending.privacy_class = graph_edges.access_class) AND (ending.recorded_at = graph_edges.recorded_to))))));

CREATE POLICY graph_edge_reader ON clockgrove.graph_edges FOR SELECT USING (clockgrove.runtime_can_access(tenant_id, access_class));

CREATE POLICY graph_edge_writer ON clockgrove.graph_edges FOR INSERT WITH CHECK ((edge_type NOT IN ('asserted','contradicts') AND clockgrove.runtime_can_access(tenant_id, access_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND (valid_to IS NULL) AND (EXISTS ( SELECT 1
   FROM clockgrove.journal_events source
  WHERE ((source.tenant_id = graph_edges.tenant_id) AND (source.event_id = graph_edges.source_event_id) AND (source.world_id = graph_edges.world_id) AND (source.timeline_id = graph_edges.timeline_id) AND (source.privacy_class = graph_edges.access_class) AND (source.recorded_at = graph_edges.recorded_from))))));

ALTER TABLE clockgrove.graph_edges ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.graph_evidence ENABLE ROW LEVEL SECURITY;

CREATE POLICY graph_evidence_reader ON clockgrove.graph_evidence FOR SELECT USING (clockgrove.runtime_can_access(tenant_id, access_class));

CREATE POLICY graph_evidence_writer ON clockgrove.graph_evidence FOR INSERT WITH CHECK ((clockgrove.runtime_can_access(tenant_id, access_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND (EXISTS ( SELECT 1
   FROM clockgrove.graph_edges edge
  WHERE ((edge.edge_type NOT IN ('asserted','contradicts') AND edge.tenant_id = graph_evidence.tenant_id) AND (edge.edge_id = graph_evidence.edge_id) AND (edge.world_id = graph_evidence.world_id) AND (edge.timeline_id = graph_evidence.timeline_id) AND (edge.access_class = graph_evidence.access_class) AND
        CASE graph_evidence.role
            WHEN 'source'::text THEN (edge.source_event_id = graph_evidence.event_id)
            ELSE (edge.ended_by_event_id = graph_evidence.event_id)
        END)))));

CREATE POLICY graph_node_reader ON clockgrove.graph_nodes FOR SELECT USING (clockgrove.runtime_can_access(tenant_id, access_class));

CREATE POLICY graph_node_reviser ON clockgrove.graph_nodes FOR UPDATE USING ((node_kind NOT IN ('claim','source','evidence') AND clockgrove.runtime_can_access(tenant_id, access_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)))) WITH CHECK ((clockgrove.runtime_can_access(tenant_id, access_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND (EXISTS ( SELECT 1
   FROM clockgrove.journal_events source
  WHERE ((source.tenant_id = graph_nodes.tenant_id) AND (source.event_id = graph_nodes.first_event_id) AND (source.world_id = graph_nodes.world_id) AND (source.timeline_id = graph_nodes.timeline_id) AND (source.privacy_class = graph_nodes.access_class))))));

CREATE POLICY graph_node_writer ON clockgrove.graph_nodes FOR INSERT WITH CHECK ((node_kind NOT IN ('claim','source','evidence') AND clockgrove.runtime_can_access(tenant_id, access_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND (EXISTS ( SELECT 1
   FROM clockgrove.journal_events source
  WHERE ((source.tenant_id = graph_nodes.tenant_id) AND (source.event_id = graph_nodes.first_event_id) AND (source.world_id = graph_nodes.world_id) AND (source.timeline_id = graph_nodes.timeline_id) AND (source.privacy_class = graph_nodes.access_class))))));

ALTER TABLE clockgrove.graph_nodes ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON FUNCTION clockgrove.graph_open_edge(p_tenant_id text, p_world_id text, p_timeline_id text, p_from text, p_type text, p_before bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.graph_open_edge(p_tenant_id text, p_world_id text, p_timeline_id text, p_from text, p_type text, p_before bigint) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.guard_graph_edge() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_graph_node() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.write_world_graph(p_tenant_id text, p_world_id text, p_timeline_id text, p_batch jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.write_world_graph(p_tenant_id text, p_world_id text, p_timeline_id text, p_batch jsonb) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.project_world_graph(p_tenant_id text, p_world_id text, p_timeline_id text, p_batch jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.project_world_graph(p_tenant_id text, p_world_id text, p_timeline_id text, p_batch jsonb) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.traverse_world_graph(p_tenant_id text, p_world_id text, p_timeline_id text, p_start text, p_edge_types text[], p_direction text, p_max_depth integer, p_max_nodes integer, p_as_of bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.traverse_world_graph(p_tenant_id text, p_world_id text, p_timeline_id text, p_start text, p_edge_types text[], p_direction text, p_max_depth integer, p_max_nodes integer, p_as_of bigint) TO clockgrove_runtime;

GRANT SELECT,INSERT,UPDATE ON TABLE clockgrove.graph_edges TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.graph_evidence TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.graph_nodes TO clockgrove_runtime;

GRANT UPDATE(first_event_id) ON TABLE clockgrove.graph_nodes TO clockgrove_runtime;

-- Source assertions are proposals, never replacements for physical facts (#559).
CREATE TABLE clockgrove.graph_proposals (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  space_id text NOT NULL,
  source_id text NOT NULL,
  proposal_id text NOT NULL CHECK (proposal_id ~ '^[0-9a-f]{64}$'),
  source_hash text NOT NULL CHECK (source_hash ~ '^[0-9a-f]{64}$'),
  extractor text NOT NULL CHECK (length(extractor) > 0),
  extractor_version text NOT NULL CHECK (length(extractor_version) > 0),
  page integer CHECK (page > 0),
  byte_start integer NOT NULL CHECK (byte_start >= 0),
  byte_end integer NOT NULL CHECK (byte_end > byte_start),
  confidence integer NOT NULL CHECK (confidence BETWEEN 0 AND 10000),
  content jsonb NOT NULL CHECK (coalesce(content->>'kind' IN ('claim', 'identity-link'), false)),
  access_class text NOT NULL,
  principal_id text NOT NULL,
  PRIMARY KEY (tenant_id, world_id, timeline_id, source_id, proposal_id),
  FOREIGN KEY (tenant_id, world_id, timeline_id)
    REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id)
);

CREATE TABLE clockgrove.graph_claims (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  source_id text NOT NULL,
  proposal_id text NOT NULL,
  claim_id text NOT NULL,
  statement text NOT NULL CHECK (length(statement) > 0),
  source_event_id text NOT NULL,
  contradicted_event_id text,
  access_class text NOT NULL,
  principal_id text NOT NULL,
  PRIMARY KEY (tenant_id, world_id, timeline_id, claim_id),
  UNIQUE (tenant_id, world_id, timeline_id, source_id, proposal_id),
  FOREIGN KEY (tenant_id, source_event_id) REFERENCES clockgrove.journal_events(tenant_id, event_id),
  FOREIGN KEY (tenant_id, contradicted_event_id) REFERENCES clockgrove.journal_events(tenant_id, event_id),
  FOREIGN KEY (tenant_id, world_id, timeline_id, source_id, proposal_id)
    REFERENCES clockgrove.graph_proposals(tenant_id, world_id, timeline_id, source_id, proposal_id)
);

CREATE TABLE clockgrove.graph_proposal_decisions (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  source_id text NOT NULL,
  proposal_id text NOT NULL,
  decision text NOT NULL CHECK (decision IN ('accept', 'reject')),
  principal_id text NOT NULL,
  decided_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (tenant_id, world_id, timeline_id, source_id, proposal_id),
  FOREIGN KEY (tenant_id, world_id, timeline_id, source_id, proposal_id)
    REFERENCES clockgrove.graph_proposals(tenant_id, world_id, timeline_id, source_id, proposal_id)
);

CREATE FUNCTION clockgrove.guard_graph_proposal() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog', 'clockgrove' AS $$
BEGIN
  -- Serializes both bound enforcement and replay for a source.
  PERFORM pg_advisory_xact_lock(hashtextextended(
    jsonb_build_array(NEW.tenant_id, NEW.world_id, NEW.timeline_id, NEW.source_id)::text, 0));
  IF NOT EXISTS (SELECT 1 FROM clockgrove.graph_proposals p
     WHERE p.tenant_id = NEW.tenant_id AND p.world_id = NEW.world_id
       AND p.timeline_id = NEW.timeline_id AND p.source_id = NEW.source_id
       AND p.proposal_id = NEW.proposal_id)
     AND (SELECT count(*) FROM clockgrove.graph_proposals p
       WHERE p.tenant_id = NEW.tenant_id AND p.world_id = NEW.world_id
         AND p.timeline_id = NEW.timeline_id AND p.source_id = NEW.source_id) >= 512 THEN
    RAISE EXCEPTION 'source proposal limit exceeded' USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER graph_proposal_bound BEFORE INSERT ON clockgrove.graph_proposals
FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.guard_graph_proposal();

CREATE FUNCTION clockgrove.decide_graph_proposal(t text, w text, tl text, src text, p text, outcome text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'clockgrove' AS $$
DECLARE
  proposal clockgrove.graph_proposals%ROWTYPE;
  previous clockgrove.graph_proposal_decisions%ROWTYPE;
BEGIN
  SELECT * INTO proposal FROM clockgrove.graph_proposals
   WHERE tenant_id = t AND world_id = w AND timeline_id = tl AND source_id = src AND proposal_id = p
   FOR UPDATE;
  IF NOT FOUND OR NOT clockgrove.runtime_can_access(t, proposal.access_class)
    OR NOT EXISTS (SELECT 1 FROM clockgrove.world_memberships m
       WHERE m.tenant_id = t AND m.world_id = w AND m.timeline_id = tl
         AND m.space_id = proposal.space_id AND m.principal_id = clockgrove.runtime_principal_id()
         AND clockgrove.membership_in_force(m)
         AND NOT ('actor' = ANY(m.roles)) AND 'runtime:world-operate' = ANY(m.grants)
         AND jsonb_typeof(m.privacy_ceiling->'allowedCategories') = 'array'
         AND m.privacy_ceiling->'allowedCategories' ? proposal.access_class) THEN
    RAISE EXCEPTION 'proposal decision refused' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO previous FROM clockgrove.graph_proposal_decisions
   WHERE tenant_id = t AND world_id = w AND timeline_id = tl AND source_id = src AND proposal_id = p;
  IF FOUND THEN
    IF previous.decision IS DISTINCT FROM outcome
       OR previous.principal_id IS DISTINCT FROM clockgrove.runtime_principal_id() THEN
      RAISE EXCEPTION 'proposal already decided' USING ERRCODE = '22023';
    END IF;
    RETURN previous.decision;
  END IF;
  IF outcome = 'reject' AND EXISTS (
    SELECT 1 FROM clockgrove.graph_claims c
     WHERE (c.tenant_id,c.world_id,c.timeline_id,c.source_id,c.proposal_id)=(t,w,tl,src,p)
  ) THEN
    RAISE EXCEPTION 'accepted claim cannot be rejected' USING ERRCODE='22023';
  END IF;
  INSERT INTO clockgrove.graph_proposal_decisions
    (tenant_id, world_id, timeline_id, source_id, proposal_id, decision, principal_id)
  VALUES (t, w, tl, src, p, outcome, clockgrove.runtime_principal_id());
  RETURN outcome;
END $$;

ALTER TABLE clockgrove.graph_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.graph_proposals FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.graph_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.graph_claims FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.graph_proposal_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.graph_proposal_decisions FORCE ROW LEVEL SECURITY;
-- Private source text is observable only under the active membership for its source space.
CREATE FUNCTION clockgrove.graph_source_readable(t text,w text,tl text,s text,c text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
  SELECT clockgrove.runtime_can_access(t,c) AND (
    c='public_scene' OR clockgrove.runtime_principal_id()='system:world:' || w
    OR EXISTS (SELECT 1 FROM clockgrove.world_memberships m
      WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id)=(t,w,tl,s)
        AND m.principal_id=clockgrove.runtime_principal_id()
        AND clockgrove.membership_in_force(m)
        AND jsonb_typeof(m.privacy_ceiling->'allowedCategories')='array'
        AND m.privacy_ceiling->'allowedCategories' ? c))
$$;
REVOKE ALL ON FUNCTION clockgrove.graph_source_readable(text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.graph_source_readable(text,text,text,text,text) TO clockgrove_runtime;

CREATE POLICY graph_proposal_reader ON clockgrove.graph_proposals FOR SELECT
USING (clockgrove.graph_source_readable(tenant_id,world_id,timeline_id,space_id,access_class));
CREATE POLICY graph_proposal_writer ON clockgrove.graph_proposals FOR INSERT
WITH CHECK (clockgrove.runtime_can_access(tenant_id, access_class)
  AND principal_id = clockgrove.runtime_principal_id() AND principal_id = 'system:world:' || world_id);
CREATE POLICY graph_claim_reader ON clockgrove.graph_claims FOR SELECT
USING (EXISTS (SELECT 1 FROM clockgrove.graph_proposals p
  WHERE (p.tenant_id,p.world_id,p.timeline_id,p.source_id,p.proposal_id,p.access_class) =
        (graph_claims.tenant_id,graph_claims.world_id,graph_claims.timeline_id,
         graph_claims.source_id,graph_claims.proposal_id,graph_claims.access_class)));
CREATE POLICY graph_proposal_decision_reader ON clockgrove.graph_proposal_decisions FOR SELECT
USING (EXISTS (SELECT 1 FROM clockgrove.graph_proposals p
  WHERE p.tenant_id = graph_proposal_decisions.tenant_id
    AND p.world_id = graph_proposal_decisions.world_id
    AND p.timeline_id = graph_proposal_decisions.timeline_id
    AND p.source_id = graph_proposal_decisions.source_id
    AND p.proposal_id = graph_proposal_decisions.proposal_id));
GRANT SELECT, INSERT ON clockgrove.graph_proposals TO clockgrove_runtime;
GRANT SELECT ON clockgrove.graph_claims TO clockgrove_runtime;
GRANT SELECT ON clockgrove.graph_proposal_decisions TO clockgrove_runtime;
REVOKE ALL ON FUNCTION clockgrove.decide_graph_proposal(text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.decide_graph_proposal(text,text,text,text,text,text) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.accept_graph_claim(t text, w text, tl text, src text, p text, ev text, contradicted text DEFAULT NULL)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'clockgrove' AS $$
DECLARE
  proposal clockgrove.graph_proposals%ROWTYPE;
  saved clockgrove.graph_claims%ROWTYPE;
  event clockgrove.events%ROWTYPE;
  -- A proposal hash travels with the extracted content; graph edges have tenant-wide keys.
  occurrence text := encode(sha256(convert_to(jsonb_build_array(t,w,tl,src,p)::text, 'UTF8')), 'hex');
  claim text := 'claim:' || occurrence;
  source_node text := 'source:' || src;
  evidence_node text;
  nodes jsonb;
  ops jsonb;
BEGIN
  SELECT * INTO proposal FROM clockgrove.graph_proposals
    WHERE tenant_id=t AND world_id=w AND timeline_id=tl AND source_id=src AND proposal_id=p
    FOR UPDATE;
  IF NOT FOUND OR NOT clockgrove.runtime_can_access(t, proposal.access_class) OR proposal.content->>'kind' <> 'claim'
    OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w THEN
    RAISE EXCEPTION 'claim acceptance refused' USING ERRCODE='42501';
  END IF;
  PERFORM clockgrove.ensure_world_graph(t, w);
  IF EXISTS (SELECT 1 FROM clockgrove.graph_proposal_decisions d
     WHERE d.tenant_id=t AND d.world_id=w AND d.timeline_id=tl AND d.source_id=src
       AND d.proposal_id=p AND d.decision='reject') THEN
    RAISE EXCEPTION 'claim rejected' USING ERRCODE='22023';
  END IF;
  SELECT * INTO event FROM clockgrove.events
    WHERE tenant_id=t AND world_id=w AND timeline_id=tl AND event_id=ev
      AND space_id=proposal.space_id AND privacy_class=proposal.access_class;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'claim event absent or wrong class' USING ERRCODE='22023';
  END IF;
  SELECT * INTO saved FROM clockgrove.graph_claims c
   WHERE (c.tenant_id,c.world_id,c.timeline_id,c.source_id,c.proposal_id)=(t,w,tl,src,p);
  IF FOUND AND (saved.claim_id,saved.statement,saved.source_event_id,saved.contradicted_event_id,
                saved.access_class,saved.principal_id)
      IS DISTINCT FROM (claim,proposal.content->>'statement',ev,contradicted,
                        proposal.access_class,clockgrove.runtime_principal_id()) THEN
    RAISE EXCEPTION 'conflicting claim replay' USING ERRCODE='22023';
  END IF;
  nodes := jsonb_build_array(jsonb_build_object('nodeId',source_node,'kind','source','eventId',ev),
    jsonb_build_object('nodeId',claim,'kind','claim','eventId',ev));
  ops := jsonb_build_array(jsonb_build_object('op','open','edgeId','asserted:' || occurrence,
    'type','asserted','from',source_node,'to',claim,'eventId',ev,'validFrom',event.simulation_time));
  IF contradicted IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM clockgrove.graph_evidence v
       JOIN clockgrove.graph_edges e USING (tenant_id,world_id,timeline_id,edge_id)
       JOIN clockgrove.events fact USING (tenant_id,world_id,timeline_id,event_id)
       WHERE v.tenant_id=t AND v.world_id=w AND v.timeline_id=tl AND v.event_id=contradicted
         AND clockgrove.runtime_can_access(t,fact.privacy_class)
         AND (fact.privacy_class='public_scene'
              OR (fact.space_id=proposal.space_id AND fact.privacy_class=proposal.access_class))
         AND v.access_class=fact.privacy_class AND e.access_class=fact.privacy_class
         AND e.edge_type IN ('located-in','parent-of','member-of')) THEN
      RAISE EXCEPTION 'contradiction cites no world fact evidence' USING ERRCODE='22023';
    END IF;
    evidence_node := 'evidence:' || contradicted;
    nodes := nodes || jsonb_build_array(jsonb_build_object(
      'nodeId',evidence_node,'kind','evidence','eventId',contradicted));
    ops := ops || jsonb_build_array(jsonb_build_object('op','open','edgeId','contradicts:' || occurrence,
      'type','contradicts','from',claim,'to',evidence_node,'eventId',ev,'validFrom',event.simulation_time));
  END IF;
  IF saved.claim_id IS NULL THEN
    INSERT INTO clockgrove.graph_claims
      (tenant_id,world_id,timeline_id,source_id,proposal_id,claim_id,statement,
       source_event_id,contradicted_event_id,access_class,principal_id)
    VALUES (t,w,tl,src,p,claim,proposal.content->>'statement',
            ev,contradicted,proposal.access_class,clockgrove.runtime_principal_id());
    PERFORM clockgrove.project_world_graph(t,w,tl,jsonb_build_object('nodes',nodes,'ops',ops));
  END IF;

  -- The graph projector can encounter a retained ID. A receipt requires the actual open edge,
  -- its source evidence, and endpoints classified by their own immutable journal events.
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(ops) op
     WHERE NOT EXISTS (
       SELECT 1 FROM clockgrove.graph_edges e
        JOIN clockgrove.graph_evidence v USING (tenant_id,world_id,timeline_id,edge_id)
        WHERE (e.tenant_id,e.world_id,e.timeline_id,e.edge_id)=(t,w,tl,op->>'edgeId')
          AND (e.edge_type,e.from_node,e.to_node)=(op->>'type',op->>'from',op->>'to')
          AND e.source_event_id=ev AND e.valid_from=event.simulation_time AND e.valid_to IS NULL
          AND v.role='source' AND v.event_id=ev AND e.access_class=proposal.access_class
          AND v.access_class=e.access_class AND v.principal_id=e.principal_id
          AND e.principal_id=clockgrove.runtime_principal_id()
     )
  ) OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(nodes) n WHERE NOT EXISTS (
      SELECT 1 FROM clockgrove.graph_nodes actual
       JOIN clockgrove.events origin ON
         (origin.tenant_id,origin.world_id,origin.timeline_id,origin.event_id)=(t,w,tl,n->>'eventId')
       WHERE (actual.tenant_id,actual.world_id,actual.timeline_id,actual.node_id)=(t,w,tl,n->>'nodeId')
         AND actual.node_kind=n->>'kind' AND actual.access_class=origin.privacy_class
         AND (actual.node_kind='source' OR actual.first_event_id=origin.event_id)
         AND actual.principal_id=clockgrove.runtime_principal_id()
    )
  ) THEN RAISE EXCEPTION 'claim projection conflicts with retained evidence' USING ERRCODE='22023';
  END IF;
  RETURN claim;
END $$;
REVOKE ALL ON FUNCTION clockgrove.accept_graph_claim(text,text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.accept_graph_claim(text,text,text,text,text,text,text) TO clockgrove_runtime;
CREATE TRIGGER graph_proposals_no_update BEFORE UPDATE OR DELETE ON clockgrove.graph_proposals
FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER graph_proposals_no_truncate BEFORE TRUNCATE ON clockgrove.graph_proposals
FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER graph_claims_no_update BEFORE UPDATE OR DELETE ON clockgrove.graph_claims
FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER graph_claims_no_truncate BEFORE TRUNCATE ON clockgrove.graph_claims
FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER graph_proposal_decisions_no_update BEFORE UPDATE OR DELETE ON clockgrove.graph_proposal_decisions
FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER graph_proposal_decisions_no_truncate BEFORE TRUNCATE ON clockgrove.graph_proposal_decisions
FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

-- In the generic graph, projected source artifacts inherit visibility from their source claim.
-- An evidence node can be cited by several claims. Only an admitted citation makes it visible.
CREATE INDEX graph_claims_contradiction_lookup ON clockgrove.graph_claims
  (tenant_id,world_id,timeline_id,contradicted_event_id) WHERE contradicted_event_id IS NOT NULL;
CREATE POLICY graph_assertion_node_visibility ON clockgrove.graph_nodes AS RESTRICTIVE FOR SELECT
USING (CASE node_kind
  WHEN 'claim' THEN EXISTS (SELECT 1 FROM clockgrove.graph_claims c
    WHERE (c.tenant_id,c.world_id,c.timeline_id,c.claim_id)=
          (graph_nodes.tenant_id,graph_nodes.world_id,graph_nodes.timeline_id,graph_nodes.node_id))
  WHEN 'source' THEN EXISTS (SELECT 1 FROM clockgrove.graph_claims c
    WHERE (c.tenant_id,c.world_id,c.timeline_id,c.source_id)=
          (graph_nodes.tenant_id,graph_nodes.world_id,graph_nodes.timeline_id,substr(graph_nodes.node_id,8)))
  WHEN 'evidence' THEN EXISTS (SELECT 1 FROM clockgrove.graph_claims c
    WHERE (c.tenant_id,c.world_id,c.timeline_id,c.contradicted_event_id)=
          (graph_nodes.tenant_id,graph_nodes.world_id,graph_nodes.timeline_id,substr(graph_nodes.node_id,10)))
  ELSE true END);
CREATE POLICY graph_assertion_edge_visibility ON clockgrove.graph_edges AS RESTRICTIVE FOR SELECT
USING (edge_type NOT IN ('asserted','contradicts') OR EXISTS (
  SELECT 1 FROM clockgrove.graph_claims c
  WHERE (c.tenant_id,c.world_id,c.timeline_id)=(graph_edges.tenant_id,graph_edges.world_id,graph_edges.timeline_id)
    AND c.claim_id = CASE graph_edges.edge_type WHEN 'asserted' THEN graph_edges.to_node ELSE graph_edges.from_node END));
CREATE POLICY graph_evidence_edge_visibility ON clockgrove.graph_evidence AS RESTRICTIVE FOR SELECT
USING (EXISTS (SELECT 1 FROM clockgrove.graph_edges e
  WHERE (e.tenant_id,e.edge_id)=(graph_evidence.tenant_id,graph_evidence.edge_id)));
-- This is the only runtime capability which deletes immutable physical preview history. Raw DELETE
-- on journal tables remains unavailable to the runtime role. Durable inbound references retain the scope.
CREATE FUNCTION clockgrove.retire_physical_branch(p_tenant text,p_world text,p_branch text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  child_schema text;
  child_table text;
  fk text;
  physical regclass[] := ARRAY[
    'clockgrove.event_dispatches','clockgrove.runtime_operator_actions',
    'clockgrove.rule_firings','clockgrove.rule_pass_cursors','clockgrove.graph_evidence','clockgrove.graph_edges',
    'clockgrove.graph_nodes','clockgrove.journal_events','clockgrove.fork_manifests','clockgrove.authority_decisions',
    'clockgrove.command_receipts','clockgrove.clock_admissions','clockgrove.partition_schedules','clockgrove.snapshots',
    'clockgrove.artifact_references','clockgrove.partition_state_rows','clockgrove.partition_states','clockgrove.streams',
    'clockgrove.timeline_partitions','clockgrove.world_modes','clockgrove.world_memberships','clockgrove.timelines'
  ]::regclass[];
BEGIN
  IF p_tenant IS DISTINCT FROM clockgrove.runtime_tenant_id() OR NOT EXISTS (
    SELECT 1 FROM clockgrove.tenant_principals p WHERE p.tenant_id=p_tenant AND p.system_world_id=p_world
      AND p.principal_id=clockgrove.runtime_principal_id()) THEN
    RAISE EXCEPTION 'branch retirement requires the registered world system principal' USING ERRCODE='42501';
  END IF;
  PERFORM 1 FROM clockgrove.timelines b WHERE b.tenant_id=p_tenant AND b.world_id=p_world AND b.timeline_id=p_branch
    AND b.kind='branch' AND b.state='archived' AND b.retired_at IS NULL AND b.archived_at <= statement_timestamp()-interval '7 days'
    FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN false; END IF;
  -- The usual protected roots are known before any physical cleanup. Other features can
  -- retain a physical record through a foreign key without registering a second ownership list.
  IF NOT EXISTS (SELECT 1 FROM clockgrove.conversation_sessions WHERE (tenant_id,world_id,timeline_id)=(p_tenant,p_world,p_branch))
     AND NOT EXISTS (SELECT 1 FROM clockgrove.delivery_consent WHERE (tenant_id,world_id,timeline_id)=(p_tenant,p_world,p_branch))
     AND NOT EXISTS (SELECT 1 FROM clockgrove.usage_events WHERE (tenant_id,world_id,timeline_id)=(p_tenant,p_world,p_branch)) THEN
    BEGIN
      DELETE FROM clockgrove.event_dispatches WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      UPDATE clockgrove.inspector_accesses SET space_id='[redacted]'
        WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch AND expires_at IS NULL;
      DELETE FROM clockgrove.runtime_operator_actions WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      DELETE FROM clockgrove.rule_firings WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      DELETE FROM clockgrove.rule_pass_cursors WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      -- The journal commits its public world graph in the same transaction. Retire its citations first.
      DELETE FROM clockgrove.graph_evidence WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      DELETE FROM clockgrove.graph_edges WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      DELETE FROM clockgrove.graph_nodes WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      DELETE FROM clockgrove.journal_events WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      -- The originating fork receipt and decision are live; only its branch-owned manifest is retired.
      DELETE FROM clockgrove.fork_manifests WHERE tenant_id=p_tenant AND world_id=p_world AND branch_timeline_id=p_branch;
      WITH decisions AS (
        DELETE FROM clockgrove.authority_decisions WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch
      ) DELETE FROM clockgrove.command_receipts WHERE tenant_id=p_tenant
          AND target_address->>'worldId'=p_world AND target_address->>'timelineId'=p_branch;
      DELETE FROM clockgrove.clock_admissions WHERE tenant_id=p_tenant AND timeline_id=p_branch;
      DELETE FROM clockgrove.partition_schedules WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      DELETE FROM clockgrove.snapshots WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      DELETE FROM clockgrove.artifact_references WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      DELETE FROM clockgrove.partition_state_rows WHERE tenant_id=p_tenant AND timeline_id=p_branch;
      DELETE FROM clockgrove.partition_states WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      DELETE FROM clockgrove.streams WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      DELETE FROM clockgrove.timeline_partitions WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      DELETE FROM clockgrove.world_modes WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      DELETE FROM clockgrove.world_memberships WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      DELETE FROM clockgrove.timelines WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      RETURN true;
    EXCEPTION WHEN foreign_key_violation THEN
      -- PostgreSQL has already rolled the whole physical sweep back to this savepoint.
      -- Only an actual incoming FK from a separately owned table completes retained retirement.
      GET STACKED DIAGNOSTICS child_schema=SCHEMA_NAME, child_table=TABLE_NAME, fk=CONSTRAINT_NAME;
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint c JOIN pg_class child ON child.oid=c.conrelid
          JOIN pg_namespace n ON n.oid=child.relnamespace
         WHERE c.contype='f' AND c.conname=fk AND n.nspname=child_schema AND child.relname=child_table
           AND c.confrelid=ANY(physical) AND NOT (c.conrelid=ANY(physical))
      ) THEN RAISE; END IF;
    END;
  END IF;
  UPDATE clockgrove.timelines SET retired_at=statement_timestamp()
    WHERE (tenant_id,world_id,timeline_id)=(p_tenant,p_world,p_branch);
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.retire_physical_branch(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.retire_physical_branch(text,text,text) TO clockgrove_runtime;

-- Household public projections need the physical cut, never the private cognition heads.
CREATE FUNCTION clockgrove.public_graph_fork_cut(t text,w text,tl text)
RETURNS TABLE(parent_timeline_id text, partition_id text, head_sequence bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog,clockgrove AS $$
  SELECT cut.parent_timeline_id, head->>'partitionId', (head->>'headSequence')::bigint
  FROM clockgrove.fork_manifests cut
  CROSS JOIN LATERAL jsonb_array_elements(cut.manifest->'partitionHeads') head
  WHERE cut.tenant_id=t AND cut.world_id=w AND cut.branch_timeline_id=tl
    AND clockgrove.runtime_can_access(t,'public_scene')
$$;
REVOKE ALL ON FUNCTION clockgrove.public_graph_fork_cut(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.public_graph_fork_cut(text,text,text) TO clockgrove_runtime;
