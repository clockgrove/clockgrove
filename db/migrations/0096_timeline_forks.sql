-- Issue 527: forking a live world records a consistent physical and cognitive cut. A fork writes, in
-- one transaction, the allowing authority decision of its command (`trusted:fork:<forkRequestId>`, on
-- the live timeline), the branch `timelines` row (kind 'branch', its parent the live timeline) and the
-- branch's fork manifest, then commits the receipt. The forking principal writes all three.
--
-- - `fork_manifests` holds one immutable private_cognition row per forked branch: the canonical
--   manifest (it names cognitive event IDs and belief revisions) and its hash, with the barrier's pause
--   and `pg_current_snapshot()` kept beside it, outside the hashed document, for audit. Its writer is
--   the session principal, citing an allowing decision with `runtime:world-author` that this same
--   transaction recorded for the parent timeline, beside the branch row this transaction inserted.
-- - The runtime role inserts a branch timeline only with a parent and such a decision; a branch with a
--   parent commits only with its manifest (CG027); a timeline's parent, and a fork's kind, never change
--   (CG006).
-- - A world holds at most 8 non-archived branches (decision on issue 527: bound storage until branch
--   retention lands), counted under a per-world advisory lock (CG026).
--
-- - A fork's barrier locks the perception cursors it can read (`lock_perception_cursors`), never
--   moving one.
--
-- Existing rows are unchanged: branch rows that fixtures inserted without a parent keep their kind.
CREATE TABLE clockgrove.fork_manifests (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  parent_timeline_id text NOT NULL,
  branch_timeline_id text NOT NULL,
  fork_request_id text NOT NULL CHECK (octet_length(fork_request_id) BETWEEN 1 AND 1024),
  command_id text NOT NULL CHECK (command_id = 'trusted:fork:' || fork_request_id),
  schema_version integer NOT NULL CHECK (schema_version = 1),
  manifest jsonb NOT NULL CHECK (jsonb_typeof(manifest) = 'object'),
  manifest_hash text NOT NULL CHECK (manifest_hash ~ '^[0-9a-f]{64}$'),
  barrier_pause_ms integer NOT NULL CHECK (barrier_pause_ms >= 0),
  barrier_snapshot pg_snapshot NOT NULL,
  privacy_class text NOT NULL DEFAULT 'private_cognition' CHECK (privacy_class = 'private_cognition'),
  principal_id text NOT NULL CHECK (octet_length(principal_id) BETWEEN 1 AND 1024),
  authority_decision_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (tenant_id, branch_timeline_id),
  UNIQUE (tenant_id, fork_request_id),
  UNIQUE (tenant_id, command_id),
  FOREIGN KEY (tenant_id, world_id, branch_timeline_id)
    REFERENCES clockgrove.timelines (tenant_id, world_id, timeline_id),
  FOREIGN KEY (tenant_id, world_id, parent_timeline_id)
    REFERENCES clockgrove.timelines (tenant_id, world_id, timeline_id),
  FOREIGN KEY (tenant_id, authority_decision_id, command_id)
    REFERENCES clockgrove.authority_decisions (tenant_id, authority_decision_id, command_id)
);

ALTER TABLE clockgrove.fork_manifests ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.fork_manifests FORCE ROW LEVEL SECURITY;
CREATE POLICY fork_manifest_reader ON clockgrove.fork_manifests FOR SELECT
  USING (clockgrove.runtime_can_access(tenant_id, privacy_class));
-- The decision's and the branch row's versions were written by this transaction: their xmin is the
-- low 32 bits of the transaction's ID (the fork opens no subtransaction).
CREATE POLICY fork_manifest_writer ON clockgrove.fork_manifests FOR INSERT
  WITH CHECK (
    clockgrove.runtime_can_access(tenant_id, privacy_class)
    AND principal_id = clockgrove.runtime_principal_id()
    AND EXISTS (
      SELECT 1
        FROM clockgrove.authority_decisions AS decision
       WHERE decision.tenant_id = fork_manifests.tenant_id
         AND decision.authority_decision_id = fork_manifests.authority_decision_id
         AND decision.command_id = fork_manifests.command_id
         AND decision.outcome = 'allow'
         AND decision.world_id = fork_manifests.world_id
         AND decision.timeline_id = fork_manifests.parent_timeline_id
         AND coalesce(decision.inputs -> 'grants' ? 'runtime:world-author', false)
         AND decision.xmin::text::bigint = pg_current_xact_id()::text::bigint % 4294967296
    )
    AND EXISTS (
      SELECT 1
        FROM clockgrove.timelines AS branch
       WHERE branch.tenant_id = fork_manifests.tenant_id
         AND branch.world_id = fork_manifests.world_id
         AND branch.timeline_id = fork_manifests.branch_timeline_id
         AND branch.kind = 'branch'
         AND branch.state = 'active'
         AND branch.parent_timeline_id = fork_manifests.parent_timeline_id
         AND branch.xmin::text::bigint = pg_current_xact_id()::text::bigint % 4294967296
    )
    AND EXISTS (
      SELECT 1
        FROM clockgrove.timelines AS parent
       WHERE parent.tenant_id = fork_manifests.tenant_id
         AND parent.world_id = fork_manifests.world_id
         AND parent.timeline_id = fork_manifests.parent_timeline_id
         AND parent.kind = 'live'
    )
  );
