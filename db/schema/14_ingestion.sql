-- Context ingestion and context manifests.
-- An earlier area's constraint, trigger or policy that needs an object of this area follows it here.

SET check_function_bodies = false;
SELECT pg_catalog.set_config('search_path', '', false);

CREATE FUNCTION clockgrove.guard_ingestion_request() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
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
    OR NEW.target_world IS DISTINCT FROM OLD.target_world
    OR NEW.retention IS DISTINCT FROM OLD.retention
    OR NEW.refresh IS DISTINCT FROM OLD.refresh
    OR NEW.client_request_key IS DISTINCT FROM OLD.client_request_key
    OR NEW.request_hash IS DISTINCT FROM OLD.request_hash
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
    OR (OLD.artifact_id IS NOT NULL AND NEW.artifact_id IS DISTINCT FROM OLD.artifact_id)
    OR (NEW.staged_source IS NOT NULL AND NEW.staged_source IS DISTINCT FROM OLD.staged_source)
    OR (OLD.extractor IS NOT NULL
        AND (NEW.extractor, NEW.extractor_version, NEW.extractable_characters)
          IS DISTINCT FROM (OLD.extractor, OLD.extractor_version, OLD.extractable_characters))
    OR (OLD.extractor IS NULL AND NEW.extractor IS NOT NULL AND NEW.state <> 'extracted')
    OR (NEW.transcript IS DISTINCT FROM OLD.transcript AND NOT (
      (OLD.transcript IS NULL AND NEW.state = 'extracted')
      OR (NEW.transcript IS NULL AND NEW.state IN ('superseded', 'retired', 'deleted'))))
    OR (NEW.observation IS DISTINCT FROM OLD.observation
        AND (OLD.observation IS NOT NULL OR NEW.state <> 'observation_recorded'))
    OR (NEW.observation_interpretation IS DISTINCT FROM OLD.observation_interpretation
        AND (OLD.observation_interpretation IS NOT NULL OR OLD.state <> 'observation_recorded'
             OR NEW.state <> 'available')) THEN
    RAISE EXCEPTION 'ingestion request identity is immutable' USING ERRCODE = 'CG006';
  END IF;
  IF NOT (
    (OLD.state = 'requested' AND NEW.state IN ('policy_validated', 'rejected', 'failed'))
    OR (OLD.state = 'policy_validated' AND NEW.state IN ('artifact_stored', 'failed'))
    OR (OLD.state = 'artifact_stored' AND NEW.state IN ('extracted', 'failed', 'deleted'))
    OR (OLD.state = 'extracted' AND NEW.state IN ('chunked', 'failed', 'deleted'))
    OR (OLD.state = 'chunked' AND NEW.state IN ('indexed', 'failed', 'deleted'))
    OR (OLD.state = 'indexed' AND NEW.state IN ('coverage_verified', 'failed', 'deleted'))
    OR (OLD.state = 'coverage_verified' AND (
          NEW.state IN ('failed', 'deleted')
          OR (NEW.state = 'observation_recorded' AND OLD.authority_mode = 'trusted-external-observation')
          OR (NEW.state = 'available' AND OLD.authority_mode <> 'trusted-external-observation')))
    OR (OLD.state = 'observation_recorded' AND NEW.state = 'available')
    OR (OLD.state = 'available' AND NEW.state IN ('superseded', 'retired', 'deleted'))
    OR (OLD.state = 'failed' AND NEW.state = 'deleted')
  ) THEN
    RAISE EXCEPTION 'ingestion request cannot move from % to %', OLD.state, NEW.state
      USING ERRCODE = 'CG006';
  END IF;
  -- Recording commits the provenance of the pending proposal. If deletion was already ordered,
  -- let settling delete the source before the observation can start publication.
  IF NEW.state = 'observation_recorded'
     AND clockgrove.ingestion_end_due(OLD.tenant_id, OLD.request_id) = 'deleted' THEN
    RAISE EXCEPTION 'ingestion observation source is due for deletion' USING ERRCODE = 'CG006';
  END IF;
  IF NEW.state = 'available' AND OLD.state = 'observation_recorded'
     AND NEW.observation_interpretation IS NULL THEN
    RAISE EXCEPTION 'ingestion observation interpretation is missing' USING ERRCODE = 'CG006';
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
  -- Coverage is decided here from the chunk rows, whatever the writer claims: verified only at the
  -- floor (issue decision, #545), failed for coverage only below it.
  IF NEW.state = 'indexed'
     AND NOT clockgrove.ingestion_index_complete(NEW.tenant_id, NEW.request_id) THEN
    RAISE EXCEPTION 'ingestion request index is incomplete' USING ERRCODE = '42501';
  END IF;
  IF NEW.state = 'coverage_verified'
     AND NOT clockgrove.ingestion_coverage_met(NEW.tenant_id, NEW.request_id) THEN
    RAISE EXCEPTION 'ingestion request coverage is below the floor' USING ERRCODE = '42501';
  END IF;
  IF NEW.failure_reason = 'coverage'
     AND (OLD.state <> 'indexed' OR clockgrove.ingestion_coverage_met(NEW.tenant_id, NEW.request_id)) THEN
    RAISE EXCEPTION 'ingestion request coverage is not short' USING ERRCODE = '42501';
  END IF;
  IF NEW.state IN ('superseded', 'retired', 'deleted')
     AND clockgrove.ingestion_end_due(NEW.tenant_id, NEW.request_id) IS DISTINCT FROM NEW.state THEN
    RAISE EXCEPTION 'ingestion request end % is not due', NEW.state USING ERRCODE = '42501';
  END IF;
  NEW.updated_at := statement_timestamp();
  RETURN NEW;
END;
$$;

-- Version 1 is the lexical representation used by INGESTION_INDEX_VERSION. Check every chunk
-- independently; an empty extraction has no index rows to wait for.
CREATE FUNCTION clockgrove.ingestion_index_complete(t text, r text) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM clockgrove.ingestion_chunks c
     WHERE c.tenant_id = t AND c.request_id = r AND NOT EXISTS (
       SELECT 1 FROM clockgrove.cognitive_search i
        WHERE i.tenant_id = t AND i.source_kind = 'source' AND i.source_id = r
          AND i.chunk_ordinal = c.ordinal AND i.revision = 1 AND i.source_hash = c.content_sha256))
$$;

CREATE FUNCTION clockgrove.ingestion_source_search_readable(
  t text, w text, tl text, r text, c text, s text
) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT clockgrove.runtime_can_access(t, c) AND EXISTS (
    SELECT 1 FROM clockgrove.ingestion_requests q
     WHERE q.tenant_id = t AND q.world_id = w AND q.timeline_id = tl
       AND q.request_id = r AND q.privacy_class = c
       AND ((s IS NULL AND clockgrove.runtime_principal_id() = 'system:world:' || w)
         OR (q.state = 'available' AND EXISTS (
           SELECT 1 FROM clockgrove.world_memberships m
            WHERE m.tenant_id = t AND m.world_id = w AND m.timeline_id = tl
              AND m.principal_id = clockgrove.runtime_principal_id()
              AND (q.target_world OR m.space_id = ANY(q.target_space_ids))
              AND (s IS NULL OR m.space_id = s)
              AND clockgrove.membership_in_force(m)
              AND jsonb_typeof(m.privacy_ceiling->'allowedCategories') = 'array'
              AND m.privacy_ceiling->'allowedCategories' ? c))))
$$;

-- Source search is separate from actor-owned turn retrieval. Rank only the authorized matches.
CREATE FUNCTION clockgrove.source_search_candidates(t text, w text, tl text, s text, q text)
    RETURNS TABLE (request_id text, ordinal integer, index_version integer, content text,
                   content_sha256 text, rank integer)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  WITH matches AS MATERIALIZED (
    SELECT i.source_id, i.chunk_ordinal, i.revision, i.content, i.source_hash, i.search_vector
      FROM clockgrove.cognitive_search i
     WHERE i.tenant_id = t AND i.world_id = w AND i.timeline_id = tl
       AND i.source_kind = 'source' AND s IS NOT NULL
       AND (i.target_world OR s = ANY(i.target_space_ids))
       AND clockgrove.ingestion_source_search_readable(t, w, tl, i.source_id, i.privacy_class, s)
       AND i.search_vector @@ clockgrove.actor_memory_query(q)
  )
  SELECT source_id, chunk_ordinal, revision, content, source_hash,
         round(ts_rank(search_vector, clockgrove.actor_memory_query(q)) * 1000000)::integer AS rank
    FROM matches ORDER BY rank DESC, source_id, chunk_ordinal LIMIT 20
$$;

