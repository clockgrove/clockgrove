-- Issue 544: sources are ingested under a declared authority. A world member holding
-- `runtime:world-ingest` records a request with its source bytes; the world's own system principal
-- then validates it against the requester's live memberships, stores the bytes as an artifact and
-- makes it available. Every write names its principal and cites an allowing authority decision this
-- same transaction recorded (the 0094 binding), and every state the request enters is one immutable
-- event. The requester's grants are read here, at validation, so application code cannot validate a
-- request the requester's memberships do not cover. Ingestion writes no world event.

-- Target spaces: 1..16 distinct, non-empty ids.
CREATE FUNCTION clockgrove.ingestion_target_spaces_valid(spaces text[]) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT array_ndims(spaces) = 1
     AND cardinality(spaces) BETWEEN 1 AND 16
     AND array_position(spaces, NULL) IS NULL
     AND (SELECT count(DISTINCT s) = count(*) AND bool_and(octet_length(s) BETWEEN 1 AND 1024)
            FROM unnest(spaces) AS s)
$$;
REVOKE ALL ON FUNCTION clockgrove.ingestion_target_spaces_valid(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.ingestion_target_spaces_valid(text[]) TO clockgrove_runtime;

-- One row per request, moved in place along the lifecycle. Requests are never deleted: terminal rows
-- are the world's ingestion history. The source bytes are staged on the row until the artifact holds
-- them, then cleared.
CREATE TABLE clockgrove.ingestion_requests (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  space_id text NOT NULL,
  partition_id text NOT NULL,
  request_id text NOT NULL CHECK (request_id ~ '^ingestion:[0-9a-f]{64}$'),
  principal_id text NOT NULL CHECK (octet_length(principal_id) BETWEEN 1 AND 1024),
  source_sha256 text NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
  media_type text NOT NULL CHECK (media_type IN ('text/plain', 'text/markdown', 'application/pdf')),
  byte_length integer NOT NULL CHECK (byte_length BETWEEN 1 AND 20971520),
  -- Never public_scene: the artifact store keeps that class unencrypted, and a source is sealed.
  privacy_class text NOT NULL
    CHECK (privacy_class IN ('private_cognition', 'conversation', 'operator_evidence')),
  authority_mode text NOT NULL CHECK (authority_mode IN ('unverified-artifact', 'participant-testimony',
    'actor-directed-message', 'creator-reference', 'trusted-external-observation')),
  target_space_ids text[] NOT NULL CHECK (clockgrove.ingestion_target_spaces_valid(target_space_ids)),
  retention text NOT NULL CHECK (retention IN ('durable', 'ephemeral')),
  refresh text NOT NULL CHECK (refresh IN ('none', 'supersede')),
  client_request_key text NOT NULL CHECK (client_request_key ~ '^[A-Za-z0-9._:-]{1,128}$'),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  state text NOT NULL CHECK (state IN ('requested', 'policy_validated', 'artifact_stored', 'available',
    'rejected', 'failed', 'superseded', 'retired', 'deleted')),
  failed_step text CHECK (failed_step IN ('policy', 'store', 'publish')),
  rejection_reason text CHECK (rejection_reason IN ('ingest_grant_not_held', 'privacy_class_not_granted',
    'authority_mode_not_granted', 'target_scope_not_readable', 'world_source_limit_reached')),
  artifact_id text,
  staged_source bytea,
  command_id text NOT NULL CHECK (octet_length(command_id) BETWEEN 1 AND 1024),
  authority_decision_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (tenant_id, request_id),
  CONSTRAINT ingestion_requests_failed_step CHECK ((state = 'failed') = (failed_step IS NOT NULL)),
  CONSTRAINT ingestion_requests_rejection_reason
    CHECK ((state = 'rejected') = (rejection_reason IS NOT NULL)),
  -- A request failed in storing may or may not have named its artifact.
  CONSTRAINT ingestion_requests_artifact CHECK (CASE
    WHEN state IN ('requested', 'policy_validated', 'rejected') THEN artifact_id IS NULL
    WHEN state = 'failed' THEN true
    ELSE artifact_id IS NOT NULL END),
  CONSTRAINT ingestion_requests_staged_source CHECK (
    (staged_source IS NOT NULL) = (state IN ('requested', 'policy_validated'))
    AND (staged_source IS NULL OR (
      octet_length(staged_source) = byte_length
      AND encode(sha256(staged_source), 'hex') = source_sha256))),
  FOREIGN KEY (tenant_id, world_id, timeline_id, partition_id, space_id)
    REFERENCES clockgrove.timeline_partitions (tenant_id, world_id, timeline_id, partition_id, space_id),
  FOREIGN KEY (tenant_id, artifact_id, privacy_class)
    REFERENCES clockgrove.artifact_references (tenant_id, artifact_id, privacy_class),
  FOREIGN KEY (tenant_id, authority_decision_id, command_id)
    REFERENCES clockgrove.authority_decisions (tenant_id, authority_decision_id, command_id)
);

-- The world's open and live requests, counted against its limit.
CREATE INDEX ingestion_requests_live ON clockgrove.ingestion_requests (tenant_id, world_id)
  WHERE state IN ('requested', 'policy_validated', 'artifact_stored', 'available');

-- The requests citing an artifact. Requests of different principals in one scope share an artifact
-- when their bytes match, so deleting a source (part 2) tombstones the
-- artifact and moves every live request found here to `deleted`, keeping each one's history and hash.
CREATE INDEX ingestion_requests_artifact ON clockgrove.ingestion_requests (tenant_id, artifact_id)
  WHERE artifact_id IS NOT NULL;

-- Requests no step has moved for a while: candidates for the scheduled restart of their Workflow.
CREATE INDEX ingestion_requests_open
  ON clockgrove.ingestion_requests (updated_at, tenant_id, request_id)
  WHERE state IN ('requested', 'policy_validated', 'artifact_stored');

-- When the scheduled sweep last picked an open request, so its page rotates
-- (open_ingestion_requests). Kept off the request row: a request in requested or policy_validated
-- carries up to 20 MiB of staged bytes, and any update of that row re-checks their length and
-- SHA-256 (ingestion_requests_staged_source), so stamping it each sweep would rehash every stalled
-- source every run. At most one row per request, removed by the sweep once the request has left the
-- open states. Only the sweep (a definer) reads or writes it; the runtime role has no privilege.
CREATE TABLE clockgrove.ingestion_reconcile_picks (
  tenant_id text NOT NULL,
  request_id text NOT NULL,
  attempted_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, request_id),
  FOREIGN KEY (tenant_id, request_id) REFERENCES clockgrove.ingestion_requests (tenant_id, request_id)
);
ALTER TABLE clockgrove.ingestion_reconcile_picks ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.ingestion_reconcile_picks FORCE ROW LEVEL SECURITY;
REVOKE ALL ON clockgrove.ingestion_reconcile_picks FROM PUBLIC, clockgrove_runtime;

