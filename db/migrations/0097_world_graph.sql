-- Issue 543: public world events project into a graph of nodes, typed time-bounded edges and the
-- evidence that put each edge there. The projection table is closed and lives in
-- packages/contracts/src/graph/. Every row is written only by the world's own system principal
-- (`system:world:<world>`, 0017), in the transaction that commits the causing event or by the rebuild
-- from the journal, and cites a stored event of its world and timeline whose privacy class is the
-- row's access class. Readers see a row only when their ceiling admits its access class. No row is
-- deleted; an edge changes only once, when a later event ends it, and a node only to name an event
-- the journal holds before the one it named (a rebuild reaching a world's history after the command
-- path projected its later events).

CREATE TABLE clockgrove.graph_nodes (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  node_id text NOT NULL CHECK (octet_length(node_id) BETWEEN 1 AND 1024),
  node_kind text NOT NULL CHECK (node_kind IN ('actor', 'object', 'space')),
  first_event_id text NOT NULL,
  access_class text NOT NULL CHECK (access_class IN (
    'public_scene', 'private_cognition', 'conversation', 'credential', 'operator_evidence'
  )),
  principal_id text NOT NULL CHECK (octet_length(principal_id) BETWEEN 1 AND 1024),
  PRIMARY KEY (tenant_id, world_id, timeline_id, node_id),
  FOREIGN KEY (tenant_id, world_id, timeline_id)
    REFERENCES clockgrove.timelines (tenant_id, world_id, timeline_id),
  FOREIGN KEY (tenant_id, first_event_id) REFERENCES clockgrove.events (tenant_id, event_id)
);

-- Times are simulation time (valid_from, valid_to) with the recorded time of the opening and ending
-- events beside them, copied from those events' rows so a rebuild writes the same bytes.
CREATE TABLE clockgrove.graph_edges (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  edge_id text NOT NULL CHECK (octet_length(edge_id) BETWEEN 1 AND 1100),
  edge_type text NOT NULL CHECK (edge_type IN (
    'parent-of', 'member-of', 'located-in', 'asserted', 'supports', 'contradicts', 'derived-from',
    'promised'
  )),
  from_node text NOT NULL,
  to_node text NOT NULL,
  source_event_id text NOT NULL,
  valid_from bigint NOT NULL,
  recorded_from timestamptz NOT NULL,
  valid_to bigint CHECK (valid_to >= valid_from),
  recorded_to timestamptz,
  ended_by_event_id text,
  superseded_by text,
  access_class text NOT NULL CHECK (access_class IN (
    'public_scene', 'private_cognition', 'conversation', 'credential', 'operator_evidence'
  )),
  principal_id text NOT NULL CHECK (octet_length(principal_id) BETWEEN 1 AND 1024),
  PRIMARY KEY (tenant_id, edge_id),
  CHECK ((valid_to IS NULL) = (recorded_to IS NULL) AND (valid_to IS NULL) = (ended_by_event_id IS NULL)),
  CHECK (superseded_by IS NULL OR valid_to IS NOT NULL),
  FOREIGN KEY (tenant_id, world_id, timeline_id, from_node)
    REFERENCES clockgrove.graph_nodes (tenant_id, world_id, timeline_id, node_id),
  FOREIGN KEY (tenant_id, world_id, timeline_id, to_node)
    REFERENCES clockgrove.graph_nodes (tenant_id, world_id, timeline_id, node_id),
  FOREIGN KEY (tenant_id, source_event_id) REFERENCES clockgrove.events (tenant_id, event_id),
  FOREIGN KEY (tenant_id, ended_by_event_id) REFERENCES clockgrove.events (tenant_id, event_id),
  FOREIGN KEY (tenant_id, superseded_by) REFERENCES clockgrove.graph_edges (tenant_id, edge_id)
);

-- A subject's open edge of a type, which a later event of a functional type closes.
CREATE INDEX graph_edges_open ON clockgrove.graph_edges
  (tenant_id, world_id, timeline_id, from_node, edge_type) WHERE valid_to IS NULL;
-- Traversal, both directions.
CREATE INDEX graph_edges_from ON clockgrove.graph_edges
  (tenant_id, world_id, timeline_id, from_node, edge_type, valid_from);
CREATE INDEX graph_edges_to ON clockgrove.graph_edges
  (tenant_id, world_id, timeline_id, to_node, edge_type, valid_from);

