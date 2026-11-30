-- Issue 483: private cognitive events (what an actor perceived, remembers, takes as evidence and
-- believes) have their own append-only journal, apart from the shared `clockgrove.events`.
--
-- One row per event on the cognitive stream of its actor, ordered by `actor_sequence` from 1 with no
-- gap (the writer holds an advisory lock per actor stream and appends at the next number). Every
-- row is class `private_cognition` and carries complete provenance owned by its actor, so a reader
-- without that class in its ceiling sees none, and neither a provenance-less event nor a foreign
-- owner can be stored. Rows are never updated or deleted.

-- The payload rule the contract decoder applies (`cognitiveEventProblem` in
-- packages/contracts/src/cognitive-events.ts), repeated so a direct insert is held to it too: the
-- type's subject member is a non-empty string, and `provenance` has exactly its six members, owned
-- by the row's actor, with one or more `{kind, id, revision}` sources, a §9 acquisition method, an
-- epistemic label and non-empty policy and model versions. Every test is null-safe: a missing member
-- or a JSON null yields false, never NULL.
CREATE FUNCTION clockgrove.cognitive_event_payload_valid(
  event_type text, owner_actor_id text, payload jsonb
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  -- CASE fixes the evaluation order, so no jsonb function ever sees a value of the wrong type.
  SELECT CASE
    WHEN jsonb_typeof(payload) IS DISTINCT FROM 'object'
      OR jsonb_typeof(payload -> 'provenance') IS DISTINCT FROM 'object'
      OR jsonb_typeof(payload -> 'provenance' -> 'sources') IS DISTINCT FROM 'array' THEN false
    ELSE coalesce((
      SELECT jsonb_typeof(payload -> subject) = 'string' AND payload ->> subject <> ''
        AND (SELECT array_agg(key ORDER BY key) FROM jsonb_object_keys(provenance) AS key)
          = ARRAY['acquisition', 'epistemic', 'modelVersion', 'ownerActorId', 'policyVersion', 'sources']
        AND jsonb_typeof(provenance -> 'ownerActorId') = 'string'
        AND provenance ->> 'ownerActorId' = owner_actor_id
        AND jsonb_typeof(provenance -> 'acquisition') = 'string'
        AND provenance ->> 'acquisition' IN (
          'direct-perception', 'testimony', 'teaching', 'demonstration', 'inference',
          'document-tool', 'inherited-policy', 'consolidation'
        )
        AND jsonb_typeof(provenance -> 'epistemic') = 'string'
        AND provenance ->> 'epistemic' IN ('direct', 'hearsay', 'inferred')
        AND jsonb_typeof(provenance -> 'policyVersion') = 'string'
        AND provenance ->> 'policyVersion' <> ''
        AND jsonb_typeof(provenance -> 'modelVersion') = 'string'
        AND provenance ->> 'modelVersion' <> ''
        AND jsonb_array_length(provenance -> 'sources') > 0
        AND NOT EXISTS (
          SELECT 1
            FROM jsonb_array_elements(provenance -> 'sources') AS source(item)
           WHERE NOT CASE
             WHEN jsonb_typeof(item) IS DISTINCT FROM 'object' THEN false
             ELSE coalesce(
               (SELECT array_agg(key ORDER BY key) FROM jsonb_object_keys(item) AS key)
                 = ARRAY['id', 'kind', 'revision']
               AND jsonb_typeof(item -> 'kind') = 'string'
               AND item ->> 'kind' IN ('event', 'perception')
               AND jsonb_typeof(item -> 'id') = 'string' AND item ->> 'id' <> ''
               AND jsonb_typeof(item -> 'revision') = 'number'
               -- A non-negative safe integer (at most 2^53 - 1, sixteen digits).
               AND CASE WHEN (item ->> 'revision') ~ '^(0|[1-9][0-9]{0,15})$'
                     THEN (item ->> 'revision')::bigint <= 9007199254740991
                     ELSE false END,
               false
             )
           END
        )
        FROM (SELECT CASE event_type
                       WHEN 'BeliefRevised' THEN 'beliefId'
                       WHEN 'EpisodeRecorded' THEN 'episodeId'
                       WHEN 'EvidenceReferenced' THEN 'evidenceId'
                       WHEN 'PerceptionRecorded' THEN 'perceptionId'
                     END AS subject,
                     payload -> 'provenance' AS provenance) AS parts
    ), false)
  END
$$;

-- Write authority: an append names the writing principal (the session's own), the command it
-- belongs to and that command's authority decision. The decision must allow the same world and
-- timeline, and the ceiling it decided under must hold `private_cognition`. Reading the class alone
-- is not enough to write it.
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
  principal_id text NOT NULL CHECK (octet_length(principal_id) BETWEEN 1 AND 1024),
  command_id text NOT NULL,
  authority_decision_id text NOT NULL,
  PRIMARY KEY (tenant_id, event_id),
  UNIQUE (tenant_id, world_id, timeline_id, actor_id, actor_sequence),
  FOREIGN KEY (tenant_id, world_id, timeline_id)
    REFERENCES clockgrove.timelines (tenant_id, world_id, timeline_id),
  FOREIGN KEY (tenant_id, authority_decision_id, command_id)
    REFERENCES clockgrove.authority_decisions (tenant_id, authority_decision_id, command_id),
  CONSTRAINT cognitive_events_provenance
    CHECK (clockgrove.cognitive_event_payload_valid(event_type, actor_id, payload))
);

ALTER TABLE clockgrove.cognitive_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.cognitive_events FORCE ROW LEVEL SECURITY;
CREATE POLICY cognitive_event_reader ON clockgrove.cognitive_events FOR SELECT
  USING (clockgrove.runtime_can_access(tenant_id, privacy_class));
CREATE POLICY cognitive_event_writer ON clockgrove.cognitive_events FOR INSERT
  WITH CHECK (
    clockgrove.runtime_can_access(tenant_id, privacy_class)
    AND principal_id = clockgrove.runtime_principal_id()
    AND EXISTS (
      SELECT 1
        FROM clockgrove.authority_decisions AS decision
       WHERE decision.tenant_id = cognitive_events.tenant_id
         AND decision.authority_decision_id = cognitive_events.authority_decision_id
         AND decision.command_id = cognitive_events.command_id
         AND decision.outcome = 'allow'
         AND decision.world_id = cognitive_events.world_id
         AND decision.timeline_id = cognitive_events.timeline_id
         AND coalesce(
           decision.inputs -> 'privacyCeiling' -> 'allowedCategories' ? 'private_cognition', false
         )
    )
  );
REVOKE ALL ON FUNCTION clockgrove.cognitive_event_payload_valid(text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.cognitive_event_payload_valid(text, text, jsonb)
  TO clockgrove_runtime;
REVOKE ALL ON clockgrove.cognitive_events FROM PUBLIC, clockgrove_runtime;
GRANT SELECT, INSERT ON clockgrove.cognitive_events TO clockgrove_runtime;
CREATE TRIGGER cognitive_events_immutable_rows BEFORE UPDATE OR DELETE ON clockgrove.cognitive_events
  FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER cognitive_events_no_truncate BEFORE TRUNCATE ON clockgrove.cognitive_events
  FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();