-- One row per state a request entered, never changed.
CREATE TABLE clockgrove.ingestion_events (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  request_id text NOT NULL,
  event_id text NOT NULL,
  sequence integer NOT NULL CHECK (sequence >= 1),
  from_state text CHECK (from_state IN ('requested', 'policy_validated', 'artifact_stored', 'available')),
  to_state text NOT NULL CHECK (to_state IN ('requested', 'policy_validated', 'artifact_stored',
    'available', 'rejected', 'failed', 'superseded', 'retired', 'deleted')),
  principal_id text NOT NULL CHECK (octet_length(principal_id) BETWEEN 1 AND 1024),
  command_id text NOT NULL CHECK (octet_length(command_id) BETWEEN 1 AND 1024),
  authority_decision_id text NOT NULL,
  step text CHECK (step IN ('policy', 'store', 'publish')),
  reason text CHECK (reason IN ('ingest_grant_not_held', 'privacy_class_not_granted',
    'authority_mode_not_granted',
    'target_scope_not_readable', 'world_source_limit_reached')),
  privacy_class text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (tenant_id, event_id),
  UNIQUE (tenant_id, request_id, to_state),
  UNIQUE (tenant_id, request_id, sequence),
  CONSTRAINT ingestion_events_event_id CHECK (event_id = request_id || ':' || to_state),
  CONSTRAINT ingestion_events_from_state CHECK ((from_state IS NULL) = (to_state = 'requested')),
  CONSTRAINT ingestion_events_step CHECK ((to_state = 'failed') = (step IS NOT NULL)),
  CONSTRAINT ingestion_events_reason CHECK ((to_state = 'rejected') = (reason IS NOT NULL)),
  FOREIGN KEY (tenant_id, request_id) REFERENCES clockgrove.ingestion_requests (tenant_id, request_id),
  FOREIGN KEY (tenant_id, authority_decision_id, command_id)
    REFERENCES clockgrove.authority_decisions (tenant_id, authority_decision_id, command_id)
);

