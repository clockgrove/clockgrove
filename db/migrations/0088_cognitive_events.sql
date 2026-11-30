-- Issue 483: private cognitive events (what an actor perceived, remembers, takes as evidence and
-- believes) have their own append-only journal, apart from the shared `clockgrove.events`.
--
-- One row per event on the cognitive stream of its actor, ordered by `actor_sequence` from 1 with no
-- gap (the writer holds an advisory lock per actor stream and appends at the next number). Every
-- row is class `private_cognition` and carries complete provenance owned by its actor, so a reader
-- without that class in its ceiling sees none, and neither a provenance-less event nor a foreign
-- owner can be stored. Rows are never updated or deleted.
CREATE TABLE clockgrove.cognitive_events (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  actor_id text NOT NULL CHECK (octet_length(actor_id) BETWEEN 1 AND 1024),
  actor_sequence bigint NOT NULL CHECK (actor_sequence > 0),
  event_id text NOT NULL,
  event_type text NOT NULL CHECK (
    event_type IN ('BeliefRevised', 'EpisodeRecorded', 'EvidenceReferenced', 'PerceptionRecorded')
  ),
  schema_version integer NOT NULL CHECK (schema_version = 1),
  simulation_time bigint NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  privacy_class text NOT NULL CHECK (privacy_class = 'private_cognition'),
  payload jsonb NOT NULL,
  payload_hash text NOT NULL,
  PRIMARY KEY (tenant_id, event_id),
  UNIQUE (tenant_id, world_id, timeline_id, actor_id, actor_sequence),
  FOREIGN KEY (tenant_id, world_id, timeline_id)
    REFERENCES clockgrove.timelines (tenant_id, world_id, timeline_id),
  -- A NULL test would pass a CHECK, so a missing member or a JSON null fails it explicitly.
  CONSTRAINT cognitive_events_provenance CHECK (coalesce(
    jsonb_typeof(payload -> 'provenance') = 'object'
    AND payload -> 'provenance' ?& ARRAY[
      'ownerActorId', 'sources', 'acquisition', 'epistemic', 'policyVersion', 'modelVersion'
    ]
    AND payload -> 'provenance' ->> 'ownerActorId' = actor_id
    AND jsonb_typeof(payload -> 'provenance' -> 'sources') = 'array'
    AND jsonb_array_length(payload -> 'provenance' -> 'sources') > 0
    AND payload -> 'provenance' ->> 'epistemic' IN ('direct', 'hearsay', 'inferred'),
    false
  ))
);

ALTER TABLE clockgrove.cognitive_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.cognitive_events FORCE ROW LEVEL SECURITY;
CREATE POLICY cognitive_event_reader ON clockgrove.cognitive_events FOR SELECT
  USING (clockgrove.runtime_can_access(tenant_id, privacy_class));
CREATE POLICY cognitive_event_writer ON clockgrove.cognitive_events FOR INSERT
  WITH CHECK (clockgrove.runtime_can_access(tenant_id, privacy_class));
REVOKE ALL ON clockgrove.cognitive_events FROM PUBLIC, clockgrove_runtime;
GRANT SELECT, INSERT ON clockgrove.cognitive_events TO clockgrove_runtime;
CREATE TRIGGER cognitive_events_immutable_rows BEFORE UPDATE OR DELETE ON clockgrove.cognitive_events
  FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER cognitive_events_no_truncate BEFORE TRUNCATE ON clockgrove.cognitive_events
  FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();
