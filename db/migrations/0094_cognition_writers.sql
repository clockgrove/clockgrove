-- Issue 497: only the transaction that owns a partition or a snapshot writes its private cognition
-- record. 0089 let any session whose ceiling holds `private_cognition` insert either record, so the
-- ceiling was the write authority. Now:
--
-- - `partition_cognition` is written by the session principal, holding an allowing authority decision
--   that this same transaction recorded for that tenant and timeline: provisioning's WorldReady
--   command, or the command that moves a pre-483 state's embedded cognition into its record. The row
--   names the principal, the command and the decision. The timeline binds the world, since
--   `timelines` is keyed by (tenant_id, timeline_id).
-- - `snapshot_cognition` is written by the transaction that inserted the snapshot row.
--
-- Rows written before this migration are kept as they are; no row is rewritten, and their new columns
-- stay null.
ALTER TABLE clockgrove.partition_cognition
  ADD COLUMN principal_id text CHECK (octet_length(principal_id) BETWEEN 1 AND 1024),
  ADD COLUMN command_id text CHECK (octet_length(command_id) BETWEEN 1 AND 1024),
  ADD COLUMN authority_decision_id text;
-- NOT VALID: checked on every new row, never on the rows existing before this migration.
ALTER TABLE clockgrove.partition_cognition
  ADD CONSTRAINT partition_cognition_writer_recorded
    CHECK (principal_id IS NOT NULL AND command_id IS NOT NULL AND authority_decision_id IS NOT NULL)
    NOT VALID;
ALTER TABLE clockgrove.partition_cognition
  ADD CONSTRAINT partition_cognition_authority_decision
    FOREIGN KEY (tenant_id, authority_decision_id, command_id)
    REFERENCES clockgrove.authority_decisions (tenant_id, authority_decision_id, command_id);

-- The decision's row version was written by this transaction: its xmin is the low 32 bits of the
-- transaction's ID (`begin_command` opens no subtransaction).
DROP POLICY partition_cognition_writer ON clockgrove.partition_cognition;
CREATE POLICY partition_cognition_writer ON clockgrove.partition_cognition FOR INSERT
  WITH CHECK (
    clockgrove.runtime_can_access(tenant_id, privacy_class)
    AND principal_id = clockgrove.runtime_principal_id()
    AND EXISTS (
      SELECT 1
        FROM clockgrove.authority_decisions AS decision
       WHERE decision.tenant_id = partition_cognition.tenant_id
         AND decision.authority_decision_id = partition_cognition.authority_decision_id
         AND decision.command_id = partition_cognition.command_id
         AND decision.outcome = 'allow'
         AND decision.timeline_id = partition_cognition.timeline_id
         AND decision.xmin::text::bigint = pg_current_xact_id()::text::bigint % 4294967296
    )
  );

-- Likewise the snapshot's row version: the snapshot and its record are written together.
DROP POLICY snapshot_cognition_writer ON clockgrove.snapshot_cognition;
CREATE POLICY snapshot_cognition_writer ON clockgrove.snapshot_cognition FOR INSERT
  WITH CHECK (
    clockgrove.runtime_can_access(tenant_id, privacy_class)
    AND EXISTS (
      SELECT 1
        FROM clockgrove.snapshots AS snapshot
       WHERE snapshot.tenant_id = snapshot_cognition.tenant_id
         AND snapshot.snapshot_id = snapshot_cognition.snapshot_id
         AND snapshot.xmin::text::bigint = pg_current_xact_id()::text::bigint % 4294967296
    )
  );