-- Whether the request's chunks cover the policy's floor of its extractable characters: 0.95 (issue
-- decision, #545; INGESTION_COVERAGE_FLOOR). A source with none is covered vacuously.
CREATE FUNCTION clockgrove.ingestion_coverage_met(t text, r text) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT coalesce((
    SELECT q.extractable_characters = 0
        OR (SELECT coalesce(sum(c.characters), 0) FROM clockgrove.ingestion_chunks AS c
             WHERE c.tenant_id = q.tenant_id AND c.request_id = q.request_id)
           >= 0.95 * q.extractable_characters
      FROM clockgrove.ingestion_requests AS q
     WHERE q.tenant_id = t AND q.request_id = r AND q.extractable_characters IS NOT NULL), false)
$$;

CREATE FUNCTION clockgrove.ingestion_deletion_admitted(t text, r text, w text, tl text, c text, p text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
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
         AND clockgrove.membership_in_force(m)
         AND 'runtime:world-ingest' = ANY(m.grants) AND NOT ('actor' = ANY(m.roles))),
    false)
$$;

CREATE FUNCTION clockgrove.ingestion_due_end(t text, r text) RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT CASE
    WHEN q.state IN ('artifact_stored', 'extracted', 'chunked', 'indexed', 'coverage_verified', 'available', 'failed')
      AND q.artifact_id IS NOT NULL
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
         AND n.target_space_ids = q.target_space_ids AND n.target_world = q.target_world AND n.privacy_class = q.privacy_class
         AND (n.created_at, n.request_id) > (q.created_at, q.request_id)) THEN 'superseded'
    WHEN q.state = 'available' AND q.retention = 'ephemeral'
      AND q.updated_at <= statement_timestamp() - interval '30 days' THEN 'retired'
  END
    FROM clockgrove.ingestion_requests AS q
   WHERE q.tenant_id = t AND q.request_id = r
$$;

CREATE FUNCTION clockgrove.ingestion_end_due(t text, r text) RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT clockgrove.ingestion_due_end(q.tenant_id, q.request_id)
    FROM clockgrove.ingestion_requests AS q
   WHERE q.tenant_id = t AND q.request_id = r
     AND clockgrove.has_runtime_context(t)
     AND clockgrove.runtime_can_access(t, q.privacy_class)
     AND clockgrove.runtime_principal_id() = 'system:world:' || q.world_id
$$;

