-- Partition state, schedules, clock admission and snapshots.
-- An earlier area's constraint, trigger or policy that needs an object of this area follows it here.

SET check_function_bodies = false;
SELECT pg_catalog.set_config('search_path', '', false);

CREATE FUNCTION clockgrove.derive_world_process_deadline() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  NEW.next_process_due_at := clockgrove.world_process_deadline(NEW.document);
  RETURN NEW;
END;
$$;

CREATE FUNCTION clockgrove.guard_partition_schedule() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF clockgrove.expiring_worlds(OLD.tenant_id)
      OR clockgrove.retiring_physical_branch(OLD.tenant_id, OLD.timeline_id) THEN RETURN OLD; END IF;
    IF OLD.status <> 'done' OR OLD.updated_at >= statement_timestamp() - interval '90 days' THEN
      RAISE EXCEPTION 'partition schedules are retired only when done for 90 days'
        USING ERRCODE = 'CG006';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.world_id IS DISTINCT FROM OLD.world_id
    OR NEW.timeline_id IS DISTINCT FROM OLD.timeline_id
    OR NEW.partition_id IS DISTINCT FROM OLD.partition_id
    OR NEW.space_id IS DISTINCT FROM OLD.space_id
    OR NEW.schedule_id IS DISTINCT FROM OLD.schedule_id
    OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
    OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'partition schedule identity is immutable' USING ERRCODE = 'CG006';
  END IF;
  -- The retirement clock is server-owned: a caller cannot backdate a row into retirement.
  NEW.updated_at := statement_timestamp();
  RETURN NEW;
END;
$$;

CREATE FUNCTION clockgrove.guard_partition_state() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF clockgrove.expiring_worlds(OLD.tenant_id)
      OR clockgrove.retiring_physical_branch(OLD.tenant_id, OLD.timeline_id) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'partition states are never deleted' USING ERRCODE = 'CG006';
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.world_id IS DISTINCT FROM OLD.world_id
    OR NEW.timeline_id IS DISTINCT FROM OLD.timeline_id
    OR NEW.partition_id IS DISTINCT FROM OLD.partition_id
    OR NEW.space_id IS DISTINCT FROM OLD.space_id
    OR NEW.fork_head_sequence IS DISTINCT FROM OLD.fork_head_sequence
    OR NEW.fork_clock_policy IS DISTINCT FROM OLD.fork_clock_policy
    OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'partition state identity is immutable' USING ERRCODE = 'CG006';
  END IF;
  IF NEW.revision < OLD.revision OR NEW.covered_head_sequence < OLD.covered_head_sequence THEN
    RAISE EXCEPTION 'partition state never moves back' USING ERRCODE = 'CG006';
  END IF;
  RETURN NEW;
END;
$$;

-- Fences the named partitions' physical state in begin_command's lock order: heads, then states.
-- A transaction that locked a state first and later key-shares its head (any insert whose foreign
-- key names the partition, such as a session or an artifact) deadlocks a command that holds that
-- head FOR UPDATE and waits on the state. The world's undo lock comes before both,
-- as an undo takes it: what the caller goes on to write needs it too.
CREATE FUNCTION clockgrove.lock_partition_states(t text, w text, tl text, partitions text[]) RETURNS SETOF text
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  PERFORM clockgrove.hold_line(t, tl);
  PERFORM 1 FROM clockgrove.timeline_partitions AS head
   WHERE head.tenant_id = t AND head.world_id = w AND head.timeline_id = tl
     AND head.partition_id = ANY (partitions)
   ORDER BY head.tenant_id, head.timeline_id, head.partition_id FOR KEY SHARE;
  RETURN QUERY SELECT state.partition_id FROM clockgrove.partition_states AS state
   WHERE state.tenant_id = t AND state.world_id = w AND state.timeline_id = tl
     AND state.partition_id = ANY (partitions)
   ORDER BY state.partition_id FOR UPDATE;
END $$;

