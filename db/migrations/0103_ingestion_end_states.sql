-- Issue 544, part 2: an ingested source ends. Its requester may order it deleted; a source declaring
-- `refresh = supersede` is superseded by a newer one under the same client key; an `ephemeral`
-- source is retired 30 days after it became available. Each end is a transition of the world's
-- system principal, refused unless that end is due, and a source's artifact is tombstoned once no
-- live request cites it: the store refuses to read it and its bucket object is erased. Request
-- history, events and source hashes stay. artifact_references is not changed (0012: append-only).

-- One deletion order per request, written by the request's own requester. Never changed.
CREATE TABLE clockgrove.ingestion_deletions (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  request_id text NOT NULL,
  principal_id text NOT NULL CHECK (octet_length(principal_id) BETWEEN 1 AND 1024),
  privacy_class text NOT NULL,
  command_id text NOT NULL CHECK (octet_length(command_id) BETWEEN 1 AND 1024),
  authority_decision_id text NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (tenant_id, request_id),
  FOREIGN KEY (tenant_id, request_id) REFERENCES clockgrove.ingestion_requests (tenant_id, request_id),
  FOREIGN KEY (tenant_id, authority_decision_id, command_id)
    REFERENCES clockgrove.authority_decisions (tenant_id, authority_decision_id, command_id)
);

-- One tombstone per ingested artifact whose source ended, written only by
-- tombstone_ingestion_artifact. The store refuses to read a tombstoned artifact, and the ingestion
-- Workflow deletes its bucket object; the artifact's metadata row and content hash stay.
CREATE TABLE clockgrove.artifact_tombstones (
  tenant_id text NOT NULL,
  artifact_id text NOT NULL CHECK (left(artifact_id, 17) = 'ingestion-source:'),
  world_id text NOT NULL,
  privacy_class text NOT NULL,
  request_id text NOT NULL,
  principal_id text NOT NULL,
  tombstoned_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (tenant_id, artifact_id),
  FOREIGN KEY (tenant_id, artifact_id, privacy_class)
    REFERENCES clockgrove.artifact_references (tenant_id, artifact_id, privacy_class),
  FOREIGN KEY (tenant_id, request_id) REFERENCES clockgrove.ingestion_requests (tenant_id, request_id)
);

-- A world's available requests under one client key, for supersession.
CREATE INDEX ingestion_requests_refresh
  ON clockgrove.ingestion_requests (tenant_id, world_id, principal_id, client_request_key)
  WHERE state = 'available';

