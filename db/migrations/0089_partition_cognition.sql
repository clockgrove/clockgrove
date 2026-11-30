-- Issue 483 part 2 (Wave 6 section 2 amendment): an actor's scripted cognition (its beliefs and
-- memories, `state.scriptedCognition`) leaves the shared `public_scene` partition state and its
-- snapshot artifact. The state document and the snapshot artifact are `public_scene`; the cognition
-- is kept in its own `private_cognition` records, so a reader without that class in its ceiling
-- reads none of it. The world owner reads the live record under its own ceiling plus
-- `private_cognition` inside the command transaction; any other reader sees rows only under its own
-- ceiling.
--
-- One row per partition, written once when the world is provisioned, and one row per snapshot,
-- written with it. Neither is ever updated, and the runtime deletes neither. A snapshot's record is
-- retired with its snapshot: a migration that deletes stale `clockgrove.snapshots` rows (0029's step,
-- which a later registry change repeats) cascades to their records, so its one statement still
-- suffices. Partition records are never deleted. A partition state written before this
-- migration (the wave-2 release fixture holds one) keeps its embedded cognition and its full-state
-- hash, as it was recorded, until its next command: the world owner then writes this record and the
-- physical document. No row is rewritten here.
CREATE TABLE clockgrove.partition_cognition (
  tenant_id text NOT NULL,
  timeline_id text NOT NULL,
  partition_id text NOT NULL,
  privacy_class text NOT NULL CHECK (privacy_class = 'private_cognition'),
  document_version integer NOT NULL CHECK (document_version = 1),
  document jsonb NOT NULL CHECK (jsonb_typeof(document) = 'array'),
  cognition_hash text NOT NULL CHECK (cognition_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (tenant_id, timeline_id, partition_id),
  FOREIGN KEY (tenant_id, timeline_id, partition_id)
    REFERENCES clockgrove.partition_states (tenant_id, timeline_id, partition_id)
);

CREATE TABLE clockgrove.snapshot_cognition (
  tenant_id text NOT NULL,
  snapshot_id text NOT NULL,
  privacy_class text NOT NULL CHECK (privacy_class = 'private_cognition'),
  document_version integer NOT NULL CHECK (document_version = 1),
  document jsonb NOT NULL CHECK (jsonb_typeof(document) = 'array'),
  cognition_hash text NOT NULL CHECK (cognition_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (tenant_id, snapshot_id),
  FOREIGN KEY (tenant_id, snapshot_id)
    REFERENCES clockgrove.snapshots (tenant_id, snapshot_id) ON DELETE CASCADE
);

ALTER TABLE clockgrove.partition_cognition ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.partition_cognition FORCE ROW LEVEL SECURITY;
CREATE POLICY partition_cognition_reader ON clockgrove.partition_cognition FOR SELECT
  USING (clockgrove.runtime_can_access(tenant_id, privacy_class));
CREATE POLICY partition_cognition_writer ON clockgrove.partition_cognition FOR INSERT
  WITH CHECK (clockgrove.runtime_can_access(tenant_id, privacy_class));
REVOKE ALL ON clockgrove.partition_cognition FROM PUBLIC, clockgrove_runtime;
GRANT SELECT, INSERT ON clockgrove.partition_cognition TO clockgrove_runtime;
CREATE TRIGGER partition_cognition_immutable_rows BEFORE UPDATE OR DELETE ON clockgrove.partition_cognition
  FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER partition_cognition_no_truncate BEFORE TRUNCATE ON clockgrove.partition_cognition
  FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

ALTER TABLE clockgrove.snapshot_cognition ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.snapshot_cognition FORCE ROW LEVEL SECURITY;
CREATE POLICY snapshot_cognition_reader ON clockgrove.snapshot_cognition FOR SELECT
  USING (clockgrove.runtime_can_access(tenant_id, privacy_class));
CREATE POLICY snapshot_cognition_writer ON clockgrove.snapshot_cognition FOR INSERT
  WITH CHECK (clockgrove.runtime_can_access(tenant_id, privacy_class));
REVOKE ALL ON clockgrove.snapshot_cognition FROM PUBLIC, clockgrove_runtime;
GRANT SELECT, INSERT ON clockgrove.snapshot_cognition TO clockgrove_runtime;
-- DELETE is left to the cascade from `clockgrove.snapshots`; the runtime holds no DELETE grant.
CREATE TRIGGER snapshot_cognition_immutable_rows BEFORE UPDATE ON clockgrove.snapshot_cognition
  FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER snapshot_cognition_no_truncate BEFORE TRUNCATE ON clockgrove.snapshot_cognition
  FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();
