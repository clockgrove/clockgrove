-- Where each owner of a world runs (issue 2072): the Durable Object that is a route's owner now (its
-- seat) and how far that object last found itself from this database. One row for each route.

CREATE TABLE clockgrove.owner_placements (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  route_name text NOT NULL CHECK (octet_length(route_name) BETWEEN 1 AND 1024),
  kind text NOT NULL CHECK (kind IN ('world', 'space', 'actor-agent', 'private-game')),
  -- The space, the actor or the private game's definition; a world's own owner has none.
  subject_id text CHECK ((subject_id IS NULL) = (kind = 'world')),
  -- NULL: the first owner, the object the route itself names. A replaced one's is never used again.
  seat uuid,
  colo text CHECK (colo ~ '^[A-Z]{3}$'),
  round_trip_ms double precision CHECK (round_trip_ms >= 0),
  measured_at timestamptz,
  moved_at timestamptz,
  CHECK ((round_trip_ms IS NULL) = (measured_at IS NULL)),
  CHECK ((seat IS NULL) = (moved_at IS NULL)),
  PRIMARY KEY (tenant_id, route_name),
  FOREIGN KEY (tenant_id, world_id, timeline_id)
    REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id) ON DELETE CASCADE
);
CREATE INDEX owner_placements_timeline_idx ON clockgrove.owner_placements
  (tenant_id, world_id, timeline_id, round_trip_ms);
ALTER TABLE clockgrove.owner_placements ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.owner_placements FORCE ROW LEVEL SECURITY;

CREATE POLICY owner_placement_reader ON clockgrove.owner_placements FOR SELECT
USING (clockgrove.has_runtime_context(tenant_id));
CREATE POLICY owner_placement_writer ON clockgrove.owner_placements FOR INSERT
WITH CHECK (clockgrove.has_runtime_context(tenant_id)
  AND clockgrove.runtime_principal_id() = 'system:world:' || world_id);
CREATE POLICY owner_placement_mover ON clockgrove.owner_placements FOR UPDATE
USING (clockgrove.has_runtime_context(tenant_id)
  AND clockgrove.runtime_principal_id() = 'system:world:' || world_id)
WITH CHECK (clockgrove.has_runtime_context(tenant_id)
  AND clockgrove.runtime_principal_id() = 'system:world:' || world_id);
GRANT SELECT, INSERT, UPDATE ON clockgrove.owner_placements TO clockgrove_runtime;