-- A partition's world rows as `[collection, row_key, value]`, in address order. Its caller reads them
-- in one statement with the partition's state, or holds that state's lock, so both are one commit's.
CREATE FUNCTION clockgrove.read_partition_rows(p_tenant text, p_timeline text, p_partition text) RETURNS jsonb
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_array(held.collection, held.row_key, held.value)
           ORDER BY held.collection, held.row_key), '[]'::jsonb)
    FROM clockgrove.partition_state_rows AS held
   WHERE held.tenant_id = p_tenant AND held.timeline_id = p_timeline
     AND held.partition_id = p_partition
$$;

-- The partitions of a timeline whose world holds the thing: one key lookup per partition.
CREATE FUNCTION clockgrove.partitions_holding(p_tenant text, p_world text, p_timeline text, p_thing text) RETURNS SETOF text
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT state.partition_id
    FROM clockgrove.partition_states AS state
    JOIN clockgrove.partition_state_rows AS held USING (tenant_id, timeline_id, partition_id)
   WHERE state.tenant_id = p_tenant AND state.world_id = p_world AND state.timeline_id = p_timeline
     AND held.collection = 'thing' AND held.row_key = p_thing
$$;

CREATE FUNCTION clockgrove.resolve_ready_clock_principal(p_tenant text, p_world text, p_timeline text, p_space text) RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT principal.principal_id
    FROM clockgrove.tenant_principals AS principal
   WHERE principal.tenant_id = p_tenant AND principal.system_world_id = p_world
     AND EXISTS (
       SELECT 1 FROM clockgrove.worlds AS world
       JOIN clockgrove.timelines AS timeline USING (tenant_id, world_id)
       JOIN clockgrove.timeline_partitions AS partition USING (tenant_id, world_id, timeline_id)
       JOIN clockgrove_birth.pack_installations AS installation USING (tenant_id, world_id)
       WHERE world.tenant_id = p_tenant AND world.world_id = p_world
         AND timeline.timeline_id = p_timeline AND partition.space_id = p_space
         AND world.lifecycle_status = 'ready' AND timeline.state = 'active'
         AND (timeline.kind = 'live' OR EXISTS (
           SELECT 1 FROM clockgrove.partition_states AS state
            WHERE state.tenant_id = partition.tenant_id AND state.timeline_id = partition.timeline_id
              AND state.partition_id = partition.partition_id AND state.fork_clock_policy IS NOT NULL
         ))
     )
$$;

-- What `retire_done_schedules` retires for one command, for each command of a batch that completed an
-- occurrence: up to 100 of the partition's done rows older than 90 days. The runtime holds no DELETE; it
-- can retire only what `guard_partition_schedule` lets go.
CREATE FUNCTION clockgrove.retire_expired_schedules(p_tenant text, p_timeline text, p_partition text, p_commands integer) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  IF NOT clockgrove.has_runtime_context(p_tenant) THEN
    RAISE EXCEPTION 'schedule retirement needs its tenant''s context' USING ERRCODE = '42501';
  END IF;
  DELETE FROM clockgrove.partition_schedules
   WHERE ctid = ANY (ARRAY(
     SELECT candidate.ctid FROM clockgrove.partition_schedules AS candidate
      WHERE candidate.tenant_id = p_tenant
        AND candidate.timeline_id = p_timeline
        AND candidate.partition_id = p_partition
        AND candidate.status = 'done'
        AND candidate.updated_at < statement_timestamp() - interval '90 days'
      ORDER BY candidate.updated_at
      LIMIT 100::bigint * greatest(p_commands, 0)
      FOR UPDATE SKIP LOCKED
   ));
END;
$$;