REVOKE ALL ON clockgrove.fork_manifests FROM PUBLIC, clockgrove_runtime;
GRANT SELECT, INSERT ON clockgrove.fork_manifests TO clockgrove_runtime;
CREATE TRIGGER fork_manifests_immutable_rows BEFORE UPDATE OR DELETE ON clockgrove.fork_manifests
  FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER fork_manifests_no_truncate BEFORE TRUNCATE ON clockgrove.fork_manifests
  FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

-- Restrictive, so it narrows tenant_isolation: a session inserts a live timeline as before, and a
-- branch only with a parent and an allowing world-author decision this transaction recorded for it.
CREATE POLICY timeline_fork_writer ON clockgrove.timelines AS RESTRICTIVE FOR INSERT
  WITH CHECK (
    kind = 'live'
    OR (
      parent_timeline_id IS NOT NULL
      AND EXISTS (
        SELECT 1
          FROM clockgrove.authority_decisions AS decision
         WHERE decision.tenant_id = timelines.tenant_id
           AND decision.outcome = 'allow'
           AND decision.world_id = timelines.world_id
           AND decision.timeline_id = timelines.parent_timeline_id
           AND coalesce(decision.inputs -> 'grants' ? 'runtime:world-author', false)
           AND decision.xmin::text::bigint = pg_current_xact_id()::text::bigint % 4294967296
      )
    )
  );

CREATE FUNCTION clockgrove.guard_timeline_fork() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.parent_timeline_id IS DISTINCT FROM OLD.parent_timeline_id
    OR (OLD.parent_timeline_id IS NOT NULL AND NEW.kind IS DISTINCT FROM OLD.kind) THEN
    RAISE EXCEPTION 'timeline parent and fork kind are immutable' USING ERRCODE = 'CG006';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.guard_timeline_fork() FROM PUBLIC;
CREATE TRIGGER timelines_guard_fork BEFORE UPDATE ON clockgrove.timelines
  FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_timeline_fork();

-- Definer, so the check at commit sees the manifest whatever read ceiling the session holds then.
CREATE FUNCTION clockgrove.require_fork_manifest() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, clockgrove
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM clockgrove.fork_manifests AS manifest
     WHERE manifest.tenant_id = NEW.tenant_id AND manifest.branch_timeline_id = NEW.timeline_id
  ) THEN
    RAISE EXCEPTION 'branch timeline % has no fork manifest', NEW.timeline_id USING ERRCODE = 'CG027';
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.require_fork_manifest() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER timelines_fork_manifest_required AFTER INSERT ON clockgrove.timelines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.kind = 'branch' AND NEW.parent_timeline_id IS NOT NULL)
  EXECUTE FUNCTION clockgrove.require_fork_manifest();

-- Counted under the session's own tenant scope: the row's insert or update must pass tenant_isolation,
-- which shows every timeline of that tenant.
CREATE FUNCTION clockgrove.limit_branches() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.kind = 'branch' AND OLD.state <> 'archived' THEN
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(
    hashtextextended('clockgrove.branch-limit:' || NEW.tenant_id || '/' || NEW.world_id, 0)
  );
  IF (SELECT count(*) FROM clockgrove.timelines AS timeline
       WHERE timeline.tenant_id = NEW.tenant_id AND timeline.world_id = NEW.world_id
         AND timeline.timeline_id <> NEW.timeline_id
         AND timeline.kind = 'branch' AND timeline.state <> 'archived') >= 8 THEN
    RAISE EXCEPTION 'branch_limit' USING ERRCODE = 'CG026';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.limit_branches() FROM PUBLIC;
CREATE TRIGGER timelines_branch_limit BEFORE INSERT OR UPDATE OF kind, state ON clockgrove.timelines
  FOR EACH ROW WHEN (NEW.kind = 'branch' AND NEW.state <> 'archived')
  EXECUTE FUNCTION clockgrove.limit_branches();

-- A fork's barrier holds each existing perception cursor of the live timeline, so a perception pass
-- that moves a cursor waits for it. The cut's consistency does not rest on this lock: the cut is read
-- in one statement, one snapshot. A partition's first pass (which inserts its cursor) and an episode
-- proposal (which writes no cursor) can still commit cognition during the pause; whatever commits
-- after the snapshot is outside the cut. A row lock needs the UPDATE policies, which 0091 gives only to the world's
-- system principal, so the lock is taken here, as the owner, for a session that can read the cursors
-- (its tenant and a private_cognition ceiling). It locks and returns the partition IDs; it moves none.
CREATE FUNCTION clockgrove.lock_perception_cursors(p_tenant text, p_timeline text)
RETURNS SETOF text
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, clockgrove
AS $$
  SELECT cursor.partition_id
    FROM clockgrove.perception_cursors AS cursor
   WHERE cursor.tenant_id = p_tenant AND cursor.timeline_id = p_timeline
     AND clockgrove.runtime_can_access(cursor.tenant_id, cursor.privacy_class)
   ORDER BY cursor.partition_id
     FOR UPDATE
$$;
REVOKE ALL ON FUNCTION clockgrove.lock_perception_cursors(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.lock_perception_cursors(text, text) TO clockgrove_runtime;