-- Why each edge exists: the event that opened it (`source`) and the one that ended it (`ended`).
CREATE TABLE clockgrove.graph_evidence (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  edge_id text NOT NULL,
  event_id text NOT NULL,
  role text NOT NULL CHECK (role IN ('source', 'ended')),
  access_class text NOT NULL CHECK (access_class IN (
    'public_scene', 'private_cognition', 'conversation', 'credential', 'operator_evidence'
  )),
  principal_id text NOT NULL CHECK (octet_length(principal_id) BETWEEN 1 AND 1024),
  PRIMARY KEY (tenant_id, edge_id, role),
  FOREIGN KEY (tenant_id, edge_id) REFERENCES clockgrove.graph_edges (tenant_id, edge_id),
  FOREIGN KEY (tenant_id, event_id) REFERENCES clockgrove.events (tenant_id, event_id)
);
CREATE INDEX graph_evidence_event ON clockgrove.graph_evidence (tenant_id, event_id);

-- An edge only closes: once, from open, and nothing else about it changes.
CREATE FUNCTION clockgrove.guard_graph_edge() RETURNS trigger
LANGUAGE plpgsql AS $$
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
REVOKE ALL ON FUNCTION clockgrove.guard_graph_edge() FROM PUBLIC;

-- A node changes only to name an earlier first event: one of its world and timeline that the
-- journal holds before the event it named. Its kind, access class and attribution never change.
CREATE FUNCTION clockgrove.guard_graph_node() RETURNS trigger
LANGUAGE plpgsql AS $$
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
REVOKE ALL ON FUNCTION clockgrove.guard_graph_node() FROM PUBLIC;

ALTER TABLE clockgrove.graph_nodes ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.graph_nodes FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.graph_edges ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.graph_edges FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.graph_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.graph_evidence FORCE ROW LEVEL SECURITY;

CREATE POLICY graph_node_reader ON clockgrove.graph_nodes FOR SELECT
  USING (clockgrove.runtime_can_access(tenant_id, access_class));
CREATE POLICY graph_node_writer ON clockgrove.graph_nodes FOR INSERT
  WITH CHECK (
    clockgrove.runtime_can_access(tenant_id, access_class)
    AND principal_id = clockgrove.runtime_principal_id()
    AND principal_id = 'system:world:' || world_id
    AND EXISTS (
      SELECT 1 FROM clockgrove.events AS source
       WHERE source.tenant_id = graph_nodes.tenant_id
         AND source.event_id = graph_nodes.first_event_id
         AND source.world_id = graph_nodes.world_id
         AND source.timeline_id = graph_nodes.timeline_id
         AND source.privacy_class = graph_nodes.access_class
    )
  );

CREATE POLICY graph_node_reviser ON clockgrove.graph_nodes FOR UPDATE
  USING (
    clockgrove.runtime_can_access(tenant_id, access_class)
    AND principal_id = clockgrove.runtime_principal_id()
    AND principal_id = 'system:world:' || world_id
  )
  WITH CHECK (
    clockgrove.runtime_can_access(tenant_id, access_class)
    AND principal_id = clockgrove.runtime_principal_id()
    AND principal_id = 'system:world:' || world_id
    AND EXISTS (
      SELECT 1 FROM clockgrove.events AS source
       WHERE source.tenant_id = graph_nodes.tenant_id
         AND source.event_id = graph_nodes.first_event_id
         AND source.world_id = graph_nodes.world_id
         AND source.timeline_id = graph_nodes.timeline_id
         AND source.privacy_class = graph_nodes.access_class
    )
  );

CREATE POLICY graph_edge_reader ON clockgrove.graph_edges FOR SELECT
  USING (clockgrove.runtime_can_access(tenant_id, access_class));
CREATE POLICY graph_edge_writer ON clockgrove.graph_edges FOR INSERT
  WITH CHECK (
    clockgrove.runtime_can_access(tenant_id, access_class)
    AND principal_id = clockgrove.runtime_principal_id()
    AND principal_id = 'system:world:' || world_id
    AND valid_to IS NULL
    AND EXISTS (
      SELECT 1 FROM clockgrove.events AS source
       WHERE source.tenant_id = graph_edges.tenant_id
         AND source.event_id = graph_edges.source_event_id
         AND source.world_id = graph_edges.world_id
         AND source.timeline_id = graph_edges.timeline_id
         AND source.privacy_class = graph_edges.access_class
         AND source.recorded_at = graph_edges.recorded_from
    )
  );
CREATE POLICY graph_edge_closer ON clockgrove.graph_edges FOR UPDATE
  USING (
    clockgrove.runtime_can_access(tenant_id, access_class)
    AND principal_id = clockgrove.runtime_principal_id()
    AND principal_id = 'system:world:' || world_id
  )
  WITH CHECK (
    clockgrove.runtime_can_access(tenant_id, access_class)
    AND principal_id = clockgrove.runtime_principal_id()
    AND principal_id = 'system:world:' || world_id
    AND EXISTS (
      SELECT 1 FROM clockgrove.events AS ending
       WHERE ending.tenant_id = graph_edges.tenant_id
         AND ending.event_id = graph_edges.ended_by_event_id
         AND ending.world_id = graph_edges.world_id
         AND ending.timeline_id = graph_edges.timeline_id
         AND ending.privacy_class = graph_edges.access_class
         AND ending.recorded_at = graph_edges.recorded_to
    )
  );