CREATE FUNCTION clockgrove.retire_done_schedules() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  part record;
BEGIN
  -- `commit_place_batch` retires for each of its commands itself: its statements write many commands' rows.
  IF current_setting('clockgrove.batch_retires_schedules', true) = 'on' THEN RETURN NULL; END IF;
  FOR part IN
    SELECT DISTINCT tenant_id, timeline_id, partition_id FROM completed WHERE status = 'done'
  LOOP
    DELETE FROM clockgrove.partition_schedules
     WHERE ctid = ANY (ARRAY(
       SELECT candidate.ctid FROM clockgrove.partition_schedules AS candidate
        WHERE candidate.tenant_id = part.tenant_id
          AND candidate.timeline_id = part.timeline_id
          AND candidate.partition_id = part.partition_id
          AND candidate.status = 'done'
          AND candidate.updated_at < statement_timestamp() - interval '90 days'
        ORDER BY candidate.updated_at
        LIMIT 100
        FOR UPDATE SKIP LOCKED
     ));
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE FUNCTION clockgrove.snapshot_due_partitions(p_compatibility jsonb, p_interval bigint, p_limit integer) RETURNS TABLE(tenant_id text, world_id text, timeline_id text, partition_id text, principal_id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  WITH due AS (
    SELECT state.tenant_id, state.world_id, state.timeline_id, state.partition_id,
           principal.principal_id, state.snapshot_attempted_at AS attempted,
           state.covered_head_sequence - coalesce(latest.usable, 0) AS behind
      FROM clockgrove.partition_states AS state
      JOIN clockgrove.worlds AS world
        ON world.tenant_id = state.tenant_id AND world.world_id = state.world_id
      JOIN clockgrove.timelines AS timeline
        ON timeline.tenant_id = state.tenant_id AND timeline.world_id = state.world_id
        AND timeline.timeline_id = state.timeline_id AND timeline.kind = 'live'
      JOIN clockgrove.tenant_principals AS principal
        ON principal.tenant_id = state.tenant_id AND principal.system_world_id = state.world_id
      JOIN clockgrove_birth.pack_installations AS installation
        ON installation.tenant_id = state.tenant_id AND installation.world_id = state.world_id
      -- snapshots_partition_head (0013) serves the partition's snapshots.
      LEFT JOIN LATERAL (
        SELECT max(snapshot.covered_partition_sequence) AS covered,
               max(snapshot.covered_partition_sequence) FILTER (
                 WHERE snapshot.compatibility = p_compatibility
                   || jsonb_build_object('packContentHash', installation.content_hash)
               ) AS usable
          FROM clockgrove.snapshots AS snapshot
         WHERE snapshot.tenant_id = state.tenant_id AND snapshot.timeline_id = state.timeline_id
           AND snapshot.partition_id = state.partition_id
      ) AS latest ON true
     WHERE world.lifecycle_status = 'ready' AND state.continuation IS NULL
       AND state.covered_head_sequence > coalesce(latest.covered, -1)
       AND (latest.usable IS NULL
            OR state.covered_head_sequence - latest.usable >= greatest(p_interval, 1))
     ORDER BY state.snapshot_attempted_at NULLS FIRST,
              state.covered_head_sequence - coalesce(latest.usable, 0) DESC,
              state.tenant_id, state.timeline_id, state.partition_id
     LIMIT greatest(p_limit, 0)
       FOR UPDATE OF state SKIP LOCKED
  ), stamped AS (
    UPDATE clockgrove.partition_states AS state
       SET snapshot_attempted_at = statement_timestamp()
      FROM due
     WHERE state.tenant_id = due.tenant_id AND state.timeline_id = due.timeline_id
       AND state.partition_id = due.partition_id
    RETURNING due.*
  )
  SELECT stamped.tenant_id, stamped.world_id, stamped.timeline_id, stamped.partition_id,
         stamped.principal_id
    FROM stamped
   ORDER BY stamped.attempted NULLS FIRST, stamped.behind DESC,
            stamped.tenant_id, stamped.timeline_id, stamped.partition_id
$$;

CREATE FUNCTION clockgrove.world_process_deadline(p_document jsonb) RETURNS bigint
    LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $_$
DECLARE
  v_header jsonb;
  v_state jsonb;
  v_elements jsonb;
  v_exposure numeric;
  v_processes jsonb;
  v_section text;
  v_field text;
  v_cursor jsonb;
  v_next jsonb;
  v_due bigint;
  v_min bigint;
BEGIN
  SELECT entry->1 INTO v_header
    FROM jsonb_array_elements(p_document->1) AS entry WHERE entry->>0 = 'header';
  SELECT entry->1 INTO v_state
    FROM jsonb_array_elements(v_header->1) AS entry WHERE entry->>0 = 'state';
  SELECT entry->1 INTO v_elements
    FROM jsonb_array_elements(v_state->1) AS entry WHERE entry->>0 = 'elements';
  IF v_elements IS NOT NULL THEN
    SELECT sum((entry->1->>1)::bigint) INTO v_exposure
      FROM jsonb_array_elements(v_elements->1) AS entry
      WHERE entry->>0 IN ('integratedAt', 'intervalMs') AND entry->1->>0 = 'bigint'
      HAVING count(*) = 2;
    IF v_exposure IS NULL THEN
      RAISE EXCEPTION 'malformed material deadline' USING ERRCODE = '22023';
    END IF;
    IF v_exposure <= 9223372036854775807 THEN v_min := v_exposure::bigint; END IF;
  END IF;
  FOREACH v_section IN ARRAY ARRAY['processes', 'promises', 'claims', 'orders', 'trades', 'pursuits', 'residentRounds', 'deliveries', 'proposals'] LOOP
    IF v_section = 'proposals' THEN
      v_field := 'closesAt';
      SELECT entry->1 INTO v_processes
        FROM jsonb_array_elements(v_state->1) AS entry WHERE entry->>0 = 'commons';
      SELECT entry->1 INTO v_processes
        FROM jsonb_array_elements(v_processes->1) AS entry WHERE entry->>0 = 'proposals';
    ELSE
      v_field := CASE WHEN v_section IN ('processes', 'orders', 'pursuits', 'residentRounds', 'deliveries') THEN 'nextAt' ELSE 'deadline' END;
      SELECT entry->1 INTO v_processes
        FROM jsonb_array_elements(v_state->1) AS entry WHERE entry->>0 = v_section;
    END IF;
    IF v_processes IS NULL THEN CONTINUE; END IF;
    IF v_processes->>0 IS DISTINCT FROM 'array'
       OR jsonb_typeof(v_processes->1) IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'malformed process cursor list' USING ERRCODE = '22023';
    END IF;
    FOR v_cursor IN SELECT value FROM jsonb_array_elements(v_processes->1) LOOP
      IF v_cursor->>0 IS DISTINCT FROM 'record'
         OR jsonb_typeof(v_cursor->1) IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'malformed process cursor' USING ERRCODE = '22023';
      END IF;
      SELECT entry->1 INTO v_next
        FROM jsonb_array_elements(v_cursor->1) AS entry WHERE entry->>0 = v_field;
      IF v_field = 'nextAt' AND v_next = '["null"]'::jsonb THEN CONTINUE; END IF;
      IF v_next IS NULL OR v_next->>0 IS DISTINCT FROM (CASE WHEN v_field = 'closesAt' THEN 'string' ELSE 'bigint' END)
         OR jsonb_array_length(v_next) <> 2 OR v_next->>1 !~ '^(0|[1-9][0-9]*)$' THEN
        RAISE EXCEPTION 'malformed process deadline' USING ERRCODE = '22023';
      END IF;
      v_due := (v_next->>1)::bigint;
      v_min := least(v_min, v_due);
    END LOOP;
  END LOOP;
  RETURN v_min;
END;
$_$;

CREATE TABLE clockgrove.clock_admissions (
    tenant_id text NOT NULL,
    timeline_id text NOT NULL,
    partition_id text NOT NULL,
    activation_id text NOT NULL,
    policy_version bigint NOT NULL,
    horizon bigint NOT NULL,
    admitted bigint NOT NULL,
    owner_generation bigint DEFAULT 0 NOT NULL,
    CONSTRAINT clock_admissions_admitted_check CHECK ((admitted >= 0)),
    CONSTRAINT clock_admissions_horizon_check CHECK ((horizon >= 0)),
    CONSTRAINT clock_admissions_owner_generation_check CHECK ((owner_generation >= 0)),
    CONSTRAINT clock_admissions_policy_version_check CHECK ((policy_version >= 0))
);

ALTER TABLE ONLY clockgrove.clock_admissions FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.partition_schedules (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    partition_id text NOT NULL,
    space_id text NOT NULL,
    schedule_id text NOT NULL,
    idempotency_key text NOT NULL,
    owner_partition_id text NOT NULL,
    due_at bigint NOT NULL,
    priority bigint NOT NULL,
    tie_break_key text NOT NULL COLLATE pg_catalog."C",
    kind text NOT NULL,
    payload_version integer NOT NULL,
    catch_up_class text NOT NULL,
    supersedes text,
    item jsonb NOT NULL,
    item_hash text NOT NULL,
    status text NOT NULL,
    scheduled_by_command_id text NOT NULL,
    completed_by_command_id text,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT partition_schedules_catch_up_class_check CHECK ((catch_up_class = ANY (ARRAY['exact'::text, 'aggregate'::text, 'skippable'::text, 'externallyBlocked'::text]))),
    CONSTRAINT partition_schedules_check CHECK (((status = 'done'::text) = (completed_by_command_id IS NOT NULL))),
    CONSTRAINT partition_schedules_due_at_check CHECK ((due_at >= 0)),
    CONSTRAINT partition_schedules_item_check CHECK ((jsonb_typeof(item) = 'array'::text)),
    CONSTRAINT partition_schedules_item_hash_check CHECK ((item_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT partition_schedules_payload_version_check CHECK ((payload_version >= 1)),
    CONSTRAINT partition_schedules_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'done'::text])))
);