CREATE FUNCTION clockgrove.ingestion_event_follows(t text, r text, seq integer, prior_state text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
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

CREATE FUNCTION clockgrove.ingestion_policy_refusal(t text, r text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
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
     AND x.space_id = q.space_id AND x.principal_id = q.principal_id AND clockgrove.membership_in_force(x);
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
    SELECT 1 FROM (
      SELECT unnest(q.target_space_ids) AS space_id WHERE NOT q.target_world
      UNION
      SELECT p.space_id FROM clockgrove.timeline_partitions p
       WHERE q.target_world AND p.tenant_id = t AND p.world_id = q.world_id
         AND p.timeline_id = q.timeline_id
    ) AS target
     WHERE NOT EXISTS (
       SELECT 1 FROM clockgrove.world_memberships AS x
        WHERE x.tenant_id = t AND x.world_id = q.world_id AND x.timeline_id = q.timeline_id
          AND x.space_id = target.space_id AND x.principal_id = q.principal_id
          AND clockgrove.membership_in_force(x)
          AND jsonb_typeof(x.privacy_ceiling->'allowedCategories') = 'array'
          AND x.privacy_ceiling->'allowedCategories' ? q.privacy_class)
  ) THEN
    RETURN 'target_scope_not_readable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('clockgrove.ingestion:' || t || ':' || q.world_id, 0));
  SELECT count(*) INTO live FROM clockgrove.ingestion_requests AS x
   WHERE x.tenant_id = t AND x.world_id = q.world_id
     AND x.state IN ('policy_validated', 'artifact_stored', 'extracted', 'chunked', 'indexed', 'coverage_verified', 'observation_recorded',
                     'available');
  IF live >= 1000 THEN
    RETURN 'world_source_limit_reached';
  END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION clockgrove.ingestion_request_pending(t text, r text, state text, updated timestamp with time zone) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT updated < statement_timestamp() - interval '15 minutes'
     AND (state IN ('requested', 'policy_validated', 'artifact_stored', 'extracted', 'chunked', 'indexed',
                    'coverage_verified', 'observation_recorded')
       OR (state IN ('available', 'failed') AND clockgrove.ingestion_due_end(t, r) IS NOT NULL))
$$;

CREATE FUNCTION clockgrove.ingestion_requester_admitted(t text, w text, tl text, s text, p text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT coalesce(
    clockgrove.has_runtime_context(t)
    AND p = clockgrove.runtime_principal_id()
    AND left(p, 7) <> 'system:'
    AND EXISTS (
      SELECT 1 FROM clockgrove.world_memberships m
       WHERE m.tenant_id = t AND m.world_id = w AND m.timeline_id = tl AND m.space_id = s
         AND m.principal_id = p AND clockgrove.membership_in_force(m)
         AND 'runtime:world-ingest' = ANY(m.grants)
         AND NOT ('actor' = ANY(m.roles))),
    false)
$$;

CREATE FUNCTION clockgrove.ingestion_target_spaces_valid(spaces text[]) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT array_ndims(spaces) = 1
     AND cardinality(spaces) BETWEEN 1 AND 16
     AND array_position(spaces, NULL) IS NULL
     AND (SELECT count(DISTINCT s) = count(*) AND bool_and(octet_length(s) BETWEEN 1 AND 1024)
            FROM unnest(spaces) AS s)
$$;

CREATE FUNCTION clockgrove.limit_ingestion_requests() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(
    hashtextextended('clockgrove.ingestion:' || NEW.tenant_id || ':' || NEW.world_id, 0));
  IF (SELECT count(*) FROM clockgrove.ingestion_requests AS x
       WHERE x.tenant_id = NEW.tenant_id AND x.world_id = NEW.world_id
         AND x.state IN ('requested', 'policy_validated', 'artifact_stored', 'extracted', 'chunked', 'indexed',
                         'coverage_verified', 'observation_recorded', 'available')) >= 1000 THEN
    RAISE EXCEPTION 'ingestion world source limit reached' USING ERRCODE = 'CG030';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION clockgrove.open_ingestion_requests(p_limit integer) RETURNS TABLE(tenant_id text, world_id text, timeline_id text, space_id text, request_id text, privacy_class text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  WITH picked AS (
    SELECT c.tenant_id, c.world_id, c.timeline_id, c.space_id, c.request_id, c.privacy_class
      FROM clockgrove.ingestion_requests AS c
      LEFT JOIN clockgrove.ingestion_reconcile_picks AS p
        ON p.tenant_id = c.tenant_id AND p.request_id = c.request_id
     WHERE c.state IN ('requested', 'policy_validated', 'artifact_stored', 'extracted', 'chunked', 'indexed',
                       'coverage_verified', 'observation_recorded', 'available', 'failed')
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
          AND (o.state IN ('requested', 'policy_validated', 'artifact_stored', 'extracted', 'chunked', 'indexed',
                           'coverage_verified', 'observation_recorded')
            OR (o.state IN ('available', 'failed')
              AND clockgrove.ingestion_due_end(o.tenant_id, o.request_id) IS NOT NULL)))
  )
  SELECT picked.tenant_id, picked.world_id, picked.timeline_id, picked.space_id, picked.request_id,
         picked.privacy_class
    FROM picked
$$;

CREATE FUNCTION clockgrove.tombstone_ingestion_artifact(t text, a text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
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
                AND q.state IN ('artifact_stored', 'extracted', 'chunked', 'indexed', 'coverage_verified', 'observation_recorded',
                                'available')) THEN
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

CREATE TABLE clockgrove.context_manifests (
    tenant_id text NOT NULL,
    run_id text NOT NULL,
    session_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    actor_id text NOT NULL,
    input_message_id text NOT NULL,
    input_revision integer NOT NULL,
    token_budget integer NOT NULL,
    tokens_used integer NOT NULL,
    manifest_hash text NOT NULL,
    entries jsonb NOT NULL,
    privacy_class text DEFAULT 'conversation'::text NOT NULL,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT context_manifests_entries_check CHECK (((jsonb_typeof(entries) = 'array'::text) AND ((jsonb_array_length(entries) >= 1) AND (jsonb_array_length(entries) <= 386)))),
    CONSTRAINT context_manifests_input_revision_check CHECK ((input_revision >= 0)),
    CONSTRAINT context_manifests_manifest_hash_check CHECK ((manifest_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT context_manifests_privacy_class_check CHECK ((privacy_class = 'conversation'::text)),
    CONSTRAINT context_manifests_token_budget_check CHECK ((token_budget > 0)),
    CONSTRAINT context_manifests_tokens_used_check CHECK ((tokens_used >= 0))
);

ALTER TABLE ONLY clockgrove.context_manifests FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.ingestion_deletions (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    request_id text NOT NULL,
    principal_id text NOT NULL,
    privacy_class text NOT NULL,
    command_id text NOT NULL,
    authority_decision_id text NOT NULL,
    requested_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT ingestion_deletions_command_id_check CHECK (((octet_length(command_id) >= 1) AND (octet_length(command_id) <= 1024))),
    CONSTRAINT ingestion_deletions_principal_id_check CHECK (((octet_length(principal_id) >= 1) AND (octet_length(principal_id) <= 1024)))
);

ALTER TABLE ONLY clockgrove.ingestion_deletions FORCE ROW LEVEL SECURITY;

-- A request's chunks (#545): spans of its extracted text, each traced to its source artifact, extractor
-- and version, byte range (into the source bytes, or into a PDF page's extracted UTF-8 text) and own
-- hash. A projection of the source and extractor version, removed when the request fails or ends.
CREATE TABLE clockgrove.ingestion_chunks (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    request_id text NOT NULL,
    ordinal integer NOT NULL,
    artifact_id text NOT NULL,
    source_sha256 text NOT NULL,
    extractor text NOT NULL,
    extractor_version text NOT NULL,
    page integer,
    start_ms integer,
    end_ms integer,
    authority_mode text NOT NULL,
    CONSTRAINT ingestion_chunks_time CHECK ((start_ms IS NULL) = (end_ms IS NULL)
      AND (start_ms IS NULL OR (start_ms >= 0 AND end_ms >= start_ms AND end_ms <= 600000 AND end_ms - start_ms <= 30000))),
    byte_start integer NOT NULL,
    byte_end integer NOT NULL,
    content text NOT NULL,
    content_sha256 text NOT NULL,
    characters integer NOT NULL,
    privacy_class text NOT NULL,
    principal_id text NOT NULL,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT ingestion_chunks_ordinal_check CHECK ((ordinal >= 0)),
    CONSTRAINT ingestion_chunks_page_check CHECK ((page >= 1)),
    CONSTRAINT ingestion_chunks_range CHECK (((byte_start >= 0) AND (byte_end > byte_start) AND ((byte_end - byte_start) = octet_length(content)))),
    CONSTRAINT ingestion_chunks_content_check CHECK ((char_length(content) <= 2000)),
    CONSTRAINT ingestion_chunks_content_sha256 CHECK ((content_sha256 = encode(sha256(convert_to(content, 'UTF8'::name)), 'hex'::text))),
    CONSTRAINT ingestion_chunks_characters_check CHECK (((characters >= 0) AND (characters <= char_length(content))))
);

ALTER TABLE ONLY clockgrove.ingestion_chunks FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.ingestion_events (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    request_id text NOT NULL,
    event_id text NOT NULL,
    sequence integer NOT NULL,
    from_state text,
    to_state text NOT NULL,
    principal_id text NOT NULL,
    command_id text NOT NULL,
    authority_decision_id text NOT NULL,
    step text,
    reason text,
    privacy_class text NOT NULL,
    recorded_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT ingestion_events_command_id_check CHECK (((octet_length(command_id) >= 1) AND (octet_length(command_id) <= 1024))),
    CONSTRAINT ingestion_events_event_id CHECK ((event_id = ((request_id || ':'::text) || to_state))),
    CONSTRAINT ingestion_events_from_state CHECK (((from_state IS NULL) = (to_state = 'requested'::text))),
    CONSTRAINT ingestion_events_from_state_check CHECK ((from_state = ANY (ARRAY['requested'::text, 'policy_validated'::text, 'artifact_stored'::text, 'extracted'::text, 'chunked'::text, 'indexed'::text, 'coverage_verified'::text, 'observation_recorded'::text, 'available'::text, 'failed'::text]))),
    CONSTRAINT ingestion_events_principal_id_check CHECK (((octet_length(principal_id) >= 1) AND (octet_length(principal_id) <= 1024))),
    CONSTRAINT ingestion_events_reason CHECK (
CASE to_state
    WHEN 'rejected'::text THEN ((reason IS NOT NULL) AND (reason = ANY (ARRAY['ingest_grant_not_held'::text, 'privacy_class_not_granted'::text, 'authority_mode_not_granted'::text, 'target_scope_not_readable'::text, 'world_source_limit_reached'::text])))
    WHEN 'failed'::text THEN (reason IS NULL OR (reason = 'coverage' AND step = 'coverage') OR (reason = 'transcription_unavailable' AND step = 'extract'))
    ELSE (reason IS NULL)
END),
    CONSTRAINT ingestion_events_sequence_check CHECK ((sequence >= 1)),
    CONSTRAINT ingestion_events_step CHECK (((to_state = 'failed'::text) = (step IS NOT NULL))),
    CONSTRAINT ingestion_events_step_check CHECK ((step = ANY (ARRAY['policy'::text, 'store'::text, 'extract'::text, 'chunk'::text, 'index'::text, 'coverage'::text, 'observe'::text, 'publish'::text, 'graph-extract'::text]))),
    CONSTRAINT ingestion_events_to_state_check CHECK ((to_state = ANY (ARRAY['requested'::text, 'policy_validated'::text, 'artifact_stored'::text, 'extracted'::text, 'chunked'::text, 'indexed'::text, 'coverage_verified'::text, 'observation_recorded'::text, 'available'::text, 'rejected'::text, 'failed'::text, 'superseded'::text, 'retired'::text, 'deleted'::text])))
);

ALTER TABLE ONLY clockgrove.ingestion_events FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.ingestion_reconcile_picks (
    tenant_id text NOT NULL,
    request_id text NOT NULL,
    attempted_at timestamp with time zone NOT NULL
);

ALTER TABLE ONLY clockgrove.ingestion_reconcile_picks FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.ingestion_requests (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    partition_id text NOT NULL,
    request_id text NOT NULL,
    principal_id text NOT NULL,
    source_sha256 text NOT NULL,
    media_type text NOT NULL,
    byte_length integer NOT NULL,
    privacy_class text NOT NULL,
    authority_mode text NOT NULL,
    target_space_ids text[] NOT NULL,
    target_world boolean DEFAULT false NOT NULL,
    retention text NOT NULL,
    refresh text NOT NULL,
    client_request_key text NOT NULL,
    request_hash text NOT NULL,
    state text NOT NULL,
    failed_step text,
    rejection_reason text,
    artifact_id text,
    staged_source bytea,
    extractor text,
    extractor_version text,
    extractable_characters integer,
    transcript jsonb,
    failure_reason text,
    observation jsonb,
    observation_interpretation jsonb,
    command_id text NOT NULL,
    authority_decision_id text NOT NULL,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT ingestion_requests_artifact CHECK (
CASE
    WHEN (state = ANY (ARRAY['requested'::text, 'policy_validated'::text, 'rejected'::text])) THEN (artifact_id IS NULL)
    WHEN (state = 'failed'::text) THEN true
    ELSE (artifact_id IS NOT NULL)
END),
    CONSTRAINT ingestion_requests_authority_mode_check CHECK ((authority_mode = ANY (ARRAY['unverified-artifact'::text, 'participant-testimony'::text, 'actor-directed-message'::text, 'creator-reference'::text, 'trusted-external-observation'::text]))),
    CONSTRAINT ingestion_requests_byte_length_check CHECK (((byte_length >= 1) AND (byte_length <= 20971520))),
    CONSTRAINT ingestion_requests_client_request_key_check CHECK ((client_request_key ~ '^[A-Za-z0-9._:-]{1,128}$'::text)),
    CONSTRAINT ingestion_requests_command_id_check CHECK (((octet_length(command_id) >= 1) AND (octet_length(command_id) <= 1024))),
    CONSTRAINT ingestion_requests_extraction CHECK (((((extractor IS NULL) = (extractor_version IS NULL)) AND ((extractor IS NULL) = (extractable_characters IS NULL))) AND
CASE
    WHEN (state = ANY (ARRAY['requested'::text, 'policy_validated'::text, 'artifact_stored'::text, 'rejected'::text])) THEN (extractor IS NULL)
    WHEN (state = ANY (ARRAY['failed'::text, 'deleted'::text])) THEN true
    ELSE (extractor IS NOT NULL)
END)),
    CONSTRAINT ingestion_requests_transcript CHECK ((transcript IS NOT NULL) = (media_type IN ('audio/ogg', 'audio/mp4') AND extractor IS NOT NULL AND state NOT IN ('superseded', 'retired', 'deleted')) AND (transcript IS NULL OR (jsonb_typeof(transcript) = 'array' AND octet_length(transcript::text) <= 20971520))),
    CONSTRAINT ingestion_requests_extractor_check CHECK (((octet_length(extractor) >= 1) AND (octet_length(extractor) <= 64) AND (octet_length(extractor_version) >= 1) AND (octet_length(extractor_version) <= 64) AND (extractable_characters >= 0))),
    CONSTRAINT ingestion_requests_failure_reason CHECK (failure_reason IS NULL OR (state = 'failed' AND ((failure_reason = 'coverage' AND failed_step = 'coverage') OR (failure_reason = 'transcription_unavailable' AND failed_step = 'extract' AND media_type IN ('audio/ogg', 'audio/mp4'))))),
    CONSTRAINT ingestion_requests_failed_step CHECK (((state = 'failed'::text) = (failed_step IS NOT NULL))),
    CONSTRAINT ingestion_requests_failed_step_check CHECK ((failed_step = ANY (ARRAY['policy'::text, 'store'::text, 'extract'::text, 'chunk'::text, 'index'::text, 'coverage'::text, 'observe'::text, 'publish'::text, 'graph-extract'::text]))),
    CONSTRAINT ingestion_requests_observation CHECK (
        (state <> 'observation_recorded' OR observation IS NOT NULL)
        AND (observation IS NULL OR
            (authority_mode = 'trusted-external-observation' AND jsonb_typeof(observation) = 'object'
             AND (observation->>'rawArtifactId') IS NOT DISTINCT FROM artifact_id
             AND (observation->>'rawSha256') IS NOT DISTINCT FROM source_sha256))
        AND (observation_interpretation IS NULL OR
            (observation IS NOT NULL AND jsonb_typeof(observation_interpretation) = 'object'
             AND (observation_interpretation->>'observationId') IS NOT DISTINCT FROM (observation->>'observationId')
             AND (observation_interpretation->>'principalId') IS NOT DISTINCT FROM principal_id))
        AND (observation_interpretation IS NULL
             OR ((observation_interpretation->>'status' = 'stale')
                 IS NOT DISTINCT FROM (observation->>'freshness' = 'stale')))),
    CONSTRAINT ingestion_requests_media_type_check CHECK ((media_type = ANY (ARRAY['text/plain'::text, 'text/markdown'::text, 'application/pdf'::text, 'audio/ogg'::text, 'audio/mp4'::text]))),
    CONSTRAINT ingestion_requests_principal_id_check CHECK (((octet_length(principal_id) >= 1) AND (octet_length(principal_id) <= 1024))),
    CONSTRAINT ingestion_requests_privacy_class_check CHECK ((privacy_class = ANY (ARRAY['private_cognition'::text, 'conversation'::text, 'operator_evidence'::text]))),
    CONSTRAINT ingestion_requests_refresh_check CHECK ((refresh = ANY (ARRAY['none'::text, 'supersede'::text]))),
    CONSTRAINT ingestion_requests_rejection_reason CHECK (((state = 'rejected'::text) = (rejection_reason IS NOT NULL))),
    CONSTRAINT ingestion_requests_rejection_reason_check CHECK ((rejection_reason = ANY (ARRAY['ingest_grant_not_held'::text, 'privacy_class_not_granted'::text, 'authority_mode_not_granted'::text, 'target_scope_not_readable'::text, 'world_source_limit_reached'::text]))),
    CONSTRAINT ingestion_requests_request_hash_check CHECK ((request_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT ingestion_requests_request_id_check CHECK ((request_id ~ '^ingestion:[0-9a-f]{64}$'::text)),
    CONSTRAINT ingestion_requests_retention_check CHECK ((retention = ANY (ARRAY['durable'::text, 'ephemeral'::text]))),
    CONSTRAINT ingestion_requests_source_sha256_check CHECK ((source_sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT ingestion_requests_staged_source CHECK ((((staged_source IS NOT NULL) = (state = ANY (ARRAY['requested'::text, 'policy_validated'::text]))) AND ((staged_source IS NULL) OR ((octet_length(staged_source) = byte_length) AND (encode(sha256(staged_source), 'hex'::text) = source_sha256))))),
    CONSTRAINT ingestion_requests_state_check CHECK ((state = ANY (ARRAY['requested'::text, 'policy_validated'::text, 'artifact_stored'::text, 'extracted'::text, 'chunked'::text, 'indexed'::text, 'coverage_verified'::text, 'observation_recorded'::text, 'available'::text, 'rejected'::text, 'failed'::text, 'superseded'::text, 'retired'::text, 'deleted'::text]))),
    CONSTRAINT ingestion_requests_target_space_ids_check CHECK ((target_world AND cardinality(target_space_ids) = 0)
      OR (NOT target_world AND clockgrove.ingestion_target_spaces_valid(target_space_ids)))
);

ALTER TABLE ONLY clockgrove.ingestion_requests FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY clockgrove.context_manifests
    ADD CONSTRAINT context_manifests_pkey PRIMARY KEY (tenant_id, run_id);

ALTER TABLE ONLY clockgrove.ingestion_deletions
    ADD CONSTRAINT ingestion_deletions_pkey PRIMARY KEY (tenant_id, request_id);

ALTER TABLE ONLY clockgrove.ingestion_chunks
    ADD CONSTRAINT ingestion_chunks_pkey PRIMARY KEY (tenant_id, request_id, ordinal);

ALTER TABLE ONLY clockgrove.ingestion_events
    ADD CONSTRAINT ingestion_events_pkey PRIMARY KEY (tenant_id, event_id);

ALTER TABLE ONLY clockgrove.ingestion_events
    ADD CONSTRAINT ingestion_events_tenant_id_request_id_sequence_key UNIQUE (tenant_id, request_id, sequence);

ALTER TABLE ONLY clockgrove.ingestion_events
    ADD CONSTRAINT ingestion_events_tenant_id_request_id_to_state_key UNIQUE (tenant_id, request_id, to_state);

ALTER TABLE ONLY clockgrove.ingestion_reconcile_picks
    ADD CONSTRAINT ingestion_reconcile_picks_pkey PRIMARY KEY (tenant_id, request_id);

ALTER TABLE ONLY clockgrove.ingestion_requests
    ADD CONSTRAINT ingestion_requests_pkey PRIMARY KEY (tenant_id, request_id);

CREATE INDEX ingestion_requests_artifact ON clockgrove.ingestion_requests USING btree (tenant_id, artifact_id) WHERE (artifact_id IS NOT NULL);

CREATE INDEX ingestion_requests_live ON clockgrove.ingestion_requests USING btree (tenant_id, world_id) WHERE (state = ANY (ARRAY['requested'::text, 'policy_validated'::text, 'artifact_stored'::text, 'extracted'::text, 'chunked'::text, 'indexed'::text, 'coverage_verified'::text, 'observation_recorded'::text, 'available'::text]));

CREATE INDEX ingestion_requests_open ON clockgrove.ingestion_requests USING btree (updated_at, tenant_id, request_id) WHERE (state = ANY (ARRAY['requested'::text, 'policy_validated'::text, 'artifact_stored'::text, 'extracted'::text, 'chunked'::text, 'indexed'::text, 'coverage_verified'::text, 'observation_recorded'::text]));

CREATE INDEX ingestion_requests_refresh ON clockgrove.ingestion_requests USING btree (tenant_id, world_id, principal_id, client_request_key) WHERE (state = 'available'::text);

CREATE TRIGGER context_manifests_no_delete BEFORE DELETE ON clockgrove.context_manifests FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER context_manifests_no_truncate BEFORE TRUNCATE ON clockgrove.context_manifests FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER ingestion_deletions_immutable_rows BEFORE DELETE OR UPDATE ON clockgrove.ingestion_deletions FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER ingestion_deletions_immutable_truncate BEFORE TRUNCATE ON clockgrove.ingestion_deletions FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER ingestion_events_immutable_rows BEFORE DELETE OR UPDATE ON clockgrove.ingestion_events FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER ingestion_events_immutable_truncate BEFORE TRUNCATE ON clockgrove.ingestion_events FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER ingestion_requests_guard BEFORE UPDATE ON clockgrove.ingestion_requests FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_ingestion_request();

CREATE TRIGGER ingestion_requests_limit BEFORE INSERT ON clockgrove.ingestion_requests FOR EACH ROW EXECUTE FUNCTION clockgrove.limit_ingestion_requests();

CREATE TRIGGER ingestion_requests_no_delete BEFORE DELETE ON clockgrove.ingestion_requests FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER ingestion_requests_no_truncate BEFORE TRUNCATE ON clockgrove.ingestion_requests FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

ALTER TABLE ONLY clockgrove.artifact_tombstones
    ADD CONSTRAINT artifact_tombstones_tenant_id_request_id_fkey FOREIGN KEY (tenant_id, request_id) REFERENCES clockgrove.ingestion_requests(tenant_id, request_id);

ALTER TABLE ONLY clockgrove.context_manifests
    ADD CONSTRAINT context_manifests_tenant_id_run_id_fkey FOREIGN KEY (tenant_id, run_id) REFERENCES clockgrove.agent_runs(tenant_id, run_id);

ALTER TABLE ONLY clockgrove.ingestion_deletions
    ADD CONSTRAINT ingestion_deletions_tenant_id_authority_decision_id_comman_fkey FOREIGN KEY (tenant_id, authority_decision_id, command_id) REFERENCES clockgrove.authority_decisions(tenant_id, authority_decision_id, command_id);

ALTER TABLE ONLY clockgrove.ingestion_deletions
    ADD CONSTRAINT ingestion_deletions_tenant_id_request_id_fkey FOREIGN KEY (tenant_id, request_id) REFERENCES clockgrove.ingestion_requests(tenant_id, request_id);

ALTER TABLE ONLY clockgrove.ingestion_chunks
    ADD CONSTRAINT ingestion_chunks_tenant_id_request_id_fkey FOREIGN KEY (tenant_id, request_id) REFERENCES clockgrove.ingestion_requests(tenant_id, request_id);

ALTER TABLE ONLY clockgrove.cognitive_search
    ADD CONSTRAINT cognitive_search_ingestion_chunk_fkey FOREIGN KEY (tenant_id, source_id, chunk_ordinal)
    REFERENCES clockgrove.ingestion_chunks(tenant_id, request_id, ordinal) ON DELETE CASCADE;

ALTER TABLE ONLY clockgrove.ingestion_events
    ADD CONSTRAINT ingestion_events_tenant_id_authority_decision_id_command_i_fkey FOREIGN KEY (tenant_id, authority_decision_id, command_id) REFERENCES clockgrove.authority_decisions(tenant_id, authority_decision_id, command_id);

ALTER TABLE ONLY clockgrove.ingestion_events
    ADD CONSTRAINT ingestion_events_tenant_id_request_id_fkey FOREIGN KEY (tenant_id, request_id) REFERENCES clockgrove.ingestion_requests(tenant_id, request_id);

ALTER TABLE ONLY clockgrove.ingestion_reconcile_picks
    ADD CONSTRAINT ingestion_reconcile_picks_tenant_id_request_id_fkey FOREIGN KEY (tenant_id, request_id) REFERENCES clockgrove.ingestion_requests(tenant_id, request_id);

ALTER TABLE ONLY clockgrove.ingestion_requests
    ADD CONSTRAINT ingestion_requests_tenant_id_artifact_id_privacy_class_fkey FOREIGN KEY (tenant_id, artifact_id, privacy_class) REFERENCES clockgrove.artifact_references(tenant_id, artifact_id, privacy_class);

ALTER TABLE ONLY clockgrove.ingestion_requests
    ADD CONSTRAINT ingestion_requests_tenant_id_authority_decision_id_command_fkey FOREIGN KEY (tenant_id, authority_decision_id, command_id) REFERENCES clockgrove.authority_decisions(tenant_id, authority_decision_id, command_id);

ALTER TABLE ONLY clockgrove.ingestion_requests
    ADD CONSTRAINT ingestion_requests_tenant_id_world_id_timeline_id_partitio_fkey FOREIGN KEY (tenant_id, world_id, timeline_id, partition_id, space_id) REFERENCES clockgrove.timeline_partitions(tenant_id, world_id, timeline_id, partition_id, space_id);

ALTER TABLE clockgrove.context_manifests ENABLE ROW LEVEL SECURITY;

-- Chunks are written by the world's system principal for its request in `extracted`, citing the
-- request's artifact, source hash and recorded extractor; read by that principal; removed by it once the
-- request has failed or ended.
CREATE POLICY ingestion_chunk_reader ON clockgrove.ingestion_chunks FOR SELECT USING ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (clockgrove.runtime_principal_id() = ('system:world:'::text || world_id))));

CREATE POLICY ingestion_chunk_remover ON clockgrove.ingestion_chunks FOR DELETE USING ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (clockgrove.runtime_principal_id() = ('system:world:'::text || world_id)) AND (EXISTS ( SELECT 1
   FROM clockgrove.ingestion_requests request
  WHERE ((request.tenant_id = ingestion_chunks.tenant_id) AND (request.request_id = ingestion_chunks.request_id) AND (request.state = ANY (ARRAY['failed'::text, 'superseded'::text, 'retired'::text, 'deleted'::text])))))));

CREATE POLICY ingestion_chunk_writer ON clockgrove.ingestion_chunks FOR INSERT WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND (EXISTS ( SELECT 1
   FROM clockgrove.ingestion_requests request
  WHERE ((request.tenant_id = ingestion_chunks.tenant_id) AND (request.request_id = ingestion_chunks.request_id) AND (request.world_id = ingestion_chunks.world_id) AND (request.timeline_id = ingestion_chunks.timeline_id) AND (request.privacy_class = ingestion_chunks.privacy_class) AND (request.state = 'extracted'::text) AND (request.artifact_id = ingestion_chunks.artifact_id) AND (request.source_sha256 = ingestion_chunks.source_sha256) AND (request.extractor = ingestion_chunks.extractor) AND (request.extractor_version = ingestion_chunks.extractor_version) AND (request.authority_mode = ingestion_chunks.authority_mode) AND ((ingestion_chunks.start_ms IS NOT NULL) = (request.media_type IN ('audio/ogg', 'audio/mp4'))) AND ((ingestion_chunks.page IS NULL) = (request.media_type <> 'application/pdf'::text)))))));

ALTER TABLE clockgrove.ingestion_chunks ENABLE ROW LEVEL SECURITY;

CREATE POLICY cognitive_search_source_reader ON clockgrove.cognitive_search FOR SELECT USING (
  source_kind = 'source' AND clockgrove.ingestion_source_search_readable(
    tenant_id, world_id, timeline_id, source_id, privacy_class, NULL));

CREATE POLICY cognitive_search_source_writer ON clockgrove.cognitive_search FOR INSERT WITH CHECK (
  source_kind = 'source' AND revision = 1 AND clockgrove.runtime_can_access(tenant_id, privacy_class)
  AND principal_id = clockgrove.runtime_principal_id() AND principal_id = 'system:world:' || world_id
  AND EXISTS (
    SELECT 1 FROM clockgrove.ingestion_chunks c JOIN clockgrove.ingestion_requests q
      ON q.tenant_id = c.tenant_id AND q.request_id = c.request_id
     WHERE c.tenant_id = cognitive_search.tenant_id AND c.request_id = cognitive_search.source_id
       AND c.ordinal = cognitive_search.chunk_ordinal AND c.world_id = cognitive_search.world_id
       AND c.timeline_id = cognitive_search.timeline_id AND c.content = cognitive_search.content
       AND c.content_sha256 = cognitive_search.source_hash AND c.privacy_class = cognitive_search.privacy_class
       AND q.target_space_ids = cognitive_search.target_space_ids
       AND q.target_world = cognitive_search.target_world AND q.state = 'chunked'
       AND q.authority_mode = cognitive_search.epistemic
       AND cognitive_search.event_id = c.request_id || ':' || c.ordinal || ':' || c.content_sha256 || ':1'));

CREATE POLICY ingestion_deletion_reader ON clockgrove.ingestion_deletions FOR SELECT USING ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND ((clockgrove.runtime_principal_id() = principal_id) OR (clockgrove.runtime_principal_id() = ('system:world:'::text || world_id)))));

CREATE POLICY ingestion_deletion_requester ON clockgrove.ingestion_deletions FOR INSERT WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND clockgrove.ingestion_deletion_admitted(tenant_id, request_id, world_id, timeline_id, privacy_class, principal_id) AND (EXISTS ( SELECT 1
   FROM clockgrove.authority_decisions decision
  WHERE ((decision.tenant_id = ingestion_deletions.tenant_id) AND (decision.authority_decision_id = ingestion_deletions.authority_decision_id) AND (decision.command_id = ingestion_deletions.command_id) AND (decision.outcome = 'allow'::text) AND (decision.world_id = ingestion_deletions.world_id) AND (decision.timeline_id = ingestion_deletions.timeline_id) AND (((decision.xmin)::text)::bigint = (((pg_current_xact_id())::text)::bigint % '4294967296'::bigint)))))));