CREATE POLICY graph_evidence_reader ON clockgrove.graph_evidence FOR SELECT
  USING (clockgrove.runtime_can_access(tenant_id, access_class));
CREATE POLICY graph_evidence_writer ON clockgrove.graph_evidence FOR INSERT
  WITH CHECK (
    clockgrove.runtime_can_access(tenant_id, access_class)
    AND principal_id = clockgrove.runtime_principal_id()
    AND principal_id = 'system:world:' || world_id
    AND EXISTS (
      SELECT 1 FROM clockgrove.graph_edges AS edge
       WHERE edge.tenant_id = graph_evidence.tenant_id
         AND edge.edge_id = graph_evidence.edge_id
         AND edge.world_id = graph_evidence.world_id
         AND edge.timeline_id = graph_evidence.timeline_id
         AND edge.access_class = graph_evidence.access_class
         AND CASE graph_evidence.role
               WHEN 'source' THEN edge.source_event_id = graph_evidence.event_id
               ELSE edge.ended_by_event_id = graph_evidence.event_id
             END
    )
  );

REVOKE ALL ON clockgrove.graph_nodes, clockgrove.graph_edges, clockgrove.graph_evidence
  FROM PUBLIC, clockgrove_runtime;
GRANT SELECT, INSERT ON clockgrove.graph_nodes, clockgrove.graph_evidence TO clockgrove_runtime;
GRANT UPDATE (first_event_id) ON clockgrove.graph_nodes TO clockgrove_runtime;
GRANT SELECT, INSERT, UPDATE ON clockgrove.graph_edges TO clockgrove_runtime;

CREATE TRIGGER graph_edges_guard BEFORE UPDATE ON clockgrove.graph_edges
  FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_graph_edge();
CREATE TRIGGER graph_nodes_guard BEFORE UPDATE ON clockgrove.graph_nodes
  FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_graph_node();
CREATE TRIGGER graph_evidence_no_update BEFORE UPDATE ON clockgrove.graph_evidence
  FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER graph_nodes_no_delete BEFORE DELETE ON clockgrove.graph_nodes
  FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER graph_edges_no_delete BEFORE DELETE ON clockgrove.graph_edges
  FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER graph_evidence_no_delete BEFORE DELETE ON clockgrove.graph_evidence
  FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER graph_nodes_no_truncate BEFORE TRUNCATE ON clockgrove.graph_nodes
  FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER graph_edges_no_truncate BEFORE TRUNCATE ON clockgrove.graph_edges
  FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER graph_evidence_no_truncate BEFORE TRUNCATE ON clockgrove.graph_evidence
  FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

-- The subject's open edge of a type opened by an event the journal holds before `before`: an ending
-- event closes only what was opened ahead of it, so a late redelivery never closes a newer edge.
CREATE FUNCTION clockgrove.graph_open_edge(
  p_tenant_id text,
  p_world_id text,
  p_timeline_id text,
  p_from text,
  p_type text,
  p_before bigint
) RETURNS text
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, clockgrove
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
REVOKE ALL ON FUNCTION clockgrove.graph_open_edge(text, text, text, text, text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.graph_open_edge(text, text, text, text, text, bigint)
  TO clockgrove_runtime;

-- Applies one projected batch, in order, as the session's principal (the policies above admit only
-- the world's system principal). The batch is
--   { nodes: [{ nodeId, kind, eventId }], ops: [op] }, where op is
--   { op: 'open', edgeId, type, from, to, eventId, validFrom, closes } or
--   { op: 'end', type, from, eventId, at }
-- with simulation times as decimal strings. A node already projected keeps its row, except that it
-- takes the batch's event as its first when the journal holds that event earlier. An open whose edge
-- exists adds no edge, and an end whose event already ended an edge of that subject and type changes
-- nothing. An open with `closes`, added or already there, then closes the subject's open edge of its
-- type (a functional type) opened by an event the journal holds earlier, which the open's edge
-- supersedes. So a redelivered batch adds nothing, and a rebuild in journal order over edges the
-- command path opened first (a world older than this migration) closes the edges it opens before them
-- and ends with the rows a rebuild into empty tables writes. Returns the rows it added or changed.
CREATE FUNCTION clockgrove.project_world_graph(
  p_tenant_id text,
  p_world_id text,
  p_timeline_id text,
  p_batch jsonb
) RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, clockgrove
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
REVOKE ALL ON FUNCTION clockgrove.project_world_graph(text, text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.project_world_graph(text, text, text, jsonb) TO clockgrove_runtime;
