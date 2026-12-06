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

CREATE FUNCTION clockgrove.project_world_graph(p_tenant_id text, p_world_id text, p_timeline_id text, p_batch jsonb) RETURNS integer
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
    CONSTRAINT graph_nodes_node_kind_check CHECK ((node_kind = ANY (ARRAY['actor'::text, 'object'::text, 'space'::text, 'household'::text]))),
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

CREATE TRIGGER graph_edges_guard BEFORE UPDATE ON clockgrove.graph_edges FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_graph_edge();

CREATE TRIGGER graph_edges_no_delete BEFORE DELETE ON clockgrove.graph_edges FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER graph_edges_no_truncate BEFORE TRUNCATE ON clockgrove.graph_edges FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER graph_evidence_no_delete BEFORE DELETE ON clockgrove.graph_evidence FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER graph_evidence_no_truncate BEFORE TRUNCATE ON clockgrove.graph_evidence FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER graph_evidence_no_update BEFORE UPDATE ON clockgrove.graph_evidence FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER graph_nodes_guard BEFORE UPDATE ON clockgrove.graph_nodes FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_graph_node();

CREATE TRIGGER graph_nodes_no_delete BEFORE DELETE ON clockgrove.graph_nodes FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER graph_nodes_no_truncate BEFORE TRUNCATE ON clockgrove.graph_nodes FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

ALTER TABLE ONLY clockgrove.graph_edges
    ADD CONSTRAINT graph_edges_tenant_id_ended_by_event_id_fkey FOREIGN KEY (tenant_id, ended_by_event_id) REFERENCES clockgrove.events(tenant_id, event_id);

ALTER TABLE ONLY clockgrove.graph_edges
    ADD CONSTRAINT graph_edges_tenant_id_source_event_id_fkey FOREIGN KEY (tenant_id, source_event_id) REFERENCES clockgrove.events(tenant_id, event_id);

ALTER TABLE ONLY clockgrove.graph_edges
    ADD CONSTRAINT graph_edges_tenant_id_superseded_by_fkey FOREIGN KEY (tenant_id, superseded_by) REFERENCES clockgrove.graph_edges(tenant_id, edge_id);

ALTER TABLE ONLY clockgrove.graph_edges
    ADD CONSTRAINT graph_edges_tenant_id_world_id_timeline_id_from_node_fkey FOREIGN KEY (tenant_id, world_id, timeline_id, from_node) REFERENCES clockgrove.graph_nodes(tenant_id, world_id, timeline_id, node_id);

ALTER TABLE ONLY clockgrove.graph_edges
    ADD CONSTRAINT graph_edges_tenant_id_world_id_timeline_id_to_node_fkey FOREIGN KEY (tenant_id, world_id, timeline_id, to_node) REFERENCES clockgrove.graph_nodes(tenant_id, world_id, timeline_id, node_id);

ALTER TABLE ONLY clockgrove.graph_evidence
    ADD CONSTRAINT graph_evidence_tenant_id_edge_id_fkey FOREIGN KEY (tenant_id, edge_id) REFERENCES clockgrove.graph_edges(tenant_id, edge_id);

ALTER TABLE ONLY clockgrove.graph_evidence
    ADD CONSTRAINT graph_evidence_tenant_id_event_id_fkey FOREIGN KEY (tenant_id, event_id) REFERENCES clockgrove.events(tenant_id, event_id);

ALTER TABLE ONLY clockgrove.graph_nodes
    ADD CONSTRAINT graph_nodes_tenant_id_first_event_id_fkey FOREIGN KEY (tenant_id, first_event_id) REFERENCES clockgrove.events(tenant_id, event_id);

ALTER TABLE ONLY clockgrove.graph_nodes
    ADD CONSTRAINT graph_nodes_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