ALTER TABLE clockgrove.ingestion_deletions ENABLE ROW LEVEL SECURITY;

CREATE POLICY ingestion_event_reader ON clockgrove.ingestion_events FOR SELECT USING ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND ((clockgrove.runtime_principal_id() = ('system:world:'::text || world_id)) OR (EXISTS ( SELECT 1
   FROM clockgrove.ingestion_requests request
  WHERE ((request.tenant_id = ingestion_events.tenant_id) AND (request.request_id = ingestion_events.request_id) AND (request.principal_id = clockgrove.runtime_principal_id())))))));

CREATE POLICY ingestion_event_writer ON clockgrove.ingestion_events FOR INSERT WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (EXISTS ( SELECT 1
   FROM clockgrove.authority_decisions decision
  WHERE ((decision.tenant_id = ingestion_events.tenant_id) AND (decision.authority_decision_id = ingestion_events.authority_decision_id) AND (decision.command_id = ingestion_events.command_id) AND (decision.outcome = 'allow'::text) AND (decision.world_id = ingestion_events.world_id) AND (decision.timeline_id = ingestion_events.timeline_id) AND (((decision.xmin)::text)::bigint = (((pg_current_xact_id())::text)::bigint % '4294967296'::bigint))))) AND (EXISTS ( SELECT 1
   FROM clockgrove.ingestion_requests request
  WHERE ((request.tenant_id = ingestion_events.tenant_id) AND (request.request_id = ingestion_events.request_id) AND (request.world_id = ingestion_events.world_id) AND (request.timeline_id = ingestion_events.timeline_id) AND (request.privacy_class = ingestion_events.privacy_class) AND (request.state = ingestion_events.to_state) AND (request.command_id = ingestion_events.command_id) AND (request.authority_decision_id = ingestion_events.authority_decision_id) AND (NOT (request.failed_step IS DISTINCT FROM ingestion_events.step)) AND (NOT (COALESCE(request.rejection_reason, request.failure_reason) IS DISTINCT FROM ingestion_events.reason)) AND (ingestion_events.principal_id =
        CASE ingestion_events.to_state
            WHEN 'requested'::text THEN request.principal_id
            ELSE ('system:world:'::text || request.world_id)
        END)))) AND