-- Whether the session's principal may request ingestion in this exact scope: a live membership there
-- holding `runtime:world-ingest`, never an actor's and never a system principal's. The runtime role
-- cannot read world_memberships, so the definer reads it.
CREATE FUNCTION clockgrove.ingestion_requester_admitted(t text, w text, tl text, s text, p text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, clockgrove AS $$
  SELECT coalesce(
    clockgrove.has_runtime_context(t)
    AND p = clockgrove.runtime_principal_id()
    AND left(p, 7) <> 'system:'
    AND EXISTS (
      SELECT 1 FROM clockgrove.world_memberships m
       WHERE m.tenant_id = t AND m.world_id = w AND m.timeline_id = tl AND m.space_id = s
         AND m.principal_id = p AND m.revoked_at IS NULL
         AND m.committed_at <= statement_timestamp()
         AND 'runtime:world-ingest' = ANY(m.grants)
         AND NOT ('actor' = ANY(m.roles))),
    false)
$$;
REVOKE ALL ON FUNCTION clockgrove.ingestion_requester_admitted(text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.ingestion_requester_admitted(text, text, text, text, text)
  TO clockgrove_runtime;

-- Why the request may not be validated, or NULL when it may, from the requester's memberships as they
-- are now (live and committed, as every reader of world_memberships counts them). Only the request's
-- world system principal, under a ceiling holding the request's class, asks. The requester must still
-- hold `runtime:world-ingest` in the request's scope, as at insert, so a grant withdrawn before the
-- policy step (or before a stalled request is restarted) rejects it. A membership's ceiling must be a
-- category array holding the class. The world's live sources
-- are counted under a per-world lock, so two validations cannot both take the last place.
CREATE FUNCTION clockgrove.ingestion_policy_refusal(t text, r text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, clockgrove AS $$
DECLARE
  q clockgrove.ingestion_requests%ROWTYPE;
  m clockgrove.world_memberships%ROWTYPE;
  live bigint;
BEGIN
  SELECT * INTO q FROM clockgrove.ingestion_requests AS x WHERE x.tenant_id = t AND x.request_id = r;
  IF NOT FOUND OR NOT clockgrove.runtime_can_access(t, q.privacy_class)
     OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || q.world_id THEN
    RAISE EXCEPTION 'ingestion policy refused' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO m FROM clockgrove.world_memberships AS x
   WHERE x.tenant_id = t AND x.world_id = q.world_id AND x.timeline_id = q.timeline_id
     AND x.space_id = q.space_id AND x.principal_id = q.principal_id AND x.revoked_at IS NULL
     AND x.committed_at <= statement_timestamp();
  IF NOT FOUND OR NOT ('runtime:world-ingest' = ANY(m.grants)) OR 'actor' = ANY(m.roles) THEN
    RETURN 'ingest_grant_not_held';
  END IF;
  IF jsonb_typeof(m.privacy_ceiling->'allowedCategories') IS DISTINCT FROM 'array'
     OR NOT (m.privacy_ceiling->'allowedCategories' ? q.privacy_class) THEN
    RETURN 'privacy_class_not_granted';
  END IF;
  IF q.authority_mode IN ('creator-reference', 'trusted-external-observation')
     AND NOT ('runtime:world-operate' = ANY(m.grants) AND NOT ('actor' = ANY(m.roles))) THEN
    RETURN 'authority_mode_not_granted';
  END IF;
  IF EXISTS (
    SELECT 1 FROM unnest(q.target_space_ids) AS target(space_id)
     WHERE NOT EXISTS (
       SELECT 1 FROM clockgrove.world_memberships AS x
        WHERE x.tenant_id = t AND x.world_id = q.world_id AND x.timeline_id = q.timeline_id
          AND x.space_id = target.space_id AND x.principal_id = q.principal_id
          AND x.revoked_at IS NULL AND x.committed_at <= statement_timestamp()
          AND jsonb_typeof(x.privacy_ceiling->'allowedCategories') = 'array'
          AND x.privacy_ceiling->'allowedCategories' ? q.privacy_class)
  ) THEN
    RETURN 'target_scope_not_readable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('clockgrove.ingestion:' || t || ':' || q.world_id, 0));
  SELECT count(*) INTO live FROM clockgrove.ingestion_requests AS x
   WHERE x.tenant_id = t AND x.world_id = q.world_id
     AND x.state IN ('policy_validated', 'artifact_stored', 'available');
  IF live >= 1000 THEN
    RETURN 'world_source_limit_reached';
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.ingestion_policy_refusal(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.ingestion_policy_refusal(text, text) TO clockgrove_runtime;

-- Requests whose state has not moved for 15 minutes, least recently picked first, then oldest: the
-- scheduled sweep restarts their Workflows, so a request whose launch was lost or whose run stopped
-- short still reaches a terminal state without another client request. A run in progress is not
-- restarted (the sweep reads its status). Each pick stamps the request's row in
-- ingestion_reconcile_picks, so a request whose restart does not move it rotates behind requests not
-- yet picked, as open_catch_up_operations (0026) does, and a page of stuck requests never starves the
-- rest. The picked request rows are only locked (a row lock writes no new row version, so no CHECK
-- runs and no staged source is read), and picks of requests no longer open are removed.
CREATE FUNCTION clockgrove.open_ingestion_requests(p_limit integer)
RETURNS TABLE (tenant_id text, world_id text, timeline_id text, space_id text, request_id text,
  privacy_class text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH picked AS (
    SELECT c.tenant_id, c.world_id, c.timeline_id, c.space_id, c.request_id, c.privacy_class
      FROM clockgrove.ingestion_requests AS c
      LEFT JOIN clockgrove.ingestion_reconcile_picks AS p
        ON p.tenant_id = c.tenant_id AND p.request_id = c.request_id
     WHERE c.state IN ('requested', 'policy_validated', 'artifact_stored')
       AND c.updated_at < statement_timestamp() - interval '15 minutes'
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
          AND o.state IN ('requested', 'policy_validated', 'artifact_stored'))
  )
  SELECT picked.tenant_id, picked.world_id, picked.timeline_id, picked.space_id, picked.request_id,
         picked.privacy_class
    FROM picked
$$;
REVOKE ALL ON FUNCTION clockgrove.open_ingestion_requests(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.open_ingestion_requests(integer) TO clockgrove_runtime;

-- A request's identity and bytes never change; it moves only along the lifecycle's edges, and into
-- policy_validated only when its policy holds.
CREATE FUNCTION clockgrove.guard_ingestion_request() RETURNS trigger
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
    OR (OLD.state = 'artifact_stored' AND NEW.state IN ('available', 'failed'))
    OR (OLD.state = 'available' AND NEW.state IN ('superseded', 'retired', 'deleted'))
  ) THEN
    RAISE EXCEPTION 'ingestion request cannot move from % to %', OLD.state, NEW.state
      USING ERRCODE = 'CG006';
  END IF;
  IF NEW.state = 'policy_validated'
     AND clockgrove.ingestion_policy_refusal(NEW.tenant_id, NEW.request_id) IS NOT NULL THEN
    RAISE EXCEPTION 'ingestion request policy refused' USING ERRCODE = '42501';
  END IF;
  NEW.updated_at := statement_timestamp();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.guard_ingestion_request() FROM PUBLIC;

-- A world holds at most 1,000 requests that are open or live: a request is counted from its insert,
-- so requests waiting for their Workflow (each staging up to 20 MiB) cannot pile up past the limit
-- while Workflows are slow or down. Counted under the same per-world lock as the policy step's count;
-- the definer counts every row, not only those the requester may read.
CREATE FUNCTION clockgrove.limit_ingestion_requests() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, clockgrove AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(
    hashtextextended('clockgrove.ingestion:' || NEW.tenant_id || ':' || NEW.world_id, 0));
  IF (SELECT count(*) FROM clockgrove.ingestion_requests AS x
       WHERE x.tenant_id = NEW.tenant_id AND x.world_id = NEW.world_id
         AND x.state IN ('requested', 'policy_validated', 'artifact_stored', 'available')) >= 1000 THEN
    RAISE EXCEPTION 'ingestion world source limit reached' USING ERRCODE = 'CG028';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.limit_ingestion_requests() FROM PUBLIC;

CREATE TRIGGER ingestion_requests_limit BEFORE INSERT ON clockgrove.ingestion_requests
  FOR EACH ROW EXECUTE FUNCTION clockgrove.limit_ingestion_requests();
CREATE TRIGGER ingestion_requests_guard BEFORE UPDATE ON clockgrove.ingestion_requests
  FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_ingestion_request();
CREATE TRIGGER ingestion_requests_no_delete BEFORE DELETE ON clockgrove.ingestion_requests
  FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER ingestion_requests_no_truncate BEFORE TRUNCATE ON clockgrove.ingestion_requests
  FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER ingestion_events_immutable_rows BEFORE UPDATE OR DELETE ON clockgrove.ingestion_events
  FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER ingestion_events_immutable_truncate BEFORE TRUNCATE ON clockgrove.ingestion_events
  FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

-- Each write cites an allowing decision of the row's world and timeline whose row version this
-- transaction wrote: its xmin is the low 32 bits of the transaction's ID (the store records the
-- decision outside any subtransaction).
ALTER TABLE clockgrove.ingestion_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.ingestion_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY ingestion_request_reader ON clockgrove.ingestion_requests FOR SELECT
  USING (
    clockgrove.runtime_can_access(tenant_id, privacy_class)
    AND (principal_id = clockgrove.runtime_principal_id()
      OR clockgrove.runtime_principal_id() = 'system:world:' || world_id)
  );
CREATE POLICY ingestion_request_requester ON clockgrove.ingestion_requests FOR INSERT
  WITH CHECK (
    state = 'requested'
    AND clockgrove.runtime_can_access(tenant_id, privacy_class)
    AND principal_id = clockgrove.runtime_principal_id()
    AND clockgrove.ingestion_requester_admitted(tenant_id, world_id, timeline_id, space_id, principal_id)
    AND EXISTS (
      SELECT 1
        FROM clockgrove.authority_decisions AS decision
       WHERE decision.tenant_id = ingestion_requests.tenant_id
         AND decision.authority_decision_id = ingestion_requests.authority_decision_id
         AND decision.command_id = ingestion_requests.command_id
         AND decision.outcome = 'allow'
         AND decision.world_id = ingestion_requests.world_id
         AND decision.timeline_id = ingestion_requests.timeline_id
         AND decision.xmin::text::bigint = pg_current_xact_id()::text::bigint % 4294967296
    )
  );
CREATE POLICY ingestion_request_mover ON clockgrove.ingestion_requests FOR UPDATE
  USING (
    clockgrove.runtime_can_access(tenant_id, privacy_class)
    AND clockgrove.runtime_principal_id() = 'system:world:' || world_id
  )
  WITH CHECK (
    clockgrove.runtime_can_access(tenant_id, privacy_class)
    AND clockgrove.runtime_principal_id() = 'system:world:' || world_id
    AND EXISTS (
      SELECT 1
        FROM clockgrove.authority_decisions AS decision
       WHERE decision.tenant_id = ingestion_requests.tenant_id
         AND decision.authority_decision_id = ingestion_requests.authority_decision_id
         AND decision.command_id = ingestion_requests.command_id
         AND decision.outcome = 'allow'
         AND decision.world_id = ingestion_requests.world_id
         AND decision.timeline_id = ingestion_requests.timeline_id
         AND decision.xmin::text::bigint = pg_current_xact_id()::text::bigint % 4294967296
    )
  );
REVOKE ALL ON clockgrove.ingestion_requests FROM PUBLIC, clockgrove_runtime;
GRANT SELECT, INSERT, UPDATE ON clockgrove.ingestion_requests TO clockgrove_runtime;

-- Whether the request's event `seq - 1` entered `prior_state`, answered only to the request's
-- requester or its world's system principal. A policy cannot read its own table, so the definer reads.
CREATE FUNCTION clockgrove.ingestion_event_follows(t text, r text, seq integer, prior_state text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, clockgrove AS $$
  SELECT coalesce(clockgrove.has_runtime_context(t) AND EXISTS (
    SELECT 1
      FROM clockgrove.ingestion_events AS previous
      JOIN clockgrove.ingestion_requests AS request
        ON request.tenant_id = previous.tenant_id AND request.request_id = previous.request_id
     WHERE previous.tenant_id = t AND previous.request_id = r
       AND previous.sequence = seq - 1 AND previous.to_state = prior_state
       AND clockgrove.runtime_principal_id() IN (request.principal_id, 'system:world:' || request.world_id)),
    false)
$$;
REVOKE ALL ON FUNCTION clockgrove.ingestion_event_follows(text, text, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.ingestion_event_follows(text, text, integer, text)
  TO clockgrove_runtime;

-- An event is visible to the request's requester and its world's system principal. It records the
-- state its request row now holds, written by the same command: `requested` by the requester, every
-- later state by the world's system principal, each following the request's previous event.
ALTER TABLE clockgrove.ingestion_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.ingestion_events FORCE ROW LEVEL SECURITY;
CREATE POLICY ingestion_event_reader ON clockgrove.ingestion_events FOR SELECT
  USING (
    clockgrove.runtime_can_access(tenant_id, privacy_class)
    AND (clockgrove.runtime_principal_id() = 'system:world:' || world_id
      OR EXISTS (
        SELECT 1 FROM clockgrove.ingestion_requests AS request
         WHERE request.tenant_id = ingestion_events.tenant_id
           AND request.request_id = ingestion_events.request_id
           AND request.principal_id = clockgrove.runtime_principal_id()))
  );
CREATE POLICY ingestion_event_writer ON clockgrove.ingestion_events FOR INSERT
  WITH CHECK (
    clockgrove.runtime_can_access(tenant_id, privacy_class)
    AND principal_id = clockgrove.runtime_principal_id()
    AND EXISTS (
      SELECT 1
        FROM clockgrove.authority_decisions AS decision
       WHERE decision.tenant_id = ingestion_events.tenant_id
         AND decision.authority_decision_id = ingestion_events.authority_decision_id
         AND decision.command_id = ingestion_events.command_id
         AND decision.outcome = 'allow'
         AND decision.world_id = ingestion_events.world_id
         AND decision.timeline_id = ingestion_events.timeline_id
         AND decision.xmin::text::bigint = pg_current_xact_id()::text::bigint % 4294967296
    )
    AND EXISTS (
      SELECT 1 FROM clockgrove.ingestion_requests AS request
       WHERE request.tenant_id = ingestion_events.tenant_id
         AND request.request_id = ingestion_events.request_id
         AND request.world_id = ingestion_events.world_id
         AND request.timeline_id = ingestion_events.timeline_id
         AND request.privacy_class = ingestion_events.privacy_class
         AND request.state = ingestion_events.to_state
         AND request.command_id = ingestion_events.command_id
         AND request.authority_decision_id = ingestion_events.authority_decision_id
         AND request.failed_step IS NOT DISTINCT FROM ingestion_events.step
         AND request.rejection_reason IS NOT DISTINCT FROM ingestion_events.reason
         AND ingestion_events.principal_id = CASE ingestion_events.to_state
           WHEN 'requested' THEN request.principal_id
           ELSE 'system:world:' || request.world_id END
    )
    AND CASE WHEN to_state = 'requested' THEN sequence = 1
      ELSE clockgrove.ingestion_event_follows(tenant_id, request_id, sequence, from_state)
      END
  );
REVOKE ALL ON clockgrove.ingestion_events FROM PUBLIC, clockgrove_runtime;
GRANT SELECT, INSERT ON clockgrove.ingestion_events TO clockgrove_runtime;

-- A caller refused the ingest grant is audited as its own subject, as the inspector's routes are.
ALTER TABLE clockgrove.inspector_accesses
  DROP CONSTRAINT inspector_accesses_subject_check,
  ADD CONSTRAINT inspector_accesses_subject_check CHECK (
    subject IN (
      'causal-chain', 'runtime-state', 'event', 'scheduled-action', 'client-view', 'agent-runs',
      'context-manifest', 'actor-documents', 'usage-events', 'actor-mute', 'journal',
      'usage-webhook', 'usage-budget', 'usage-admission-hook', 'world-mode', 'world-offer',
      'world-graph', 'decision-cognition', 'ingestion'
    )
  );