CREATE POLICY graph_edge_closer ON clockgrove.graph_edges FOR UPDATE USING ((clockgrove.runtime_can_access(tenant_id, access_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)))) WITH CHECK ((clockgrove.runtime_can_access(tenant_id, access_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND (EXISTS ( SELECT 1
   FROM clockgrove.events ending
  WHERE ((ending.tenant_id = graph_edges.tenant_id) AND (ending.event_id = graph_edges.ended_by_event_id) AND (ending.world_id = graph_edges.world_id) AND (ending.timeline_id = graph_edges.timeline_id) AND (ending.privacy_class = graph_edges.access_class) AND (ending.recorded_at = graph_edges.recorded_to))))));

CREATE POLICY graph_edge_reader ON clockgrove.graph_edges FOR SELECT USING (clockgrove.runtime_can_access(tenant_id, access_class));

CREATE POLICY graph_edge_writer ON clockgrove.graph_edges FOR INSERT WITH CHECK ((clockgrove.runtime_can_access(tenant_id, access_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND (valid_to IS NULL) AND (EXISTS ( SELECT 1
   FROM clockgrove.events source
  WHERE ((source.tenant_id = graph_edges.tenant_id) AND (source.event_id = graph_edges.source_event_id) AND (source.world_id = graph_edges.world_id) AND (source.timeline_id = graph_edges.timeline_id) AND (source.privacy_class = graph_edges.access_class) AND (source.recorded_at = graph_edges.recorded_from))))));

ALTER TABLE clockgrove.graph_edges ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.graph_evidence ENABLE ROW LEVEL SECURITY;

CREATE POLICY graph_evidence_reader ON clockgrove.graph_evidence FOR SELECT USING (clockgrove.runtime_can_access(tenant_id, access_class));

CREATE POLICY graph_evidence_writer ON clockgrove.graph_evidence FOR INSERT WITH CHECK ((clockgrove.runtime_can_access(tenant_id, access_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND (EXISTS ( SELECT 1
   FROM clockgrove.graph_edges edge
  WHERE ((edge.tenant_id = graph_evidence.tenant_id) AND (edge.edge_id = graph_evidence.edge_id) AND (edge.world_id = graph_evidence.world_id) AND (edge.timeline_id = graph_evidence.timeline_id) AND (edge.access_class = graph_evidence.access_class) AND
        CASE graph_evidence.role
            WHEN 'source'::text THEN (edge.source_event_id = graph_evidence.event_id)
            ELSE (edge.ended_by_event_id = graph_evidence.event_id)
        END)))));

CREATE POLICY graph_node_reader ON clockgrove.graph_nodes FOR SELECT USING (clockgrove.runtime_can_access(tenant_id, access_class));

CREATE POLICY graph_node_reviser ON clockgrove.graph_nodes FOR UPDATE USING ((clockgrove.runtime_can_access(tenant_id, access_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)))) WITH CHECK ((clockgrove.runtime_can_access(tenant_id, access_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND (EXISTS ( SELECT 1
   FROM clockgrove.events source
  WHERE ((source.tenant_id = graph_nodes.tenant_id) AND (source.event_id = graph_nodes.first_event_id) AND (source.world_id = graph_nodes.world_id) AND (source.timeline_id = graph_nodes.timeline_id) AND (source.privacy_class = graph_nodes.access_class))))));

CREATE POLICY graph_node_writer ON clockgrove.graph_nodes FOR INSERT WITH CHECK ((clockgrove.runtime_can_access(tenant_id, access_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND (EXISTS ( SELECT 1
   FROM clockgrove.events source
  WHERE ((source.tenant_id = graph_nodes.tenant_id) AND (source.event_id = graph_nodes.first_event_id) AND (source.world_id = graph_nodes.world_id) AND (source.timeline_id = graph_nodes.timeline_id) AND (source.privacy_class = graph_nodes.access_class))))));

ALTER TABLE clockgrove.graph_nodes ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON FUNCTION clockgrove.graph_open_edge(p_tenant_id text, p_world_id text, p_timeline_id text, p_from text, p_type text, p_before bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.graph_open_edge(p_tenant_id text, p_world_id text, p_timeline_id text, p_from text, p_type text, p_before bigint) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.guard_graph_edge() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_graph_node() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.project_world_graph(p_tenant_id text, p_world_id text, p_timeline_id text, p_batch jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.project_world_graph(p_tenant_id text, p_world_id text, p_timeline_id text, p_batch jsonb) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.traverse_world_graph(p_tenant_id text, p_world_id text, p_timeline_id text, p_start text, p_edge_types text[], p_direction text, p_max_depth integer, p_max_nodes integer, p_as_of bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.traverse_world_graph(p_tenant_id text, p_world_id text, p_timeline_id text, p_start text, p_edge_types text[], p_direction text, p_max_depth integer, p_max_nodes integer, p_as_of bigint) TO clockgrove_runtime;

GRANT SELECT,INSERT,UPDATE ON TABLE clockgrove.graph_edges TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.graph_evidence TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.graph_nodes TO clockgrove_runtime;

GRANT UPDATE(first_event_id) ON TABLE clockgrove.graph_nodes TO clockgrove_runtime;
