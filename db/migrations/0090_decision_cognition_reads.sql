-- Issue 483 part 3 (Wave 6 section 2 amendment): each committed routine decision that read an actor's
-- private cognition (a belief or memory) records the refs it read with their values. The record is
-- `private_cognition`, beside the receipt's `public_scene` decision traces, which keep only the refs.
-- The physical replay reduces journaled events and never reads it, so a reader without
-- `private_cognition` still replays to the live state hash.
--
-- One row per such decision, keyed by the command and the decision's position among the command's
-- retained routine drafts, written by the world owner in the command's transaction (its own ceiling
-- plus `private_cognition`, like `partition_cognition`), after `begin_command` has recorded the
-- command's allowing authority decision. The writer policy binds a row to the session principal and
-- to that decision, inserted by this same transaction: no principal can plant a row before a command
-- runs or add one to a command another transaction committed. Rows are never updated and the runtime
-- deletes none.
CREATE TABLE clockgrove.decision_cognition_reads (
  tenant_id text NOT NULL,
  timeline_id text NOT NULL,
  partition_id text NOT NULL,
  command_id text NOT NULL CHECK (octet_length(command_id) BETWEEN 1 AND 1024),
  draft_index integer NOT NULL CHECK (draft_index >= 0),
  object_id text NOT NULL CHECK (octet_length(object_id) BETWEEN 1 AND 1024),
  simulation_time bigint NOT NULL CHECK (simulation_time >= 0),
  privacy_class text NOT NULL CHECK (privacy_class = 'private_cognition'),
  document_version integer NOT NULL CHECK (document_version = 1),
  document jsonb NOT NULL CHECK (jsonb_typeof(document) = 'array'),
  reads_hash text NOT NULL CHECK (reads_hash ~ '^[0-9a-f]{64}$'),
  principal_id text NOT NULL CHECK (octet_length(principal_id) BETWEEN 1 AND 1024),
  authority_decision_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (tenant_id, command_id, draft_index),
  FOREIGN KEY (tenant_id, timeline_id, partition_id)
    REFERENCES clockgrove.partition_states (tenant_id, timeline_id, partition_id),
  FOREIGN KEY (tenant_id, authority_decision_id, command_id)
    REFERENCES clockgrove.authority_decisions (tenant_id, authority_decision_id, command_id)
);

CREATE INDEX decision_cognition_reads_actor
  ON clockgrove.decision_cognition_reads (tenant_id, timeline_id, partition_id, object_id, simulation_time);

ALTER TABLE clockgrove.decision_cognition_reads ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.decision_cognition_reads FORCE ROW LEVEL SECURITY;
CREATE POLICY decision_cognition_reads_reader ON clockgrove.decision_cognition_reads FOR SELECT
  USING (clockgrove.runtime_can_access(tenant_id, privacy_class));
-- The decision's row version was written by this transaction: its xmin is the low 32 bits of the
-- transaction's ID (`begin_command` opens no subtransaction).
CREATE POLICY decision_cognition_reads_writer ON clockgrove.decision_cognition_reads FOR INSERT
  WITH CHECK (
    clockgrove.runtime_can_access(tenant_id, privacy_class)
    AND principal_id = clockgrove.runtime_principal_id()
    AND EXISTS (
      SELECT 1
        FROM clockgrove.authority_decisions AS decision
       WHERE decision.tenant_id = decision_cognition_reads.tenant_id
         AND decision.authority_decision_id = decision_cognition_reads.authority_decision_id
         AND decision.command_id = decision_cognition_reads.command_id
         AND decision.outcome = 'allow'
         AND decision.timeline_id = decision_cognition_reads.timeline_id
         AND decision.xmin::text::bigint = pg_current_xact_id()::text::bigint % 4294967296
    )
  );
REVOKE ALL ON clockgrove.decision_cognition_reads FROM PUBLIC, clockgrove_runtime;
GRANT SELECT, INSERT ON clockgrove.decision_cognition_reads TO clockgrove_runtime;
CREATE TRIGGER decision_cognition_reads_immutable_rows BEFORE UPDATE OR DELETE
  ON clockgrove.decision_cognition_reads
  FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER decision_cognition_reads_no_truncate BEFORE TRUNCATE
  ON clockgrove.decision_cognition_reads
  FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();