CASE
    WHEN (to_state = 'requested'::text) THEN (sequence = 1)
    ELSE clockgrove.ingestion_event_follows(tenant_id, request_id, sequence, from_state)
END));

ALTER TABLE clockgrove.ingestion_events ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.ingestion_reconcile_picks ENABLE ROW LEVEL SECURITY;

CREATE POLICY ingestion_request_mover ON clockgrove.ingestion_requests FOR UPDATE USING ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (clockgrove.runtime_principal_id() = ('system:world:'::text || world_id)))) WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (clockgrove.runtime_principal_id() = ('system:world:'::text || world_id)) AND (EXISTS ( SELECT 1
   FROM clockgrove.authority_decisions decision
  WHERE ((decision.tenant_id = ingestion_requests.tenant_id) AND (decision.authority_decision_id = ingestion_requests.authority_decision_id) AND (decision.command_id = ingestion_requests.command_id) AND (decision.outcome = 'allow'::text) AND (decision.world_id = ingestion_requests.world_id) AND (decision.timeline_id = ingestion_requests.timeline_id) AND (((decision.xmin)::text)::bigint = (((pg_current_xact_id())::text)::bigint % '4294967296'::bigint)))))));

CREATE POLICY ingestion_request_reader ON clockgrove.ingestion_requests FOR SELECT USING ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND ((principal_id = clockgrove.runtime_principal_id()) OR (clockgrove.runtime_principal_id() = ('system:world:'::text || world_id)))));

