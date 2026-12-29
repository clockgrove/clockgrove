-- Current edges can move past the cutoff after a fork. Keep the cut's eligible
-- revision ids separately until the branch writes its own version of the edge.
CREATE INDEX actor_relationships_decay ON clockgrove.actor_relationships
  (tenant_id, world_id, timeline_id, ((payload->>'simulationTime')::bigint))
  WHERE magnitude > 0 AND payload->>'cause' <> 'owner-death';

CREATE TABLE clockgrove.fork_relationship_decay (
  tenant_id text NOT NULL,
  timeline_id text NOT NULL,
  actor_id text NOT NULL,
  relationship_id text NOT NULL,
  revision_event_id text NOT NULL,
  simulation_time bigint NOT NULL,
  PRIMARY KEY (tenant_id, timeline_id, actor_id, relationship_id),
  FOREIGN KEY (tenant_id, timeline_id) REFERENCES clockgrove.fork_manifests ON DELETE CASCADE
);
ALTER TABLE clockgrove.fork_relationship_decay ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.fork_relationship_decay FORCE ROW LEVEL SECURITY;
CREATE INDEX fork_relationships_decay ON clockgrove.fork_relationship_decay
  (tenant_id, timeline_id, simulation_time);

CREATE FUNCTION clockgrove.pin_relationship_decay(f clockgrove.fork_manifests) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  INSERT INTO clockgrove.fork_relationship_decay
  SELECT f.tenant_id, f.branch_timeline_id, edge.actor_id, edge.relationship_id,
         edge.event_id, edge.simulation_time
    FROM jsonb_array_elements(f.manifest->'cognitiveHeads') head
    CROSS JOIN LATERAL (
      SELECT DISTINCT ON (c.payload->>'relationshipId')
             c.actor_id, c.payload->>'relationshipId' AS relationship_id, c.event_id, c.simulation_time, c.payload
        FROM clockgrove.cognitive_events c
       WHERE c.tenant_id=f.tenant_id AND c.world_id=f.world_id AND c.timeline_id=f.parent_timeline_id
         AND c.actor_id=head->>'actorId' AND c.actor_sequence <= (head->>'actorSequence')::bigint
         AND c.event_type='RelationshipRevised' AND c.schema_version=1
       ORDER BY c.payload->>'relationshipId', c.actor_sequence DESC
    ) edge
   WHERE (edge.payload->>'magnitude')::integer > 0 AND edge.payload->>'cause' <> 'owner-death'
     AND NOT EXISTS (SELECT FROM clockgrove.actor_relationships own
       WHERE (own.tenant_id,own.timeline_id,own.actor_id,own.relationship_id) =
             (f.tenant_id,f.branch_timeline_id,edge.actor_id,edge.relationship_id))
$$;
REVOKE ALL ON FUNCTION clockgrove.pin_relationship_decay(clockgrove.fork_manifests) FROM PUBLIC;

CREATE FUNCTION clockgrove.track_relationship_decay() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME = 'fork_manifests' THEN
    PERFORM clockgrove.pin_relationship_decay(NEW);
  ELSE
    DELETE FROM clockgrove.fork_relationship_decay
     WHERE (tenant_id,timeline_id,actor_id,relationship_id) =
           (NEW.tenant_id,NEW.timeline_id,NEW.actor_id,NEW.relationship_id);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.track_relationship_decay() FROM PUBLIC;
CREATE TRIGGER pin_relationship_decay AFTER INSERT ON clockgrove.fork_manifests
  FOR EACH ROW EXECUTE FUNCTION clockgrove.track_relationship_decay();
CREATE TRIGGER replace_relationship_decay AFTER INSERT ON clockgrove.actor_relationships
  FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.track_relationship_decay();

-- Only the world owner running the perception fold can ask for candidate ids.
-- Event payloads are still read through the caller's ordinary cognition policies.
CREATE FUNCTION clockgrove.due_relationships(t text,w text,tl text,cutoff bigint)
RETURNS SETOF text LANGUAGE sql STABLE STRICT SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp AS $$
  SELECT event_id FROM (
    SELECT r.revision_event_id AS event_id FROM clockgrove.actor_relationships r
     WHERE r.tenant_id=t AND r.world_id=w AND r.timeline_id=tl
       AND r.magnitude > 0 AND r.payload->>'cause' <> 'owner-death'
       AND (r.payload->>'simulationTime')::bigint <= cutoff
       -- Probe the first deadline once. A range plan can otherwise scan a
       -- small table of refreshed edges just to discover that none are due.
       AND (SELECT true
              FROM clockgrove.actor_relationships first_edge
             WHERE first_edge.tenant_id=t AND first_edge.world_id=w AND first_edge.timeline_id=tl
               AND first_edge.magnitude > 0 AND first_edge.payload->>'cause' <> 'owner-death'
               AND (first_edge.payload->>'simulationTime')::bigint <= cutoff
             ORDER BY (first_edge.payload->>'simulationTime')::bigint LIMIT 1)
    UNION ALL
    SELECT p.revision_event_id FROM clockgrove.fork_relationship_decay p
     WHERE p.tenant_id=t AND p.timeline_id=tl AND p.simulation_time <= cutoff
       AND EXISTS (SELECT FROM clockgrove.fork_manifests f
                    WHERE f.tenant_id=t AND f.world_id=w AND f.branch_timeline_id=tl)
  ) due
  WHERE clockgrove.runtime_can_access(t,'private_cognition')
    AND clockgrove.runtime_principal_id()='system:world:'||w
$$;
REVOKE ALL ON FUNCTION clockgrove.due_relationships(text,text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.due_relationships(text,text,text,bigint) TO clockgrove_runtime;