-- The end due for a request, or NULL: `deleted` when a deletion order names any request citing its
-- artifact (requests of one scope with the same bytes share it); `superseded` when it declared
-- `refresh = supersede` and a newer request of the same principal, scope, targets, class and client
-- key is available; `retired` when it is `ephemeral` and has been available for 30 days (the
-- `ephemeral/` expiry of every environment's `retention.artifactDays`). Reads every row: only
-- definers call it.
CREATE FUNCTION clockgrove.ingestion_due_end(t text, r text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, clockgrove AS $$
  SELECT CASE
    WHEN q.state IN ('artifact_stored', 'available', 'failed') AND q.artifact_id IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM clockgrove.ingestion_deletions AS d
          JOIN clockgrove.ingestion_requests AS o
            ON o.tenant_id = d.tenant_id AND o.request_id = d.request_id
         WHERE d.tenant_id = q.tenant_id AND o.artifact_id = q.artifact_id) THEN 'deleted'
    WHEN q.state = 'available' AND q.refresh = 'supersede' AND EXISTS (
      SELECT 1 FROM clockgrove.ingestion_requests AS n
       WHERE n.tenant_id = q.tenant_id AND n.world_id = q.world_id
         AND n.principal_id = q.principal_id AND n.client_request_key = q.client_request_key
         AND n.state = 'available' AND n.timeline_id = q.timeline_id AND n.space_id = q.space_id
         AND n.target_space_ids = q.target_space_ids AND n.privacy_class = q.privacy_class
         AND (n.created_at, n.request_id) > (q.created_at, q.request_id)) THEN 'superseded'
    WHEN q.state = 'available' AND q.retention = 'ephemeral'
      AND q.updated_at <= statement_timestamp() - interval '30 days' THEN 'retired'
  END
    FROM clockgrove.ingestion_requests AS q
   WHERE q.tenant_id = t AND q.request_id = r
$$;
REVOKE ALL ON FUNCTION clockgrove.ingestion_due_end(text, text) FROM PUBLIC;

-- The end due for a request, asked by its world's system principal under a ceiling holding its class.
CREATE FUNCTION clockgrove.ingestion_end_due(t text, r text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, clockgrove AS $$
  SELECT clockgrove.ingestion_due_end(q.tenant_id, q.request_id)
    FROM clockgrove.ingestion_requests AS q
   WHERE q.tenant_id = t AND q.request_id = r
     AND clockgrove.has_runtime_context(t)
     AND clockgrove.runtime_can_access(t, q.privacy_class)
     AND clockgrove.runtime_principal_id() = 'system:world:' || q.world_id
$$;
REVOKE ALL ON FUNCTION clockgrove.ingestion_end_due(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.ingestion_end_due(text, text) TO clockgrove_runtime;

-- Whether the session's principal may order this request deleted: it is the request's requester,
-- not a system principal, the request is available (or failed after storing its artifact), and the
-- requester still holds a live, committed `runtime:world-ingest` membership of the request's scope,
-- not as an actor.
CREATE FUNCTION clockgrove.ingestion_deletion_admitted(t text, r text, w text, tl text, c text, p text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, clockgrove AS $$
  SELECT coalesce(
    clockgrove.has_runtime_context(t)
    AND p = clockgrove.runtime_principal_id()
    AND left(p, 7) <> 'system:'
    AND EXISTS (
      SELECT 1 FROM clockgrove.ingestion_requests AS q
        JOIN clockgrove.world_memberships AS m
          ON m.tenant_id = q.tenant_id AND m.world_id = q.world_id AND m.timeline_id = q.timeline_id
         AND m.space_id = q.space_id AND m.principal_id = q.principal_id
       WHERE q.tenant_id = t AND q.request_id = r AND q.world_id = w AND q.timeline_id = tl
         AND q.privacy_class = c AND q.principal_id = p
         AND (q.state = 'available' OR (q.state = 'failed' AND q.artifact_id IS NOT NULL))
         AND m.revoked_at IS NULL AND m.committed_at <= statement_timestamp()
         AND 'runtime:world-ingest' = ANY(m.grants) AND NOT ('actor' = ANY(m.roles))),
    false)
$$;
REVOKE ALL ON FUNCTION clockgrove.ingestion_deletion_admitted(text, text, text, text, text, text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.ingestion_deletion_admitted(text, text, text, text, text, text)
  TO clockgrove_runtime;

ALTER TABLE clockgrove.ingestion_deletions ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.ingestion_deletions FORCE ROW LEVEL SECURITY;
CREATE POLICY ingestion_deletion_reader ON clockgrove.ingestion_deletions FOR SELECT
  USING (
    clockgrove.runtime_can_access(tenant_id, privacy_class)
    AND clockgrove.runtime_principal_id() IN (principal_id, 'system:world:' || world_id)
  );
CREATE POLICY ingestion_deletion_requester ON clockgrove.ingestion_deletions FOR INSERT
  WITH CHECK (
    clockgrove.runtime_can_access(tenant_id, privacy_class)
    AND principal_id = clockgrove.runtime_principal_id()
    AND clockgrove.ingestion_deletion_admitted(tenant_id, request_id, world_id, timeline_id,
      privacy_class, principal_id)
    AND EXISTS (
      SELECT 1
        FROM clockgrove.authority_decisions AS decision
       WHERE decision.tenant_id = ingestion_deletions.tenant_id
         AND decision.authority_decision_id = ingestion_deletions.authority_decision_id
         AND decision.command_id = ingestion_deletions.command_id
         AND decision.outcome = 'allow'
         AND decision.world_id = ingestion_deletions.world_id
         AND decision.timeline_id = ingestion_deletions.timeline_id
         AND decision.xmin::text::bigint = pg_current_xact_id()::text::bigint % 4294967296
    )
  );
REVOKE ALL ON clockgrove.ingestion_deletions FROM PUBLIC, clockgrove_runtime;
GRANT SELECT, INSERT ON clockgrove.ingestion_deletions TO clockgrove_runtime;
CREATE TRIGGER ingestion_deletions_immutable_rows BEFORE UPDATE OR DELETE
  ON clockgrove.ingestion_deletions
  FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER ingestion_deletions_immutable_truncate BEFORE TRUNCATE ON clockgrove.ingestion_deletions
  FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

-- Readable by any principal of the tenant whose ceiling holds the class, as the artifact row is, so
-- every reader of the artifact store sees the tombstone. Written only by the definer below.
ALTER TABLE clockgrove.artifact_tombstones ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.artifact_tombstones FORCE ROW LEVEL SECURITY;
CREATE POLICY artifact_tombstone_reader ON clockgrove.artifact_tombstones FOR SELECT
  USING (clockgrove.runtime_can_access(tenant_id, privacy_class));
REVOKE ALL ON clockgrove.artifact_tombstones FROM PUBLIC, clockgrove_runtime;
GRANT SELECT ON clockgrove.artifact_tombstones TO clockgrove_runtime;
CREATE TRIGGER artifact_tombstones_immutable_rows BEFORE UPDATE OR DELETE
  ON clockgrove.artifact_tombstones
  FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER artifact_tombstones_immutable_truncate BEFORE TRUNCATE ON clockgrove.artifact_tombstones
  FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

-- Tombstones an ingested artifact once its sources have ended: `tombstoned` when it is (now or
-- already), `live` when a request in artifact_stored or available still cites it, or none has ended.
-- Only the artifact's world system principal, under a ceiling holding its class, may ask, and only for
-- an `ingestion-source:` artifact. The tombstone names the ended request that cites it.
CREATE FUNCTION clockgrove.tombstone_ingestion_artifact(t text, a text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, clockgrove AS $$
DECLARE
  w text;
  c text;
  ended text;
BEGIN
  SELECT x.world_id, x.privacy_class INTO w, c
    FROM clockgrove.artifact_references AS x WHERE x.tenant_id = t AND x.artifact_id = a;
  IF NOT FOUND OR left(a, 17) <> 'ingestion-source:' OR NOT clockgrove.has_runtime_context(t)
     OR NOT clockgrove.runtime_can_access(t, c)
     OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w THEN
    RAISE EXCEPTION 'artifact tombstone refused' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('clockgrove.artifact-tombstone:' || t || ':' || a, 0));
  IF EXISTS (SELECT 1 FROM clockgrove.artifact_tombstones AS x
              WHERE x.tenant_id = t AND x.artifact_id = a) THEN
    RETURN 'tombstoned';
  END IF;
  IF EXISTS (SELECT 1 FROM clockgrove.ingestion_requests AS q
              WHERE q.tenant_id = t AND q.artifact_id = a
                AND q.state IN ('artifact_stored', 'available')) THEN
    RETURN 'live';
  END IF;
  SELECT q.request_id INTO ended FROM clockgrove.ingestion_requests AS q
   WHERE q.tenant_id = t AND q.artifact_id = a AND q.state IN ('superseded', 'retired', 'deleted')
   ORDER BY q.updated_at DESC, q.request_id LIMIT 1;
  IF ended IS NULL THEN
    RETURN 'live';
  END IF;
  INSERT INTO clockgrove.artifact_tombstones (tenant_id, artifact_id, world_id, privacy_class,
    request_id, principal_id)
  VALUES (t, a, w, c, ended, clockgrove.runtime_principal_id());
  RETURN 'tombstoned';
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.tombstone_ingestion_artifact(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.tombstone_ingestion_artifact(text, text) TO clockgrove_runtime;

-- An event may now leave `failed` (a failed request that stored its artifact is deleted with it).
ALTER TABLE clockgrove.ingestion_events
  DROP CONSTRAINT ingestion_events_from_state_check,
  ADD CONSTRAINT ingestion_events_from_state_check CHECK (from_state IN ('requested',
    'policy_validated', 'artifact_stored', 'available', 'failed'));

-- 0102's guard, with the end edges: a request whose artifact is deleted may be moved to `deleted`
-- from artifact_stored or failed too, and every end must be the one ingestion_due_end names; and a
-- move to artifact_stored may not cite a tombstoned artifact.
CREATE OR REPLACE FUNCTION clockgrove.guard_ingestion_request() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.world_id IS DISTINCT FROM OLD.world_id
    OR NEW.timeline_id IS DISTINCT FROM OLD.timeline_id
    OR NEW.space_id IS DISTINCT FROM OLD.space_id
    OR NEW.partition_id IS DISTINCT FROM OLD.partition_id
    OR NEW.request_id IS DISTINCT FROM OLD.request_id
    OR NEW.principal_id IS DISTINCT FROM OLD.principal_id
    OR NEW.source_sha256 IS DISTINCT FROM OLD.source_sha256
    OR NEW.media_type IS DISTINCT FROM OLD.media_type
    OR NEW.byte_length IS DISTINCT FROM OLD.byte_length
    OR NEW.privacy_class IS DISTINCT FROM OLD.privacy_class
    OR NEW.authority_mode IS DISTINCT FROM OLD.authority_mode
    OR NEW.target_space_ids IS DISTINCT FROM OLD.target_space_ids
    OR NEW.retention IS DISTINCT FROM OLD.retention
    OR NEW.refresh IS DISTINCT FROM OLD.refresh
    OR NEW.client_request_key IS DISTINCT FROM OLD.client_request_key
    OR NEW.request_hash IS DISTINCT FROM OLD.request_hash
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
    OR (OLD.artifact_id IS NOT NULL AND NEW.artifact_id IS DISTINCT FROM OLD.artifact_id)
    OR (NEW.staged_source IS NOT NULL AND NEW.staged_source IS DISTINCT FROM OLD.staged_source) THEN
    RAISE EXCEPTION 'ingestion request identity is immutable' USING ERRCODE = 'CG006';
  END IF;
  IF NOT (
    (OLD.state = 'requested' AND NEW.state IN ('policy_validated', 'rejected', 'failed'))
    OR (OLD.state = 'policy_validated' AND NEW.state IN ('artifact_stored', 'failed'))
    OR (OLD.state = 'artifact_stored' AND NEW.state IN ('available', 'failed', 'deleted'))
    OR (OLD.state = 'available' AND NEW.state IN ('superseded', 'retired', 'deleted'))
    OR (OLD.state = 'failed' AND NEW.state = 'deleted')
  ) THEN
    RAISE EXCEPTION 'ingestion request cannot move from % to %', OLD.state, NEW.state
      USING ERRCODE = 'CG006';
  END IF;
  IF NEW.state = 'policy_validated'
     AND clockgrove.ingestion_policy_refusal(NEW.tenant_id, NEW.request_id) IS NOT NULL THEN
    RAISE EXCEPTION 'ingestion request policy refused' USING ERRCODE = '42501';
  END IF;
  -- A store step reads an artifact for reuse before this move commits, while its request still cites
  -- nothing, so tombstone_ingestion_artifact cannot see it as live. The move takes that function's
  -- lock and refuses a tombstoned artifact: the step retries and stores the next generation. Each
  -- statement of this (volatile) trigger reads afresh, so a tombstone committed while it waited is seen.
  IF NEW.state = 'artifact_stored' AND NEW.artifact_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(
      'clockgrove.artifact-tombstone:' || NEW.tenant_id || ':' || NEW.artifact_id, 0));
    IF EXISTS (SELECT 1 FROM clockgrove.artifact_tombstones AS x
                WHERE x.tenant_id = NEW.tenant_id AND x.artifact_id = NEW.artifact_id) THEN
      RAISE EXCEPTION 'ingestion artifact % is tombstoned', NEW.artifact_id USING ERRCODE = 'CG006';
    END IF;
  END IF;
  IF NEW.state IN ('superseded', 'retired', 'deleted')
     AND clockgrove.ingestion_end_due(NEW.tenant_id, NEW.request_id) IS DISTINCT FROM NEW.state THEN
    RAISE EXCEPTION 'ingestion request end % is not due', NEW.state USING ERRCODE = '42501';
  END IF;
  NEW.updated_at := statement_timestamp();
  RETURN NEW;
END;
$$;

-- 0102's sweep, also picking a request whose end is due and that no step has moved for 15 minutes:
-- a deletion whose run stopped short, a supersession whose newer source's run stopped short, and an
-- ephemeral source whose 30 days have passed (no run is in progress for it).
CREATE FUNCTION clockgrove.ingestion_request_pending(t text, r text, state text, updated timestamptz)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, clockgrove AS $$
  SELECT updated < statement_timestamp() - interval '15 minutes'
     AND (state IN ('requested', 'policy_validated', 'artifact_stored')
       OR (state IN ('available', 'failed') AND clockgrove.ingestion_due_end(t, r) IS NOT NULL))
$$;
REVOKE ALL ON FUNCTION clockgrove.ingestion_request_pending(text, text, text, timestamptz) FROM PUBLIC;

CREATE OR REPLACE FUNCTION clockgrove.open_ingestion_requests(p_limit integer)
RETURNS TABLE (tenant_id text, world_id text, timeline_id text, space_id text, request_id text,
  privacy_class text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH picked AS (
    SELECT c.tenant_id, c.world_id, c.timeline_id, c.space_id, c.request_id, c.privacy_class
      FROM clockgrove.ingestion_requests AS c
      LEFT JOIN clockgrove.ingestion_reconcile_picks AS p
        ON p.tenant_id = c.tenant_id AND p.request_id = c.request_id
     WHERE c.state IN ('requested', 'policy_validated', 'artifact_stored', 'available', 'failed')
       AND clockgrove.ingestion_request_pending(c.tenant_id, c.request_id, c.state, c.updated_at)
     ORDER BY p.attempted_at NULLS FIRST, c.updated_at, c.tenant_id, c.request_id
     LIMIT greatest(p_limit, 0)
       FOR NO KEY UPDATE OF c SKIP LOCKED
  ), stamped AS (
    INSERT INTO clockgrove.ingestion_reconcile_picks AS s (tenant_id, request_id, attempted_at)
    SELECT picked.tenant_id, picked.request_id, statement_timestamp() FROM picked
    ON CONFLICT ON CONSTRAINT ingestion_reconcile_picks_pkey
      DO UPDATE SET attempted_at = excluded.attempted_at
  ), released AS (
    DELETE FROM clockgrove.ingestion_reconcile_picks AS d
     WHERE NOT EXISTS (
       SELECT 1 FROM clockgrove.ingestion_requests AS o
        WHERE o.tenant_id = d.tenant_id AND o.request_id = d.request_id
          AND (o.state IN ('requested', 'policy_validated', 'artifact_stored')
            OR (o.state IN ('available', 'failed')
              AND clockgrove.ingestion_due_end(o.tenant_id, o.request_id) IS NOT NULL)))
  )
  SELECT picked.tenant_id, picked.world_id, picked.timeline_id, picked.space_id, picked.request_id,
         picked.privacy_class
    FROM picked
$$;