CREATE POLICY ingestion_request_requester ON clockgrove.ingestion_requests FOR INSERT WITH CHECK (((state = 'requested'::text) AND clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND clockgrove.ingestion_requester_admitted(tenant_id, world_id, timeline_id, space_id, principal_id) AND (EXISTS ( SELECT 1
   FROM clockgrove.authority_decisions decision
  WHERE ((decision.tenant_id = ingestion_requests.tenant_id) AND (decision.authority_decision_id = ingestion_requests.authority_decision_id) AND (decision.command_id = ingestion_requests.command_id) AND (decision.outcome = 'allow'::text) AND (decision.world_id = ingestion_requests.world_id) AND (decision.timeline_id = ingestion_requests.timeline_id) AND (((decision.xmin)::text)::bigint = (((pg_current_xact_id())::text)::bigint % '4294967296'::bigint)))))));

ALTER TABLE clockgrove.ingestion_requests ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION clockgrove.manifest_sources_readable(t text,w text,tl text,s text,entries jsonb)
 RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog','clockgrove' AS $$
 SELECT NOT EXISTS (
   SELECT 1 FROM jsonb_array_elements(entries) entry
    WHERE entry->>'source'='source' AND NOT EXISTS (
      SELECT 1 FROM clockgrove.ingestion_requests request
       WHERE request.tenant_id=t AND request.world_id=w AND request.timeline_id=tl
         AND request.request_id=entry->>'sourceId'
         AND request.privacy_class IN ('public_scene','conversation','private_cognition')
         AND (request.target_world OR s=ANY(request.target_space_ids))
         AND clockgrove.ingestion_source_search_readable(t,w,tl,request.request_id,request.privacy_class,s)
    )
    OR entry->>'source'='document' AND NOT EXISTS (
      SELECT 1 FROM clockgrove.actor_documents document
       WHERE document.tenant_id=t AND document.world_id=w AND document.document_id=entry->>'sourceId'
         AND (document.timeline_id=tl OR EXISTS (
           SELECT 1 FROM clockgrove.fork_manifests cut
             CROSS JOIN LATERAL jsonb_to_recordset(cut.manifest->'documentHeads') pin("documentId" text, version integer)
            WHERE (cut.tenant_id,cut.world_id,cut.branch_timeline_id,cut.parent_timeline_id)=(t,w,tl,document.timeline_id)
              AND pin."documentId"=document.document_id AND pin.version=(entry->>'version')::integer))
         AND (document.actor_id IS NOT NULL
              AND (document.timeline_id=tl OR clockgrove.runtime_can_access(t,document.privacy_class)
                OR clockgrove.runtime_actor_participant(t,w,document.timeline_id,document.actor_id))
              AND (document.kind<>'field-guide' OR clockgrove.runtime_principal_id()='system:world:'||w)
              AND (document.kind<>'summary'
                OR clockgrove.runtime_principal_id()='system:world:'||w
                OR clockgrove.summary_reconstruction_state(t,document.document_id,(entry->>'version')::integer)='available')
              OR document.actor_id IS NULL AND clockgrove.scoped_summary_reader(
                t,w,document.timeline_id,document.document_id,(entry->>'version')::integer,tl))
    )
 )
$$;
REVOKE ALL ON FUNCTION clockgrove.manifest_sources_readable(text,text,text,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.manifest_sources_readable(text,text,text,text,jsonb) TO clockgrove_runtime;

CREATE POLICY manifest_reader ON clockgrove.context_manifests FOR SELECT USING (((clockgrove.runtime_can_access(tenant_id, 'operator_evidence'::text) OR (clockgrove.runtime_can_access(tenant_id, privacy_class) AND clockgrove.runtime_conversation_participant(tenant_id, session_id))) AND ((NOT ((entries @> '[{"source": "belief"}]'::jsonb) OR (entries @> '[{"source": "episode"}]'::jsonb))) OR clockgrove.runtime_can_access(tenant_id, 'private_cognition'::text) OR clockgrove.runtime_conversation_participant(tenant_id, session_id))) AND clockgrove.manifest_sources_readable(tenant_id,world_id,timeline_id,space_id,entries));

CREATE POLICY manifest_relationship_reader ON clockgrove.context_manifests AS RESTRICTIVE FOR SELECT
  USING (NOT jsonb_path_exists(entries, '$[*].rank.relationship ? (@ > 0)')
         OR (clockgrove.runtime_can_access(tenant_id, 'private_cognition')
             AND clockgrove.runtime_world_cognition_reader(tenant_id, world_id)));

-- Participant inspection can hydrate only included citations in readable manifests.
CREATE POLICY cognitive_search_manifest_reader ON clockgrove.cognitive_search FOR SELECT USING (
  source_kind IN ('episode','belief') AND clockgrove.runtime_can_access(tenant_id,'operator_evidence')
  AND EXISTS (
    SELECT 1 FROM clockgrove.context_manifests m
    CROSS JOIN LATERAL clockgrove.actor_memory_scope(m.tenant_id,m.session_id,true) scope
    WHERE (m.tenant_id,m.world_id,m.actor_id) =
      (cognitive_search.tenant_id,cognitive_search.world_id,cognitive_search.actor_id)
      AND (scope.world_id,scope.timeline_id,scope.actor_id) = (m.world_id,cognitive_search.timeline_id,m.actor_id)
      AND cognitive_search.actor_sequence <= scope.through_sequence
      AND m.entries @> jsonb_build_array(jsonb_build_object('decision','included',
        'source',cognitive_search.source_kind,'sourceId',cognitive_search.source_id,
        'version',cognitive_search.revision,'sourceHash',cognitive_search.source_hash))
  )
);

CREATE POLICY manifest_writer ON clockgrove.context_manifests FOR INSERT WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND clockgrove.runtime_conversation_participant(tenant_id, session_id)));

