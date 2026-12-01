-- Issue 498: an actor revises its beliefs from the episodes it forms. The perception pass that records
-- an episode also records each belief revision that episode causes, as the world's own system
-- principal, under the rule of 0091 and 0093: the row is the session's own, written in the world of
-- the row, citing a command allowed in that world and timeline. Beside each revision it keeps the
-- actor's current belief in `clockgrove.actor_beliefs`, one row per actor and belief holding its
-- latest revision, so a decision reads an actor's beliefs without folding its whole cognitive stream.

-- BeliefRevised moves to schema version 2, its body; version 1 rows stay readable.
ALTER TABLE clockgrove.cognitive_events DROP CONSTRAINT cognitive_events_schema_version_check;
ALTER TABLE clockgrove.cognitive_events ADD CONSTRAINT cognitive_events_schema_version_check
  CHECK (
    schema_version = 1
    OR (event_type IN ('PerceptionRecorded', 'EpisodeRecorded', 'BeliefRevised') AND schema_version = 2)
  );

-- A belief revision is written only by the world's system principal, beside the projection row it
-- moves. The writer policy of 0088 would let any principal whose decision's ceiling holds
-- `private_cognition` append one, a revision the projection would never reflect, so it no longer
-- admits BeliefRevised at all.
DROP POLICY cognitive_event_writer ON clockgrove.cognitive_events;
CREATE POLICY cognitive_event_writer ON clockgrove.cognitive_events FOR INSERT
  WITH CHECK (
    clockgrove.runtime_can_access(tenant_id, privacy_class)
    AND principal_id = clockgrove.runtime_principal_id()
    AND event_type <> 'BeliefRevised'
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

CREATE POLICY cognitive_event_belief_reviser ON clockgrove.cognitive_events FOR INSERT
  WITH CHECK (
    event_type = 'BeliefRevised'
    AND schema_version = 2
    AND clockgrove.runtime_can_access(tenant_id, privacy_class)
    AND principal_id = clockgrove.runtime_principal_id()
    AND principal_id = 'system:world:' || world_id
    AND EXISTS (
      SELECT 1
        FROM clockgrove.authority_decisions AS decision
       WHERE decision.tenant_id = cognitive_events.tenant_id
         AND decision.authority_decision_id = cognitive_events.authority_decision_id
         AND decision.command_id = cognitive_events.command_id
         AND decision.outcome = 'allow'
         AND decision.world_id = cognitive_events.world_id
         AND decision.timeline_id = cognitive_events.timeline_id
    )
  );

-- One belief's revisions, in order, for the reviser's next revision of it.
CREATE INDEX cognitive_events_belief_history ON clockgrove.cognitive_events
  (tenant_id, world_id, timeline_id, actor_id, (payload->>'beliefId'), ((payload->>'revision')::integer))
  WHERE event_type = 'BeliefRevised' AND schema_version = 2;

-- An actor's directly witnessed episodes, which a decision reads beside its beliefs.
CREATE INDEX cognitive_events_direct_episodes ON clockgrove.cognitive_events
  (tenant_id, world_id, timeline_id, actor_id, event_id)
  WHERE event_type = 'EpisodeRecorded' AND schema_version = 2
    AND payload->'provenance'->>'epistemic' = 'direct';

-- One row per actor and belief: its latest revision, copied from that revision's row. It only moves
-- forward, and its key never changes. The runtime deletes and truncates nothing. Its parents (the
-- timeline and the revision's cognitive event) are never deleted, 0029's snapshot step included, so
-- no foreign key cascades.
CREATE TABLE clockgrove.actor_beliefs (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  actor_id text NOT NULL CHECK (octet_length(actor_id) BETWEEN 1 AND 1024),
  belief_id text NOT NULL CHECK (octet_length(belief_id) BETWEEN 1 AND 1024),
  revision integer NOT NULL CHECK (revision > 0),
  revision_event_id text NOT NULL,
  confidence integer NOT NULL CHECK (confidence BETWEEN 0 AND 10000),
  status text NOT NULL CHECK (status IN ('active', 'weakened', 'contradicted', 'superseded')),
  payload jsonb NOT NULL,
  privacy_class text NOT NULL DEFAULT 'private_cognition' CHECK (privacy_class = 'private_cognition'),
  principal_id text NOT NULL CHECK (octet_length(principal_id) BETWEEN 1 AND 1024),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (tenant_id, timeline_id, actor_id, belief_id),
  FOREIGN KEY (tenant_id, world_id, timeline_id)
    REFERENCES clockgrove.timelines (tenant_id, world_id, timeline_id),
  FOREIGN KEY (tenant_id, revision_event_id)
    REFERENCES clockgrove.cognitive_events (tenant_id, event_id)
);

-- A decision reads an actor's held beliefs, most confident first.
CREATE INDEX actor_beliefs_held ON clockgrove.actor_beliefs
  (tenant_id, timeline_id, actor_id, confidence DESC, belief_id)
  WHERE status IN ('active', 'weakened');

CREATE FUNCTION clockgrove.guard_actor_belief() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.world_id IS DISTINCT FROM OLD.world_id
    OR NEW.timeline_id IS DISTINCT FROM OLD.timeline_id
    OR NEW.actor_id IS DISTINCT FROM OLD.actor_id
    OR NEW.belief_id IS DISTINCT FROM OLD.belief_id THEN
    RAISE EXCEPTION 'actor belief identity is immutable' USING ERRCODE = 'CG006';
  END IF;
  IF NEW.revision <= OLD.revision THEN
    RAISE EXCEPTION 'actor belief revision only moves forward' USING ERRCODE = 'CG006';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.guard_actor_belief() FROM PUBLIC;

ALTER TABLE clockgrove.actor_beliefs ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.actor_beliefs FORCE ROW LEVEL SECURITY;
CREATE POLICY actor_belief_reader ON clockgrove.actor_beliefs FOR SELECT
  USING (clockgrove.runtime_can_access(tenant_id, privacy_class));
-- A row is written or moved only by the world's system principal, beside the revision it copies: that
-- revision's row was inserted by this same transaction, so no session can plant a projection ahead of
-- a revision or point one at a revision another transaction committed. Its xmin is the low 32 bits of
-- the transaction's ID (the reviser writes the revision outside any subtransaction).
CREATE POLICY actor_belief_writer ON clockgrove.actor_beliefs FOR INSERT
  WITH CHECK (
    clockgrove.runtime_can_access(tenant_id, privacy_class)
    AND principal_id = clockgrove.runtime_principal_id()
    AND principal_id = 'system:world:' || world_id
    AND EXISTS (
      SELECT 1
        FROM clockgrove.cognitive_events AS revision
       WHERE revision.tenant_id = actor_beliefs.tenant_id
         AND revision.event_id = actor_beliefs.revision_event_id
         AND revision.event_type = 'BeliefRevised'
         AND revision.schema_version = 2
         AND revision.world_id = actor_beliefs.world_id
         AND revision.timeline_id = actor_beliefs.timeline_id
         AND revision.actor_id = actor_beliefs.actor_id
         AND revision.payload->>'beliefId' = actor_beliefs.belief_id
         AND (revision.payload->>'revision')::integer = actor_beliefs.revision
         AND revision.payload = actor_beliefs.payload
         AND (revision.payload->>'confidence')::integer = actor_beliefs.confidence
         AND revision.payload->>'status' = actor_beliefs.status
         AND revision.xmin::text::bigint = pg_current_xact_id()::text::bigint % 4294967296
    )
  );
CREATE POLICY actor_belief_mover ON clockgrove.actor_beliefs FOR UPDATE
  USING (
    clockgrove.runtime_can_access(tenant_id, privacy_class)
    AND principal_id = clockgrove.runtime_principal_id()
    AND principal_id = 'system:world:' || world_id
  )
  WITH CHECK (
    clockgrove.runtime_can_access(tenant_id, privacy_class)
    AND principal_id = clockgrove.runtime_principal_id()
    AND principal_id = 'system:world:' || world_id
    AND EXISTS (
      SELECT 1
        FROM clockgrove.cognitive_events AS revision
       WHERE revision.tenant_id = actor_beliefs.tenant_id
         AND revision.event_id = actor_beliefs.revision_event_id
         AND revision.event_type = 'BeliefRevised'
         AND revision.schema_version = 2
         AND revision.world_id = actor_beliefs.world_id
         AND revision.timeline_id = actor_beliefs.timeline_id
         AND revision.actor_id = actor_beliefs.actor_id
         AND revision.payload->>'beliefId' = actor_beliefs.belief_id
         AND (revision.payload->>'revision')::integer = actor_beliefs.revision
         AND revision.payload = actor_beliefs.payload
         AND (revision.payload->>'confidence')::integer = actor_beliefs.confidence
         AND revision.payload->>'status' = actor_beliefs.status
         AND revision.xmin::text::bigint = pg_current_xact_id()::text::bigint % 4294967296
    )
  );
REVOKE ALL ON clockgrove.actor_beliefs FROM PUBLIC, clockgrove_runtime;
GRANT SELECT, INSERT, UPDATE ON clockgrove.actor_beliefs TO clockgrove_runtime;
CREATE TRIGGER actor_beliefs_guard BEFORE UPDATE ON clockgrove.actor_beliefs
  FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_actor_belief();
CREATE TRIGGER actor_beliefs_no_delete BEFORE DELETE ON clockgrove.actor_beliefs
  FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER actor_beliefs_no_truncate BEFORE TRUNCATE ON clockgrove.actor_beliefs
  FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();