ALTER TABLE ONLY clockgrove.partition_schedules FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.partition_states (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    partition_id text NOT NULL,
    space_id text NOT NULL,
    revision bigint NOT NULL,
    covered_head_sequence bigint NOT NULL,
    simulation_time bigint NOT NULL,
    document_version integer NOT NULL,
    document jsonb NOT NULL,
    document_hash text NOT NULL,
    state_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    continuation jsonb,
    continuation_hash text,
    continuation_command_id text,
    clock_policy jsonb,
    fork_head_sequence bigint CHECK (fork_head_sequence BETWEEN 0 AND covered_head_sequence),
    CHECK ((fork_head_sequence IS NULL) = (fork_clock_policy IS NULL)),
    fork_clock_policy jsonb CHECK (fork_clock_policy IS NULL OR jsonb_typeof(fork_clock_policy) = 'array'),
    clock_admitted_horizon bigint DEFAULT 0 NOT NULL,
    clock_owner_generation bigint DEFAULT 0 NOT NULL,
    clock_owner_id text,
    catch_up_run_id text,
    catch_up_owner_generation bigint,
    catch_up_policy_version bigint,
    catch_up_wall_time bigint,
    catch_up_step bigint,
    catch_up_reconcile_attempted_at timestamp with time zone,
    snapshot_attempted_at timestamp with time zone,
    next_process_due_at bigint,
    CONSTRAINT catch_up_link_complete CHECK ((((catch_up_run_id IS NULL) AND (catch_up_owner_generation IS NULL) AND (catch_up_policy_version IS NULL) AND (catch_up_wall_time IS NULL) AND (catch_up_step IS NULL) AND (catch_up_reconcile_attempted_at IS NULL)) OR ((catch_up_run_id IS NOT NULL) AND ((octet_length(catch_up_run_id) >= 1) AND (octet_length(catch_up_run_id) <= 1024)) AND (catch_up_owner_generation IS NOT NULL) AND (catch_up_owner_generation >= 0) AND (catch_up_policy_version IS NOT NULL) AND (catch_up_policy_version >= 0) AND (catch_up_wall_time IS NOT NULL) AND (catch_up_wall_time >= 0) AND (catch_up_step IS NOT NULL) AND (catch_up_step >= 0)))),
    CONSTRAINT partition_states_clock_admitted_horizon_check CHECK ((clock_admitted_horizon >= 0)),
    CONSTRAINT partition_states_clock_owner_generation_check CHECK ((clock_owner_generation >= 0)),
    CONSTRAINT partition_states_clock_policy_node CHECK (((clock_policy IS NULL) OR (jsonb_typeof(clock_policy) = 'array'::text))),
    CONSTRAINT partition_states_continuation_complete CHECK ((((continuation IS NULL) = (continuation_hash IS NULL)) AND ((continuation IS NULL) = (continuation_command_id IS NULL)) AND ((continuation IS NULL) OR (jsonb_typeof(continuation) = 'array'::text)))),
    CONSTRAINT partition_states_continuation_hash_check CHECK ((continuation_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT partition_states_covered_head_sequence_check CHECK ((covered_head_sequence >= 0)),
    CONSTRAINT partition_states_document_check CHECK ((jsonb_typeof(document) = 'array'::text)),
    CONSTRAINT partition_states_document_hash_check CHECK ((document_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT partition_states_document_version_check CHECK ((document_version = 3)),
    CONSTRAINT partition_states_revision_check CHECK ((revision >= 0)),
    CONSTRAINT partition_states_state_hash_check CHECK ((state_hash ~ '^[0-9a-f]{64}$'::text))
);

ALTER TABLE ONLY clockgrove.partition_states FORCE ROW LEVEL SECURITY;

-- A partition's world, one row per thing and per per-thing record (issue 1964); `collection` and
-- `row_key` are the kernel's row address, and `value` is the row's typed canonical node. The rest of
-- the world is the header in `partition_states.document`, and `partition_states.state_hash` covers
-- the header and every row. A command changes a row by deleting it and inserting its new value.
CREATE TABLE clockgrove.partition_state_rows (
    tenant_id text NOT NULL,
    timeline_id text NOT NULL,
    partition_id text NOT NULL,
    collection text NOT NULL COLLATE pg_catalog."C",
    row_key text NOT NULL COLLATE pg_catalog."C",
    value jsonb NOT NULL,
    CONSTRAINT partition_state_rows_value_check CHECK ((jsonb_typeof(value) = 'array'::text))
);

ALTER TABLE ONLY clockgrove.partition_state_rows FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.snapshots (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    partition_id text NOT NULL,
    space_id text NOT NULL,
    snapshot_id text NOT NULL,
    stream_id text NOT NULL,
    covered_sequence bigint NOT NULL,
    state_hash text NOT NULL,
    artifact_id text NOT NULL,
    privacy_class text NOT NULL,
    compatibility jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    covered_partition_sequence bigint NOT NULL,
    CONSTRAINT snapshots_compatibility CHECK ((jsonb_typeof(compatibility) = 'object'::text)),
    CONSTRAINT snapshots_covered_sequence_check CHECK ((covered_sequence >= 0)),
    CONSTRAINT snapshots_privacy_class_check CHECK ((privacy_class = ANY (ARRAY['public_scene'::text, 'private_cognition'::text, 'conversation'::text, 'credential'::text, 'operator_evidence'::text]))),
    CONSTRAINT snapshots_state_hash CHECK ((state_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT snapshots_stream_coverage CHECK ((covered_sequence <= covered_partition_sequence))
);

ALTER TABLE ONLY clockgrove.snapshots FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY clockgrove.partition_states
    ADD CONSTRAINT catch_up_run_identity UNIQUE (catch_up_run_id);

ALTER TABLE ONLY clockgrove.clock_admissions
    ADD CONSTRAINT clock_admissions_pkey PRIMARY KEY (tenant_id, timeline_id, partition_id, activation_id);

ALTER TABLE ONLY clockgrove.partition_schedules
    ADD CONSTRAINT partition_schedules_pkey PRIMARY KEY (tenant_id, timeline_id, partition_id, schedule_id, idempotency_key);

ALTER TABLE ONLY clockgrove.partition_states
    ADD CONSTRAINT partition_states_pkey PRIMARY KEY (tenant_id, timeline_id, partition_id);

ALTER TABLE ONLY clockgrove.partition_state_rows
    ADD CONSTRAINT partition_state_rows_pkey PRIMARY KEY (tenant_id, timeline_id, partition_id, collection, row_key);

ALTER TABLE ONLY clockgrove.snapshots
    ADD CONSTRAINT snapshots_pkey PRIMARY KEY (tenant_id, snapshot_id);

-- The first place holds visitor records for the whole world (readSharedWorld).
CREATE INDEX partition_first_space ON clockgrove.partition_states
  (tenant_id,world_id,timeline_id,(space_id COLLATE "C")) INCLUDE (partition_id);

CREATE INDEX partition_open_catch_up ON clockgrove.partition_states USING btree (catch_up_reconcile_attempted_at NULLS FIRST, tenant_id, timeline_id, partition_id) WHERE (catch_up_run_id IS NOT NULL);

CREATE INDEX partition_schedules_done_updated_at ON clockgrove.partition_schedules USING btree (tenant_id, timeline_id, partition_id, updated_at) WHERE (status = 'done'::text);

CREATE UNIQUE INDEX partition_schedules_due_idx ON clockgrove.partition_schedules USING btree (tenant_id, timeline_id, partition_id, due_at, priority, tie_break_key) WHERE (status = 'pending'::text);

CREATE UNIQUE INDEX partition_schedules_pending_id ON clockgrove.partition_schedules USING btree (tenant_id, timeline_id, partition_id, schedule_id) WHERE (status = 'pending'::text);

CREATE UNIQUE INDEX snapshots_partition_head ON clockgrove.snapshots USING btree (tenant_id, timeline_id, partition_id, covered_partition_sequence);

CREATE TRIGGER clock_admissions_immutable_rows BEFORE UPDATE ON clockgrove.clock_admissions FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER clock_admissions_immutable_truncate BEFORE TRUNCATE ON clockgrove.clock_admissions FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER partition_schedules_guard BEFORE DELETE OR UPDATE ON clockgrove.partition_schedules FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.guard_partition_schedule();

CREATE TRIGGER partition_schedules_retire_done AFTER UPDATE ON clockgrove.partition_schedules REFERENCING NEW TABLE AS completed FOR EACH STATEMENT WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.retire_done_schedules();

CREATE TRIGGER partition_states_guard BEFORE DELETE OR UPDATE ON clockgrove.partition_states FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.guard_partition_state();

CREATE TRIGGER partition_world_process_deadline BEFORE INSERT OR UPDATE OF document, next_process_due_at ON clockgrove.partition_states FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.derive_world_process_deadline();

ALTER TABLE ONLY clockgrove.clock_admissions
    ADD CONSTRAINT clock_admissions_tenant_id_timeline_id_partition_id_fkey FOREIGN KEY (tenant_id, timeline_id, partition_id) REFERENCES clockgrove.partition_states(tenant_id, timeline_id, partition_id);

ALTER TABLE ONLY clockgrove.partition_schedules
    ADD CONSTRAINT partition_schedules_tenant_id_timeline_id_partition_id_fkey FOREIGN KEY (tenant_id, timeline_id, partition_id) REFERENCES clockgrove.partition_states(tenant_id, timeline_id, partition_id);

ALTER TABLE ONLY clockgrove.partition_schedules
    ADD CONSTRAINT partition_schedules_tenant_id_world_id_timeline_id_partiti_fkey FOREIGN KEY (tenant_id, world_id, timeline_id, partition_id, space_id) REFERENCES clockgrove.timeline_partitions(tenant_id, world_id, timeline_id, partition_id, space_id);

ALTER TABLE ONLY clockgrove.partition_states
    ADD CONSTRAINT partition_states_tenant_id_world_id_timeline_id_partition__fkey FOREIGN KEY (tenant_id, world_id, timeline_id, partition_id, space_id) REFERENCES clockgrove.timeline_partitions(tenant_id, world_id, timeline_id, partition_id, space_id);

ALTER TABLE ONLY clockgrove.partition_state_rows
    ADD CONSTRAINT partition_state_rows_state_fkey FOREIGN KEY (tenant_id, timeline_id, partition_id) REFERENCES clockgrove.partition_states(tenant_id, timeline_id, partition_id);

ALTER TABLE ONLY clockgrove.snapshots
    ADD CONSTRAINT snapshots_tenant_id_world_id_timeline_id_partition_id_spac_fkey FOREIGN KEY (tenant_id, world_id, timeline_id, partition_id, space_id, stream_id) REFERENCES clockgrove.streams(tenant_id, world_id, timeline_id, partition_id, space_id, stream_id);

ALTER TABLE clockgrove.clock_admissions ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.partition_schedules ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.partition_states ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.partition_state_rows ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.snapshots ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON clockgrove.clock_admissions USING (clockgrove.has_runtime_context(tenant_id)) WITH CHECK (clockgrove.has_runtime_context(tenant_id));

-- Resolve the authorized tenant once per statement, including reads of a whole batch.
CREATE POLICY tenant_isolation ON clockgrove.partition_schedules
  USING (tenant_id = (SELECT CASE WHEN clockgrove.has_runtime_context(clockgrove.runtime_tenant_id())
    THEN clockgrove.runtime_tenant_id() END)) WITH CHECK (tenant_id = clockgrove.runtime_tenant_id() AND (SELECT clockgrove.has_runtime_context(clockgrove.runtime_tenant_id())));

CREATE POLICY tenant_isolation ON clockgrove.partition_states USING (clockgrove.has_runtime_context(tenant_id)) WITH CHECK (tenant_id = clockgrove.runtime_tenant_id() AND (SELECT clockgrove.has_runtime_context(clockgrove.runtime_tenant_id())));

-- Resolve the authorized tenant once per statement, including reads of a whole batch.
CREATE POLICY tenant_isolation ON clockgrove.partition_state_rows
  USING (tenant_id = (SELECT CASE WHEN clockgrove.has_runtime_context(clockgrove.runtime_tenant_id())
    THEN clockgrove.runtime_tenant_id() END)) WITH CHECK (tenant_id = clockgrove.runtime_tenant_id() AND (SELECT clockgrove.has_runtime_context(clockgrove.runtime_tenant_id())));

CREATE POLICY tenant_privacy_isolation ON clockgrove.snapshots USING (clockgrove.runtime_can_access(tenant_id, privacy_class)) WITH CHECK (clockgrove.runtime_can_access(tenant_id, privacy_class));

REVOKE ALL ON FUNCTION clockgrove.guard_partition_schedule() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_partition_state() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.lock_partition_states(t text, w text, tl text, partitions text[]) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.lock_partition_states(t text, w text, tl text, partitions text[]) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.read_partition_rows(p_tenant text, p_timeline text, p_partition text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.read_partition_rows(p_tenant text, p_timeline text, p_partition text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.partitions_holding(p_tenant text, p_world text, p_timeline text, p_thing text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.partitions_holding(p_tenant text, p_world text, p_timeline text, p_thing text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.resolve_ready_clock_principal(p_tenant text, p_world text, p_timeline text, p_space text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.resolve_ready_clock_principal(p_tenant text, p_world text, p_timeline text, p_space text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.retire_done_schedules() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.retire_expired_schedules(p_tenant text, p_timeline text, p_partition text, p_commands integer) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.retire_expired_schedules(p_tenant text, p_timeline text, p_partition text, p_commands integer) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.snapshot_due_partitions(p_compatibility jsonb, p_interval bigint, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.snapshot_due_partitions(p_compatibility jsonb, p_interval bigint, p_limit integer) TO clockgrove_runtime;

GRANT SELECT,INSERT,DELETE ON TABLE clockgrove.clock_admissions TO clockgrove_runtime;

GRANT SELECT,INSERT,UPDATE ON TABLE clockgrove.partition_schedules TO clockgrove_runtime;

GRANT SELECT,INSERT,UPDATE ON TABLE clockgrove.partition_states TO clockgrove_runtime;

GRANT SELECT,INSERT,DELETE ON TABLE clockgrove.partition_state_rows TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.snapshots TO clockgrove_runtime;

-- The maintenance role cannot delete a live base used by an active or retained fork.
CREATE FUNCTION clockgrove.keep_pinned_snapshot() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF NOT clockgrove.expiring_worlds(OLD.tenant_id) AND EXISTS (SELECT 1 FROM clockgrove.fork_manifests m WHERE m.tenant_id=OLD.tenant_id
      AND m.world_id=OLD.world_id AND m.parent_timeline_id=OLD.timeline_id
      AND m.manifest->'baseSnapshots' @> jsonb_build_array(jsonb_build_object('snapshotId',OLD.snapshot_id))) THEN
    RAISE EXCEPTION 'a retained branch pins this live snapshot' USING ERRCODE='CG006';
  END IF;
  RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.keep_pinned_snapshot() FROM PUBLIC;
CREATE TRIGGER snapshots_keep_pinned BEFORE DELETE ON clockgrove.snapshots
  FOR EACH ROW EXECUTE FUNCTION clockgrove.keep_pinned_snapshot();