REVOKE ALL ON FUNCTION clockgrove.guard_ingestion_request() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.ingestion_coverage_met(t text, r text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.ingestion_coverage_met(t text, r text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.ingestion_index_complete(t text, r text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.ingestion_index_complete(t text, r text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.ingestion_source_search_readable(t text, w text, tl text, r text, c text, s text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.ingestion_source_search_readable(t text, w text, tl text, r text, c text, s text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.source_search_candidates(t text, w text, tl text, s text, q text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.source_search_candidates(t text, w text, tl text, s text, q text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.ingestion_deletion_admitted(t text, r text, w text, tl text, c text, p text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.ingestion_deletion_admitted(t text, r text, w text, tl text, c text, p text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.ingestion_due_end(t text, r text) FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.ingestion_end_due(t text, r text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.ingestion_end_due(t text, r text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.ingestion_event_follows(t text, r text, seq integer, prior_state text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.ingestion_event_follows(t text, r text, seq integer, prior_state text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.ingestion_policy_refusal(t text, r text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.ingestion_policy_refusal(t text, r text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.ingestion_request_pending(t text, r text, state text, updated timestamp with time zone) FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.ingestion_requester_admitted(t text, w text, tl text, s text, p text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.ingestion_requester_admitted(t text, w text, tl text, s text, p text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.ingestion_target_spaces_valid(spaces text[]) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.ingestion_target_spaces_valid(spaces text[]) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.limit_ingestion_requests() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.open_ingestion_requests(p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.open_ingestion_requests(p_limit integer) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.tombstone_ingestion_artifact(t text, a text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.tombstone_ingestion_artifact(t text, a text) TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.context_manifests TO clockgrove_runtime;

GRANT SELECT,INSERT,DELETE ON TABLE clockgrove.ingestion_chunks TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.ingestion_deletions TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.ingestion_events TO clockgrove_runtime;

GRANT SELECT,INSERT,UPDATE ON TABLE clockgrove.ingestion_requests TO clockgrove_runtime;

CREATE FUNCTION clockgrove.turn_source_authorized(t text,sid text) RETURNS boolean
 LANGUAGE sql STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog','clockgrove' AS $$
 SELECT clockgrove.has_runtime_context(t)
   AND clockgrove.runtime_conversation_participant(t,sid)
   AND EXISTS (
     SELECT 1 FROM clockgrove.conversation_sessions session
     JOIN clockgrove.world_memberships membership
       ON membership.tenant_id=session.tenant_id AND membership.world_id=session.world_id
      AND membership.timeline_id=session.timeline_id AND membership.space_id=session.space_id
      AND membership.principal_id=clockgrove.runtime_principal_id()
     WHERE session.tenant_id=t AND session.session_id=sid AND session.state<>'deleted'
       AND clockgrove.membership_in_force(membership)
       AND 'runtime:world-observe'=ANY(membership.grants)
   )
$$;
REVOKE ALL ON FUNCTION clockgrove.turn_source_authorized(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.turn_source_authorized(text,text) TO clockgrove_runtime;

-- The ingested source chunks a turn may read: the same publication and membership authorization
-- as source search, in the allowed scopes.
CREATE FUNCTION clockgrove.turn_source_readable(t text, sid text, allowed_scopes text[] DEFAULT NULL)
 RETURNS SETOF clockgrove.cognitive_search
 LANGUAGE sql STABLE SET search_path TO 'pg_catalog', 'clockgrove' AS $$
 WITH turn AS MATERIALIZED (
   SELECT s.* FROM clockgrove.conversation_sessions s
    WHERE s.tenant_id=t AND s.session_id=sid AND s.state <> 'deleted'
      AND clockgrove.turn_source_authorized(t,sid)
 )
 SELECT i.* FROM turn s JOIN clockgrove.cognitive_search i
   ON i.tenant_id=t AND i.world_id=s.world_id AND i.timeline_id=s.timeline_id
  WHERE i.source_kind='source' AND i.privacy_class IN ('public_scene','conversation','private_cognition')
    AND (allowed_scopes IS NULL OR (CASE WHEN i.target_world THEN 'world' ELSE 'space' END)=ANY(allowed_scopes))
    AND (i.target_world OR s.space_id=ANY(i.target_space_ids))
    AND clockgrove.ingestion_source_search_readable(t,s.world_id,s.timeline_id,i.source_id,i.privacy_class,NULL)
    AND clockgrove.ingestion_source_search_readable(t,s.world_id,s.timeline_id,i.source_id,i.privacy_class,s.space_id)
$$;
REVOKE ALL ON FUNCTION clockgrove.turn_source_readable(text,text,text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.turn_source_readable(text,text,text[]) TO clockgrove_runtime;

-- Turn source candidates rank only the sources the turn may read.
CREATE FUNCTION clockgrove.turn_source_candidates(t text, sid text, q text, allowed_scopes text[] DEFAULT NULL)
 RETURNS TABLE(source_kind text, source_id text, revision integer, chunk_ordinal integer,
               content text, byte_length integer, source_hash text, rank integer,
               relationship integer, scope text)
 LANGUAGE sql STABLE SET search_path TO 'pg_catalog', 'clockgrove' AS $$
 WITH authorized AS MATERIALIZED (
   SELECT * FROM clockgrove.turn_source_readable(t,sid,allowed_scopes)
 ), ranked AS (
   SELECT i.*, round(ts_rank(i.search_vector,clockgrove.actor_memory_query(q))*1000000)::integer AS score,
     CASE WHEN i.target_world THEN 'world' ELSE 'space' END AS candidate_scope
    FROM authorized i WHERE i.search_vector @@ clockgrove.actor_memory_query(q)
 ), bounded AS (
   SELECT ranked.*, row_number() OVER(PARTITION BY candidate_scope ORDER BY score DESC,source_id,chunk_ordinal) AS position
   FROM ranked
 )
 SELECT 'source',source_id,revision,chunk_ordinal,content,byte_length,source_hash,score,0,candidate_scope
 FROM bounded WHERE position<=20
 ORDER BY CASE candidate_scope WHEN 'space' THEN 1 ELSE 2 END,position
$$;
REVOKE ALL ON FUNCTION clockgrove.turn_source_candidates(text,text,text,text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.turn_source_candidates(text,text,text,text[]) TO clockgrove_runtime;

-- Rebuildable candidates, bounded to one query per actor and scope.
CREATE TABLE clockgrove.retrieval_cache (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  actor_id text NOT NULL,
  scope text NOT NULL CHECK (scope IN ('actor','space','world')),
  query_hash text NOT NULL,
  authorization_hash text NOT NULL,
  candidates jsonb NOT NULL CHECK (jsonb_typeof(candidates)='array' AND jsonb_array_length(candidates)<=20),
  expires_at timestamptz NOT NULL,
  principal_id text NOT NULL,
  PRIMARY KEY (tenant_id,world_id,timeline_id,actor_id,scope,query_hash),
  CHECK (principal_id='system:world:'||world_id)
);
ALTER TABLE clockgrove.retrieval_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.retrieval_cache FORCE ROW LEVEL SECURITY;

CREATE FUNCTION clockgrove.invalidate_retrieval_cache() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
DECLARE old_key bigint; new_key bigint;
BEGIN
  -- Eviction must see entries committed by the previous lock holder. A fixed snapshot
  -- cannot do that, even after the advisory lock becomes available.
  IF current_setting('transaction_isolation') IN ('repeatable read','serializable') THEN
    RAISE EXCEPTION 'retrieval source writes need a read committed transaction' USING ERRCODE = '25000';
  END IF;
  IF TG_OP <> 'INSERT' THEN old_key := hashtextextended(OLD.tenant_id||':'||OLD.world_id,740); END IF;
  IF TG_OP <> 'DELETE' THEN new_key := hashtextextended(NEW.tenant_id||':'||NEW.world_id,740); END IF;
  -- LEAST ignores the absent side of an insert or delete. A move locks both worlds in
  -- the same order in either direction, before evicting either world's entries.
  PERFORM pg_advisory_xact_lock(least(old_key,new_key));
  IF old_key <> new_key THEN PERFORM pg_advisory_xact_lock(greatest(old_key,new_key)); END IF;
  -- World eviction includes empty results and changed publication/authorization targets.
  IF TG_OP <> 'INSERT' THEN
    DELETE FROM clockgrove.retrieval_cache WHERE tenant_id=OLD.tenant_id
      AND world_id=OLD.world_id;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    DELETE FROM clockgrove.retrieval_cache WHERE tenant_id=NEW.tenant_id
      AND world_id=NEW.world_id;
  END IF;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION clockgrove.invalidate_retrieval_cache() FROM PUBLIC;
CREATE TRIGGER retrieval_index_invalidation AFTER INSERT OR UPDATE OR DELETE ON clockgrove.cognitive_search
 FOR EACH ROW EXECUTE FUNCTION clockgrove.invalidate_retrieval_cache();
CREATE TRIGGER retrieval_source_invalidation AFTER INSERT OR UPDATE OR DELETE ON clockgrove.ingestion_requests
 FOR EACH ROW EXECUTE FUNCTION clockgrove.invalidate_retrieval_cache();
CREATE TRIGGER retrieval_membership_invalidation AFTER INSERT OR UPDATE OR DELETE ON clockgrove.world_memberships
 FOR EACH ROW EXECUTE FUNCTION clockgrove.invalidate_retrieval_cache();

-- Whether a turn may retrieve candidates in a scope at all; every candidate route checks it first.
CREATE FUNCTION clockgrove.turn_retrieval_authorized(t text,sid text,scope_name text)
 RETURNS boolean LANGUAGE plpgsql STABLE SET search_path TO 'pg_catalog','clockgrove' AS $$
DECLARE s clockgrove.conversation_sessions%ROWTYPE;
BEGIN
 IF scope_name NOT IN ('actor','space','world') OR NOT clockgrove.has_runtime_context(t)
  OR NOT clockgrove.runtime_conversation_participant(t,sid) THEN RETURN false; END IF;
 SELECT * INTO s FROM clockgrove.conversation_sessions
  WHERE tenant_id=t AND session_id=sid AND state<>'deleted'
   AND clockgrove.runtime_can_access(tenant_id,privacy_class);
 IF NOT FOUND OR clockgrove.actor_is_dead(t,s.world_id,s.timeline_id,s.actor_id) THEN RETURN false; END IF;
 RETURN scope_name='actor' OR clockgrove.turn_source_authorized(t,sid);
END
$$;
REVOKE ALL ON FUNCTION clockgrove.turn_retrieval_authorized(text,text,text) FROM PUBLIC;

CREATE FUNCTION clockgrove.turn_retrieval_candidates_private(t text,sid text,scope_name text,q text)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
 SET search_path TO 'pg_catalog','clockgrove' AS $$
DECLARE s clockgrove.conversation_sessions%ROWTYPE; result jsonb; hashed text; auth text;
 can_cache boolean := current_setting('transaction_isolation') IN ('read committed','read uncommitted')
                      AND current_setting('transaction_read_only')='off';
BEGIN
 IF NOT clockgrove.turn_retrieval_authorized(t,sid,scope_name) THEN RETURN '[]'::jsonb; END IF;
 SELECT * INTO s FROM clockgrove.conversation_sessions WHERE tenant_id=t AND session_id=sid;
 IF can_cache THEN
  PERFORM pg_advisory_xact_lock(hashtextextended(t||':'||s.world_id,740));
  hashed:=encode(sha256(convert_to(q,'UTF8')),'hex');
  auth:=encode(sha256(convert_to(jsonb_build_array(sid,s.space_id,
    clockgrove.runtime_principal_id(),current_setting('app.privacy_ceiling',true))::text,'UTF8')),'hex');
  SELECT candidates INTO result FROM clockgrove.retrieval_cache
   WHERE tenant_id=t AND world_id=s.world_id AND timeline_id=s.timeline_id
    AND actor_id=s.actor_id AND scope=scope_name AND query_hash=hashed
    AND authorization_hash=auth AND expires_at>statement_timestamp();
  IF FOUND THEN RETURN result; END IF;
 END IF;
 IF scope_name='actor' THEN
  SELECT coalesce(jsonb_agg(to_jsonb(c) - '_ordinal' ORDER BY c._ordinal),'[]'::jsonb) INTO result FROM (
   SELECT a.source_kind,a.source_id,a.revision,a.byte_length,a.source_hash,a.rank,a.relationship,
    a.content AS disclosure_text,'actor'::text AS scope,NULL::integer AS chunk_ordinal, i.timeline_id AS _origin_timeline, a._ordinal
   FROM clockgrove.actor_memory_candidates(t,sid,q) WITH ORDINALITY a(source_kind,source_id,revision,event_id,content,byte_length,source_hash,rank,relationship,_ordinal)
   JOIN clockgrove.cognitive_search i ON i.tenant_id=t AND i.event_id=a.event_id
  ) c;
 ELSE
  SELECT coalesce(jsonb_agg(to_jsonb(c)),'[]'::jsonb) INTO result FROM (
   SELECT source_kind,source_id,revision,byte_length,source_hash,rank,relationship,
    NULL::text AS disclosure_text,scope,chunk_ordinal
   FROM clockgrove.turn_source_candidates(t,sid,q,ARRAY[scope_name])
  ) c;
 END IF;
 -- Read-only and fixed-snapshot callers rank against their own visible sources; they
 -- cannot publish those results to subsequent turns.
 IF NOT can_cache THEN RETURN result; END IF;
 DELETE FROM clockgrove.retrieval_cache WHERE tenant_id=t AND world_id=s.world_id
  AND (expires_at<=statement_timestamp() OR (timeline_id=s.timeline_id AND actor_id=s.actor_id AND scope=scope_name));
 INSERT INTO clockgrove.retrieval_cache VALUES(t,s.world_id,s.timeline_id,s.actor_id,scope_name,
  hashed,auth,result,statement_timestamp()+interval '10 minutes','system:world:'||s.world_id);
 RETURN result;
END
$$;
REVOKE ALL ON FUNCTION clockgrove.turn_retrieval_candidates_private(text,text,text,text) FROM PUBLIC;
CREATE FUNCTION clockgrove.turn_retrieval_candidates(t text,sid text,scope_name text,q text)
 RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
 SELECT coalesce(jsonb_agg(value - '_origin_timeline' ORDER BY ordinal),'[]'::jsonb)
 FROM jsonb_array_elements(clockgrove.turn_retrieval_candidates_private(t,sid,scope_name,q))
 WITH ORDINALITY AS c(value,ordinal)
$$;
REVOKE ALL ON FUNCTION clockgrove.turn_retrieval_candidates(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.turn_retrieval_candidates(text,text,text,text) TO clockgrove_runtime;

CREATE TRIGGER retrieval_relationship_invalidation AFTER INSERT OR UPDATE OR DELETE ON clockgrove.actor_relationships
 FOR EACH ROW EXECUTE FUNCTION clockgrove.invalidate_retrieval_cache();

CREATE TRIGGER retrieval_belief_invalidation AFTER INSERT OR UPDATE OR DELETE ON clockgrove.actor_beliefs
 FOR EACH ROW EXECUTE FUNCTION clockgrove.invalidate_retrieval_cache();
CREATE TRIGGER retrieval_event_invalidation AFTER INSERT OR UPDATE OR DELETE ON clockgrove.cognitive_events
 FOR EACH ROW EXECUTE FUNCTION clockgrove.invalidate_retrieval_cache();

-- Issue 270: a provider that refuses a source's graph extraction opens a `provider_block` case
-- against the request's submitting principal and the request itself. Only the world's ingestion
-- system authority opens it; the evidence is built here, a bounded policy version and nothing else.
ALTER TABLE ONLY clockgrove.moderation_cases
    ADD CONSTRAINT moderation_cases_request_fkey FOREIGN KEY (tenant_id, request_id) REFERENCES clockgrove.ingestion_requests(tenant_id, request_id);

CREATE FUNCTION clockgrove.open_ingestion_provider_block_case(t text, r text, policy_version text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE q record;
BEGIN
  SELECT * INTO q FROM clockgrove.ingestion_requests WHERE tenant_id=t AND request_id=r;
  IF NOT FOUND OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:'||q.world_id
    OR NOT clockgrove.runtime_can_access(t,q.privacy_class)
    OR NOT (policy_version IS NULL OR policy_version ~ '^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$')
    THEN RAISE EXCEPTION 'moderation case refused'; END IF;
  INSERT INTO clockgrove.moderation_cases
    (tenant_id, world_id, kind, principal_id, request_id, source, evidence)
    VALUES (t, q.world_id, 'provider_block', q.principal_id, r, 'provider_block',
      jsonb_build_object('policyVersion',policy_version,'confidenceBp',NULL,'categories','[]'::jsonb,'probingCount',NULL))
    ON CONFLICT DO NOTHING;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION clockgrove.open_ingestion_provider_block_case(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.open_ingestion_provider_block_case(text,text,text) TO clockgrove_runtime;

-- Issue 270: a provider refusal of a source's graph extraction or contradiction assessment is
-- terminal for that request. It is recorded here, apart from its case (one open case per principal
-- and kind may already hold the slot), and read before any graph model call, so neither a step's
-- retry nor a restarted Workflow asks the provider again. Contentless; one row per request at most.
CREATE TABLE clockgrove.graph_provider_refusals (
    tenant_id text NOT NULL,
    request_id text NOT NULL,
    refused_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT graph_provider_refusals_pkey PRIMARY KEY (tenant_id, request_id),
    CONSTRAINT graph_provider_refusals_request_fkey FOREIGN KEY (tenant_id, request_id) REFERENCES clockgrove.ingestion_requests(tenant_id, request_id)
);

ALTER TABLE clockgrove.graph_provider_refusals ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY clockgrove.graph_provider_refusals FORCE ROW LEVEL SECURITY;

CREATE FUNCTION clockgrove.graph_provider_refusal(t text, r text, record boolean) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE q record;
BEGIN
  SELECT * INTO q FROM clockgrove.ingestion_requests WHERE tenant_id=t AND request_id=r;
  IF NOT FOUND OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:'||q.world_id
    OR NOT clockgrove.runtime_can_access(t,q.privacy_class)
    THEN RAISE EXCEPTION 'graph provider refusal refused'; END IF;
  IF record THEN
    INSERT INTO clockgrove.graph_provider_refusals (tenant_id, request_id) VALUES (t, r)
      ON CONFLICT DO NOTHING;
    RETURN true;
  END IF;
  RETURN EXISTS (SELECT 1 FROM clockgrove.graph_provider_refusals WHERE tenant_id=t AND request_id=r);
END $$;

REVOKE ALL ON FUNCTION clockgrove.graph_provider_refusal(text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.graph_provider_refusal(text,text,boolean) TO clockgrove_runtime;
