-- Issue 484 part 2: the world records what its actors perceive. After a world command commits, the
-- world's own system principal (`system:world:<worldId>`) writes one `PerceptionRecorded` cognitive
-- event per perceiving actor, in a transaction of its own, citing the command that wrote the perceived
-- event. That command's authority decision ran under its requester's ceiling, often `public_scene`
-- only, so the writer policy of 0088 (the decision's ceiling must hold `private_cognition`) cannot
-- admit it; a second, permissive policy admits exactly this case. A perception cursor per partition
-- records the partition sequence through which perceptions are recorded.

-- PerceptionRecorded moves to schema version 2; version 1 rows stay readable. Every other type is
-- still version 1.
ALTER TABLE clockgrove.cognitive_events DROP CONSTRAINT cognitive_events_schema_version_check;
ALTER TABLE clockgrove.cognitive_events ADD CONSTRAINT cognitive_events_schema_version_check
  CHECK (schema_version = 1 OR (event_type = 'PerceptionRecorded' AND schema_version = 2));

-- The perceiver is the world's system principal, the session's own, writing in the world of the row,
-- and the command it cites was allowed in that world and timeline whatever ceiling it ran under. Row
-- policies of one command are permissive, so either this policy or `cognitive_event_writer` admits.
CREATE POLICY cognitive_event_perceiver ON clockgrove.cognitive_events FOR INSERT
  WITH CHECK (
    event_type = 'PerceptionRecorded'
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

-- One row per partition: the partition sequence through which perceptions are recorded. It only
-- moves forward, and its key never changes. The runtime deletes and truncates nothing.
CREATE TABLE clockgrove.perception_cursors (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  partition_id text NOT NULL,
  covered_sequence bigint NOT NULL CHECK (covered_sequence >= 0),
  privacy_class text NOT NULL DEFAULT 'private_cognition' CHECK (privacy_class = 'private_cognition'),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (tenant_id, timeline_id, partition_id),
  FOREIGN KEY (tenant_id, world_id, timeline_id)
    REFERENCES clockgrove.timelines (tenant_id, world_id, timeline_id)
);

CREATE FUNCTION clockgrove.guard_perception_cursor() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.world_id IS DISTINCT FROM OLD.world_id
    OR NEW.timeline_id IS DISTINCT FROM OLD.timeline_id
    OR NEW.partition_id IS DISTINCT FROM OLD.partition_id THEN
    RAISE EXCEPTION 'perception cursor identity is immutable' USING ERRCODE = 'CG006';
  END IF;
  IF NEW.covered_sequence < OLD.covered_sequence THEN
    RAISE EXCEPTION 'perception cursor does not move backward' USING ERRCODE = 'CG006';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.guard_perception_cursor() FROM PUBLIC;

ALTER TABLE clockgrove.perception_cursors ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.perception_cursors FORCE ROW LEVEL SECURITY;
CREATE POLICY perception_cursor_reader ON clockgrove.perception_cursors FOR SELECT
  USING (clockgrove.runtime_can_access(tenant_id, privacy_class));
-- Only the world's system principal, the perceiver of the rows a cursor guards, writes or moves it:
-- a cursor moved past events by any other session would skip their perceptions for good.
CREATE POLICY perception_cursor_writer ON clockgrove.perception_cursors FOR INSERT
  WITH CHECK (
    clockgrove.runtime_can_access(tenant_id, privacy_class)
    AND clockgrove.runtime_principal_id() = 'system:world:' || world_id
  );
CREATE POLICY perception_cursor_mover ON clockgrove.perception_cursors FOR UPDATE
  USING (
    clockgrove.runtime_can_access(tenant_id, privacy_class)
    AND clockgrove.runtime_principal_id() = 'system:world:' || world_id
  )
  WITH CHECK (
    clockgrove.runtime_can_access(tenant_id, privacy_class)
    AND clockgrove.runtime_principal_id() = 'system:world:' || world_id
  );
REVOKE ALL ON clockgrove.perception_cursors FROM PUBLIC, clockgrove_runtime;
GRANT SELECT, INSERT, UPDATE ON clockgrove.perception_cursors TO clockgrove_runtime;
CREATE TRIGGER perception_cursors_guard BEFORE UPDATE ON clockgrove.perception_cursors
  FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_perception_cursor();
CREATE TRIGGER perception_cursors_no_delete BEFORE DELETE ON clockgrove.perception_cursors
  FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER perception_cursors_no_truncate BEFORE TRUNCATE ON clockgrove.perception_cursors
  FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();
