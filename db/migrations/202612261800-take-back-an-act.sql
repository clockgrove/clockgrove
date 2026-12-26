-- Undo in a private world (issue 2172): the same statements as db/schema/30_undo.sql, after the functions
-- that now name the journal by its table. Private worlds that exist can go back from here on.

-- Whether this transaction is restoring a world: `take_back` (30_undo.sql) says so, and only the
-- schema's owner may. Rows then go back to what they were, so the rules on how they may go forward do
-- not apply: every trigger on a store that goes back asks this first.
CREATE FUNCTION clockgrove.taking_back() RETURNS boolean
LANGUAGE sql STABLE SET search_path TO pg_catalog AS $$
  SELECT CASE WHEN coalesce(current_setting('app.taking_back', true), '') = '' THEN false
    ELSE current_user = pg_get_userbyid((SELECT nspowner FROM pg_namespace WHERE nspname = 'clockgrove'))
      AND current_setting('app.taking_back', true) = pg_current_xact_id()::text END
$$;
REVOKE ALL ON FUNCTION clockgrove.taking_back() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.taking_back() TO clockgrove_runtime;

ALTER TABLE clockgrove.events RENAME TO journal_events;
-- As a new database names them.
DO $$
DECLARE one text;
BEGIN
  FOR one IN SELECT conname FROM pg_constraint WHERE conrelid = 'clockgrove.journal_events'::regclass AND contype = 'n' LOOP
    EXECUTE format('ALTER TABLE clockgrove.journal_events RENAME CONSTRAINT %I TO %I', one, 'journal_' || one);
  END LOOP;
END $$;

-- What a moderator reviews, an erasure looks for and an expiry deletes is the record, in play or not.
DO $$
DECLARE one regprocedure;
BEGIN
  FOR one IN SELECT p.oid FROM pg_proc p WHERE p.pronamespace = 'clockgrove'::regnamespace AND p.proname = ANY (ARRAY[
      'about_erased_media', 'begin_media_deletion', 'deletable_brought_media',
      'delete_kept_worlds', 'desk_withdraws', 'erased_brought_things', 'forget_brought_media', 'forget_gone_media',
      'played_media_words', 'expire_idle_worlds', 'retire_physical_branch']) ORDER BY p.proname LOOP
    EXECUTE regexp_replace(pg_get_functiondef(one), 'clockgrove\.events\M', 'clockgrove.journal_events', 'g');
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION clockgrove.append_command(p_request jsonb, p_failure_stage text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_tenant text := clockgrove.runtime_tenant_id();
  v_open jsonb := nullif(current_setting('app.journal_command', true), '')::jsonb;
  v_command_id text := p_request->>'commandId';
  v_visitor_decision jsonb := nullif(v_open->'visitorDecision', 'null'::jsonb);
  v_denial text := p_request->>'visitorDenial';
  v_outcome text := p_request->>'outcome';
  v_world text;
  v_timeline text;
  v_decision_id text;
  v_partition text;
  v_space text;
  v_state jsonb := p_request->'state';
  v_schedules jsonb := p_request->'schedules';
  v_continuation jsonb;
  v_rows jsonb;
  v_row jsonb;
  committed_events jsonb := '[]'::jsonb;
  committed_result jsonb;
  recorded_at text;
  dispatch jsonb;
  matched integer;
  actual_revision bigint;
  colliding text;
  v_event_ids text[];
  v_event_count integer;
  v_stream_bases jsonb;
  v_partition_bases jsonb;
  v_positions bigint[];
BEGIN
  IF v_open IS NULL OR v_tenant IS NULL OR v_command_id IS NULL
     OR v_open->>'tenantId' IS DISTINCT FROM v_tenant
     OR v_open->>'commandId' IS DISTINCT FROM v_command_id THEN
    RAISE EXCEPTION 'no journal command is open for this request' USING ERRCODE = '22023';
  END IF;
  v_world := v_open->>'worldId';
  v_timeline := v_open->>'timelineId';
  v_decision_id := v_open->>'authorityDecisionId';
  v_partition := v_open#>>'{route,partitionId}';
  v_space := v_open#>>'{route,spaceId}';
  IF v_outcome IS NULL OR v_outcome NOT IN ('committed', 'rejected')
     OR jsonb_typeof(p_request->'events') IS DISTINCT FROM 'array'
     OR jsonb_typeof(p_request->'dispatches') IS DISTINCT FROM 'array'
     OR NOT p_request ? 'stableResult' OR NOT p_request ? 'projectionDelta'
     OR (v_outcome = 'rejected' AND (
       jsonb_array_length(p_request->'events') <> 0
       OR jsonb_array_length(p_request->'dispatches') <> 0 OR v_state IS NOT NULL
       OR v_schedules IS NOT NULL))
     OR (v_outcome = 'committed'
       AND (v_open->'basisRevision' IS NOT NULL AND jsonb_typeof(v_open->'basisRevision') <> 'null')
         <> (v_state IS NOT NULL))
     OR (v_state IS NOT NULL) <> (v_schedules IS NOT NULL)
     OR (v_schedules IS NOT NULL AND (
       jsonb_typeof(v_schedules->'done') IS DISTINCT FROM 'array'
       OR jsonb_typeof(v_schedules->'put') IS DISTINCT FROM 'array')) THEN
    RAISE EXCEPTION 'malformed journal append' USING ERRCODE = '22023';
  END IF;
  IF p_failure_stage IS NOT NULL AND p_failure_stage NOT IN (
    'after-receipt', 'after-head-locks', 'after-events', 'after-dispatches', 'after-schedules',
    'after-state', 'before-commit'
  ) THEN
    RAISE EXCEPTION 'unknown journal failure stage' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM clockgrove.command_receipts AS receipt
   WHERE receipt.tenant_id = v_tenant AND receipt.command_id = v_command_id
     AND receipt.status = 'pending'
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no journal command is open for this request' USING ERRCODE = '22023';
  END IF;

  IF v_denial IS NOT NULL AND (
      v_visitor_decision IS NULL OR v_outcome <> 'rejected' OR NOT clockgrove.visitor_denial_known(v_denial)
  ) THEN
    RAISE EXCEPTION 'invalid visitor denial' USING ERRCODE = '22023';
  END IF;
  IF v_visitor_decision IS NOT NULL THEN
    INSERT INTO clockgrove.authority_decisions (
      tenant_id, authority_decision_id, command_id, outcome, world_id, timeline_id, action_id,
      attribution, inputs, reason_code
    ) VALUES (
      v_tenant, v_decision_id, v_command_id, CASE WHEN v_denial IS NULL THEN 'allow' ELSE 'deny' END,
      v_world, v_timeline, v_visitor_decision->>'actionId', v_visitor_decision->'attribution',
      ((v_visitor_decision->'inputs') - 'mobility' - 'referee')
        || CASE WHEN p_request ? 'referee'
          THEN jsonb_build_object('referee', p_request->'referee') ELSE '{}'::jsonb END
        || CASE WHEN p_request ? 'mobility'
        THEN jsonb_build_object('mobility', p_request->'mobility') ELSE '{}'::jsonb END, v_denial
    );
  END IF;

  IF v_outcome = 'rejected' THEN
    committed_result := jsonb_build_object(
      'receiptVersion', 2, 'value', p_request->'stableResult', 'events', '[]'::jsonb,
      'projectionDelta', p_request->'projectionDelta', 'outcome', 'rejected'
    );
    UPDATE clockgrove.command_receipts AS receipt
       SET status = 'rejected', result = committed_result,
           authority_decision_id = v_decision_id, committed_at = statement_timestamp()
     WHERE receipt.tenant_id = v_tenant AND receipt.command_id = v_command_id;
    IF p_failure_stage = 'before-commit' THEN
      RAISE EXCEPTION 'injected failure before commit';
    END IF;
    PERFORM set_config('app.journal_command', '', true);
    RETURN committed_result;
  END IF;

  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_request->'events') AS proposed(event)
     WHERE proposed.event#>>'{attribution,authorityDecisionId}' IS DISTINCT FROM v_decision_id
  ) THEN
    RAISE EXCEPTION 'event draft seals another authority decision' USING ERRCODE = 'CG007';
  END IF;
  -- Drafts stay inside the lock set taken by begin_command; a transaction never widens it.
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_request->'events') AS proposed(event)
     WHERE NOT (v_open->'partitions') ? (proposed.event->>'partitionId')
        OR NOT (v_open->'streams') ? (proposed.event->>'streamId')
  ) THEN
    RAISE EXCEPTION 'event draft is outside the locked heads' USING ERRCODE = 'CG005';
  END IF;
  -- Validate each draft against its authoritative current stream/partition route.
  SELECT count(*) INTO matched
    FROM jsonb_array_elements(p_request->'events') AS proposed(event)
    JOIN clockgrove.streams AS head
      ON head.tenant_id = v_tenant AND head.world_id = v_world AND head.timeline_id = v_timeline
     AND head.partition_id = proposed.event->>'partitionId'
     AND head.space_id = proposed.event->>'spaceId'
     AND head.stream_id = proposed.event->>'streamId'
   WHERE proposed.event->>'schemaVersion' = '2' AND proposed.event ? 'eventId'
     AND proposed.event ? 'type' AND proposed.event ? 'attribution'
     AND proposed.event ? 'policyVersions' AND proposed.event ? 'privacyClass'
     AND proposed.event ? 'payloadHash' AND proposed.event ? 'payload';
  IF matched <> jsonb_array_length(p_request->'events') THEN
    RAISE EXCEPTION 'event draft failed authoritative route validation' USING ERRCODE = 'CG005';
  END IF;
  -- An event ID is unique per tenant: one already committed, or repeated in this batch, is a stable
  -- collision error rather than a unique violation. A concurrent insert of the same ID still raises
  -- 23505, which the adapter maps to the same error.
  -- One unique-index probe per draft: the LIMIT keeps the lateral lookup parameterized, so the
  -- planner cannot hash the tenant's whole event history (#663). The probe compares plain text
  -- from an array, not a jsonb expression: row security runs its policy before any qual that is
  -- not leakproof, so `event_id = event->>'eventId'` would filter after the policy instead of
  -- probing the (tenant_id, event_id) key (#1002).
  v_event_ids := ARRAY(SELECT proposed.event->>'eventId'
                         FROM jsonb_array_elements(p_request->'events') AS proposed(event));
  SELECT proposed.event_id INTO colliding
    FROM unnest(v_event_ids) AS proposed(event_id)
    CROSS JOIN LATERAL (
      SELECT 1 FROM clockgrove.journal_events AS existing
       WHERE existing.tenant_id = v_tenant AND existing.event_id = proposed.event_id
       LIMIT 1
    ) AS hit
   LIMIT 1;
  IF colliding IS NULL THEN
    SELECT proposed.event->>'eventId' INTO colliding
      FROM jsonb_array_elements(p_request->'events') AS proposed(event)
     GROUP BY proposed.event->>'eventId' HAVING count(*) > 1
     LIMIT 1;
  END IF;
  IF colliding IS NOT NULL THEN
    RAISE EXCEPTION 'event ID already exists' USING ERRCODE = 'CG010', DETAIL = colliding;
  END IF;

  -- Allocate distinct local sequences and append immutable semantic bytes, set-based: each head
  -- row moves once by its draft count, journal positions are drawn in one statement and assigned in
  -- draft order, and every event is inserted by one statement. The values equal those of one draft
  -- at a time in draft order (stream and partition sequences count up per head in draft order).
  v_event_count := jsonb_array_length(p_request->'events');
  IF v_event_count > 0 THEN
    WITH drafts AS (
      SELECT proposed.event FROM jsonb_array_elements(p_request->'events') AS proposed(event)
    ), counts AS (
      SELECT event->>'partitionId' AS partition_id, event->>'spaceId' AS space_id,
             event->>'streamId' AS stream_id, count(*) AS drafted
        FROM drafts GROUP BY 1, 2, 3
    ), moved AS (
      UPDATE clockgrove.streams AS head SET current_sequence = head.current_sequence + counts.drafted
        FROM counts
       WHERE head.tenant_id = v_tenant AND head.timeline_id = v_timeline
         AND head.partition_id = counts.partition_id AND head.space_id = counts.space_id
         AND head.stream_id = counts.stream_id
      RETURNING head.partition_id, head.space_id, head.stream_id,
                head.current_sequence - counts.drafted AS base
    )
    SELECT jsonb_object_agg(jsonb_build_array(partition_id, space_id, stream_id)::text, base),
           count(*)
      INTO v_stream_bases, matched
      FROM moved;
    IF matched <> (
      SELECT count(DISTINCT (proposed.event->>'partitionId', proposed.event->>'spaceId',
                             proposed.event->>'streamId'))
        FROM jsonb_array_elements(p_request->'events') AS proposed(event)
    ) THEN
      RAISE EXCEPTION 'event draft failed authoritative route validation' USING ERRCODE = 'CG005';
    END IF;
    WITH drafts AS (
      SELECT proposed.event FROM jsonb_array_elements(p_request->'events') AS proposed(event)
    ), counts AS (
      SELECT event->>'partitionId' AS partition_id, event->>'spaceId' AS space_id,
             count(*) AS drafted
        FROM drafts GROUP BY 1, 2
    ), moved AS (
      UPDATE clockgrove.timeline_partitions AS head
         SET head_sequence = head.head_sequence + counts.drafted
        FROM counts
       WHERE head.tenant_id = v_tenant AND head.timeline_id = v_timeline
         AND head.partition_id = counts.partition_id AND head.space_id = counts.space_id
      RETURNING head.partition_id, head.space_id, head.head_sequence - counts.drafted AS base
    )
    SELECT jsonb_object_agg(jsonb_build_array(partition_id, space_id)::text, base), count(*)
      INTO v_partition_bases, matched
      FROM moved;
    IF matched <> (
      SELECT count(DISTINCT (proposed.event->>'partitionId', proposed.event->>'spaceId'))
        FROM jsonb_array_elements(p_request->'events') AS proposed(event)
    ) THEN
      RAISE EXCEPTION 'event draft failed authoritative route validation' USING ERRCODE = 'CG005';
    END IF;
    SELECT array_agg(drawn.position ORDER BY drawn.position) INTO v_positions
      FROM (
        SELECT nextval(pg_get_serial_sequence('clockgrove.journal_events', 'journal_position')) AS position
          FROM generate_series(1, v_event_count)
      ) AS drawn;
    recorded_at := to_char(transaction_timestamp() AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
    WITH drafts AS (
      SELECT proposed.event AS draft, proposed.ordinality AS ordinal
        FROM jsonb_array_elements(p_request->'events') WITH ORDINALITY AS proposed(event, ordinality)
    ), numbered AS (
      SELECT draft, ordinal,
        (v_stream_bases->>jsonb_build_array(
            draft->>'partitionId', draft->>'spaceId', draft->>'streamId')::text)::bigint
          + row_number() OVER (
            PARTITION BY draft->>'partitionId', draft->>'spaceId', draft->>'streamId'
            ORDER BY ordinal) AS stream_sequence,
        (v_partition_bases->>jsonb_build_array(draft->>'partitionId', draft->>'spaceId')::text)::bigint
          + row_number() OVER (
            PARTITION BY draft->>'partitionId', draft->>'spaceId' ORDER BY ordinal)
          AS partition_sequence,
        v_positions[ordinal] AS journal_position
        FROM drafts
    ), built AS (
      SELECT draft, ordinal, stream_sequence, partition_sequence, journal_position,
        jsonb_build_object(
          'envelopeVersion', 3, 'schemaVersion', 2, 'eventId', draft->>'eventId', 'type', draft->>'type',
          'tenantId', v_tenant, 'worldId', v_world, 'timelineId', v_timeline,
          'partitionId', draft->>'partitionId', 'streamId', draft->>'streamId',
          'streamSequence', stream_sequence::text, 'partitionSequence', partition_sequence::text,
          'simulationTime', draft->>'simulationTime',
          'recordedAt', recorded_at, 'commandId', v_command_id,
          'correlationId', draft->>'correlationId', 'attribution', draft->'attribution',
          'policyVersions', draft->'policyVersions', 'privacyClass', draft->>'privacyClass',
          'payloadHash', draft->>'payloadHash', 'payload', draft->'payload'
        )
        || CASE WHEN draft ? 'causationId' THEN jsonb_build_object('causationId', draft->>'causationId') ELSE '{}'::jsonb END
        || CASE WHEN draft ? 'actor' THEN jsonb_build_object('actor', draft->'actor') ELSE '{}'::jsonb END
        || CASE WHEN draft ? 'principalId' THEN jsonb_build_object('principalId', draft->>'principalId') ELSE '{}'::jsonb END
        || CASE WHEN draft ? 'decisionTraceId' THEN jsonb_build_object('decisionTraceId', draft->>'decisionTraceId') ELSE '{}'::jsonb END
        || CASE WHEN draft ? 'ruleFiringId' THEN jsonb_build_object('ruleFiringId', draft->>'ruleFiringId') ELSE '{}'::jsonb END
          AS canonical_event
        FROM numbered
    ), inserted AS (
      INSERT INTO clockgrove.events (
        event_id, tenant_id, world_id, timeline_id, partition_id, space_id, stream_id,
        stream_sequence, partition_sequence, journal_position, event_type, schema_version,
        simulation_time, recorded_at, command_id, correlation_id, causation_id, principal_id,
        actor_id, privacy_class, payload_hash, attribution, actor_address, policy_versions,
        payload, event_bytes
      ) OVERRIDING SYSTEM VALUE
      SELECT draft->>'eventId', v_tenant, v_world, v_timeline, draft->>'partitionId',
        draft->>'spaceId', draft->>'streamId', stream_sequence, partition_sequence,
        journal_position, draft->>'type', 2, (draft->>'simulationTime')::bigint,
        recorded_at::timestamptz, v_command_id, draft->>'correlationId', draft->>'causationId',
        draft->>'principalId', draft#>>'{actor,id}', draft->>'privacyClass',
        draft->>'payloadHash', draft->'attribution', draft->'actor', draft->'policyVersions',
        draft->'payload', convert_to(canonical_event::text, 'UTF8')
        FROM built
       ORDER BY ordinal
      RETURNING 1
    )
    SELECT jsonb_agg(canonical_event ORDER BY ordinal), (SELECT count(*) FROM inserted)
      INTO committed_events, matched
      FROM built;
    IF matched <> v_event_count THEN
      RAISE EXCEPTION 'journal append inserted % of % events', matched, v_event_count;
    END IF;
  END IF;
  IF p_failure_stage = 'after-events' THEN RAISE EXCEPTION 'injected failure after events'; END IF;

  -- Outbox intent.
  FOR dispatch IN SELECT value FROM jsonb_array_elements(p_request->'dispatches') LOOP
    INSERT INTO clockgrove.event_dispatches (
      tenant_id, world_id, timeline_id, partition_id, space_id, dispatch_id,
      event_id, channel, status, privacy_class, payload
    )
    SELECT v_tenant, v_world, v_timeline, event.partition_id, event.space_id,
      dispatch->>'dispatchId', dispatch->>'eventId', dispatch->>'channel', 'pending',
      dispatch->>'privacyClass', dispatch->'payload'
      FROM clockgrove.events AS event
     WHERE event.tenant_id = v_tenant AND event.command_id = v_command_id
       AND event.event_id = dispatch->>'eventId';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'dispatch does not reference this command event' USING ERRCODE = '23503';
    END IF;
  END LOOP;
  IF p_failure_stage = 'after-dispatches' THEN
    RAISE EXCEPTION 'injected failure after dispatches';
  END IF;

  -- Schedule mutations on the command's partition: occurrences that left the queue first, then the
  -- new or changed ones, so the pending indexes never see two live entries for one ID or tuple.
  IF v_schedules IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_schedules->'done') AS done(entry)
       WHERE NOT EXISTS (
         SELECT 1 FROM clockgrove.partition_schedules AS schedule
          WHERE schedule.tenant_id = v_tenant AND schedule.timeline_id = v_timeline
            AND schedule.partition_id = v_partition AND schedule.status = 'pending'
            AND schedule.schedule_id = done.entry->>'scheduleId'
            AND schedule.idempotency_key = done.entry->>'idempotencyKey'
       )
    ) THEN
      RAISE EXCEPTION 'schedule mutation names no pending occurrence' USING ERRCODE = 'CG011';
    END IF;
    UPDATE clockgrove.partition_schedules AS schedule
       SET status = 'done', completed_by_command_id = v_command_id,
           updated_at = statement_timestamp()
      FROM jsonb_array_elements(v_schedules->'done') AS done(entry)
     WHERE schedule.tenant_id = v_tenant AND schedule.timeline_id = v_timeline
       AND schedule.partition_id = v_partition AND schedule.status = 'pending'
       AND schedule.schedule_id = done.entry->>'scheduleId'
       AND schedule.idempotency_key = done.entry->>'idempotencyKey';
    INSERT INTO clockgrove.partition_schedules AS schedule (
      tenant_id, world_id, timeline_id, partition_id, space_id, schedule_id, idempotency_key,
      owner_partition_id, due_at, priority, tie_break_key, kind, payload_version, catch_up_class,
      supersedes, item, item_hash, status, scheduled_by_command_id
    )
    SELECT v_tenant, v_world, v_timeline, v_partition, v_space, put.item->>'scheduleId',
      put.item->>'idempotencyKey', put.item->>'ownerPartitionId', (put.item->>'dueAt')::bigint,
      (put.item->>'priority')::bigint, put.item->>'tieBreakKey', put.item->>'kind',
      (put.item->>'payloadVersion')::integer, put.item->>'catchUpClass', put.item->>'supersedes',
      put.item->'item', put.item->>'itemHash', 'pending', v_command_id
      FROM jsonb_array_elements(v_schedules->'put') AS put(item)
    ON CONFLICT (tenant_id, timeline_id, partition_id, schedule_id, idempotency_key) DO UPDATE
       SET owner_partition_id = excluded.owner_partition_id, due_at = excluded.due_at,
           priority = excluded.priority, tie_break_key = excluded.tie_break_key,
           kind = excluded.kind, payload_version = excluded.payload_version,
           catch_up_class = excluded.catch_up_class, supersedes = excluded.supersedes,
           item = excluded.item, item_hash = excluded.item_hash, status = 'pending',
           scheduled_by_command_id = excluded.scheduled_by_command_id,
           completed_by_command_id = NULL, updated_at = statement_timestamp();
  END IF;
  IF p_failure_stage = 'after-schedules' THEN
    RAISE EXCEPTION 'injected failure after schedules';
  END IF;

  -- The partition state, written against the revision begin_command locked, now covers the head,
  -- with the continuation of an incomplete kernel result (or none).
  IF v_state IS NOT NULL THEN
    v_continuation := v_state->'continuation';
    v_rows := v_state->'rows';
    IF jsonb_typeof(v_state->'document') IS DISTINCT FROM 'array'
       OR v_state->>'revision' IS NULL OR v_state->>'simulationTime' IS NULL
       OR v_state->>'documentHash' IS NULL OR v_state->>'stateHash' IS NULL
       OR jsonb_typeof(v_rows->'put') IS DISTINCT FROM 'array'
       OR jsonb_typeof(v_rows->'removed') IS DISTINCT FROM 'array'
       OR (jsonb_typeof(v_continuation) IS DISTINCT FROM 'null'
         AND jsonb_typeof(v_continuation) IS DISTINCT FROM 'object') THEN
      RAISE EXCEPTION 'malformed partition state' USING ERRCODE = '22023';
    END IF;
    IF jsonb_typeof(v_continuation) = 'null' THEN
      v_continuation := NULL;
    END IF;
    UPDATE clockgrove.partition_states AS state
       SET revision = (v_state->>'revision')::bigint,
           simulation_time = (v_state->>'simulationTime')::bigint,
           document_version = 3,
           document = v_state->'document',
           document_hash = v_state->>'documentHash',
           state_hash = v_state->>'stateHash',
           continuation = v_continuation->'document',
           continuation_hash = v_continuation->>'documentHash',
           continuation_command_id = v_continuation->>'commandId',
           covered_head_sequence = head.head_sequence,
           updated_at = statement_timestamp()
      FROM clockgrove.timeline_partitions AS head
     WHERE state.tenant_id = v_tenant AND state.world_id = v_world
       AND state.timeline_id = v_timeline AND state.partition_id = v_partition
       AND state.space_id = v_space
       AND state.revision = (v_open->>'basisRevision')::bigint
       AND head.tenant_id = state.tenant_id AND head.timeline_id = state.timeline_id
       AND head.partition_id = state.partition_id;
    IF NOT FOUND THEN
      SELECT state.revision INTO actual_revision FROM clockgrove.partition_states AS state
       WHERE state.tenant_id = v_tenant AND state.timeline_id = v_timeline
         AND state.partition_id = v_partition;
      RAISE EXCEPTION 'partition revision conflict' USING ERRCODE = 'CG003',
        DETAIL = (v_open->>'basisRevision') || ':' || coalesce(actual_revision::text, '0');
    END IF;
    -- Only the world rows the act changed: each leaves, and a changed or new one returns. One key
    -- lookup each, since a join with the changes may scan every row the table holds.
    FOR v_row IN SELECT entry FROM jsonb_array_elements((v_rows->'removed') || (v_rows->'put')) AS entry LOOP
      DELETE FROM clockgrove.partition_state_rows AS held
       WHERE held.tenant_id = v_tenant AND held.timeline_id = v_timeline
         AND held.partition_id = v_partition
         AND held.collection = v_row->>0 AND held.row_key = v_row->>1;
      IF NOT FOUND AND jsonb_array_length(v_row) = 2 THEN
        RAISE EXCEPTION 'partition state change removes a row it does not hold' USING ERRCODE = '22023';
      END IF;
    END LOOP;
    INSERT INTO clockgrove.partition_state_rows
      (tenant_id, timeline_id, partition_id, collection, row_key, value)
    SELECT v_tenant, v_timeline, v_partition, entry->>0, entry->>1, entry->2
      FROM jsonb_array_elements(v_rows->'put') AS entry;
  END IF;
  IF p_failure_stage = 'after-state' THEN RAISE EXCEPTION 'injected failure after state'; END IF;

  -- Persist the complete stable response and the decision reference before the caller commits.
  committed_result := jsonb_build_object(
    'receiptVersion', 2, 'value', p_request->'stableResult', 'events',
    CASE WHEN v_visitor_decision IS NULL AND NOT (p_request ? 'privateResponses')
              AND NOT committed_events @> '[{"type": "visitor.holding"}]' THEN committed_events ELSE (
      SELECT coalesce(jsonb_agg(event ORDER BY ordinal), '[]'::jsonb)
        FROM jsonb_array_elements(committed_events) WITH ORDINALITY AS visible(event, ordinal)
       WHERE (event->>'type' NOT IN ('visitor.sense','visitor.hearing','visitor.holding')
           OR v_visitor_decision IS NULL AND NOT committed_events @> '[{"type": "visitor.holding"}]')
         AND NOT (coalesce(p_request->'privateResponses', '[]'::jsonb) ? (event->>'eventId'))
    ) END,
    'projectionDelta', p_request->'projectionDelta'
  );
  UPDATE clockgrove.command_receipts AS receipt
     SET status = 'committed',
         canonical_event_ids = ARRAY(
           SELECT event->>'eventId' FROM jsonb_array_elements(committed_events) AS event
         ),
         result = committed_result, authority_decision_id = v_decision_id,
         committed_at = statement_timestamp()
   WHERE receipt.tenant_id = v_tenant AND receipt.command_id = v_command_id;
  IF p_failure_stage = 'before-commit' THEN RAISE EXCEPTION 'injected failure before commit'; END IF;
  PERFORM set_config('app.journal_command', '', true);
  RETURN committed_result;
END;
$$;

CREATE OR REPLACE FUNCTION clockgrove.commit_place_batch(p_place jsonb, p_acts jsonb, p_writes jsonb, p_captures json, p_failure_stage text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_tenant text := p_place->>'tenantId';
  v_world text := p_place->>'worldId';
  v_timeline text := p_place->>'timelineId';
  v_partition text := p_place->>'partitionId';
  v_space text := p_place->>'spaceId';
  v_stream text := p_place->>'streamId';
  v_state clockgrove.partition_states%ROWTYPE;
  v_new jsonb := p_writes->'state';
  v_head bigint;
  v_stream_head bigint;
  v_epoch integer;
  v_content text;
  v_act jsonb;
  v_caller jsonb;
  v_classes jsonb := '[]'::jsonb;
  v_class text;
  v_events integer;
  v_positions bigint[];
  v_recorded_at text;
  v_fault record;
  v_matched integer;
  v_unsent integer;
BEGIN
  IF v_tenant IS NULL OR v_world IS NULL OR v_timeline IS NULL OR v_partition IS NULL
     OR v_space IS NULL OR v_stream IS NULL
     OR jsonb_typeof(p_acts) IS DISTINCT FROM 'array' OR jsonb_array_length(p_acts) = 0
     OR jsonb_typeof(p_writes->'callers') IS DISTINCT FROM 'array'
     OR jsonb_typeof(p_writes->'dispatches') IS DISTINCT FROM 'array'
     OR jsonb_typeof(p_writes->'records') IS DISTINCT FROM 'array'
     OR json_typeof(p_captures) IS DISTINCT FROM 'array'
     OR p_place->>'generation' IS NULL OR p_place->>'revision' IS NULL
     OR p_place->>'headSequence' IS NULL
     -- Either may be null, but not missing.
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_acts) AS acts(act)
                 WHERE NOT act ?& ARRAY['stableResult', 'projectionDelta']) THEN
    RAISE EXCEPTION 'malformed place batch' USING ERRCODE = '22023';
  END IF;
  IF p_failure_stage IS NOT NULL AND p_failure_stage <> 'before-commit' THEN
    RAISE EXCEPTION 'unknown place batch failure stage' USING ERRCODE = '22023';
  END IF;
  -- The place is read and locked under the first act's authorization, as its lone command would.
  PERFORM set_config('app.tenant_id', v_tenant, true),
          set_config('lock_timeout', coalesce(p_place->>'lockTimeoutMs', '3000') || 'ms', true),
          set_config('application_name',
            coalesce(p_acts#>>'{0,correlationId}', current_setting('application_name')), true);
  PERFORM clockgrove.install_place_caller(p_writes#>ARRAY['callers', p_acts#>>'{0,by}']);
  SELECT head.head_sequence, head.routing_epoch INTO v_head, v_epoch
    FROM clockgrove.timeline_partitions AS head
   WHERE head.tenant_id = v_tenant AND head.timeline_id = v_timeline AND head.partition_id = v_partition
   FOR UPDATE;
  SELECT stream.current_sequence INTO v_stream_head
    FROM clockgrove.streams AS stream
   WHERE stream.tenant_id = v_tenant AND stream.world_id = v_world AND stream.timeline_id = v_timeline
     AND stream.partition_id = v_partition AND stream.space_id = v_space AND stream.stream_id = v_stream
   FOR UPDATE;
  SELECT * INTO v_state FROM clockgrove.partition_states AS state
   WHERE state.tenant_id = v_tenant AND state.world_id = v_world AND state.timeline_id = v_timeline
     AND state.partition_id = v_partition AND state.space_id = v_space
   FOR UPDATE;
  IF NOT FOUND OR v_head IS NULL OR v_stream_head IS NULL THEN
    RAISE EXCEPTION 'journal route not found' USING ERRCODE = 'CG005';
  END IF;
  -- Heads and state first, then world and timeline, in the order a lone command takes them.
  -- A rule control or ecology intervention orders its event with physical commands in every
  -- partition of the world, so a batch holding one takes the world row as its lone command would.
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_acts) AS acts(act)
              WHERE act->>'commandType' IN ('DisableRule', 'EnableRule', 'EcologyIntervention')) THEN
    PERFORM 1 FROM clockgrove.worlds AS world
      JOIN clockgrove.timelines AS timeline USING (tenant_id, world_id)
     WHERE world.tenant_id = v_tenant AND world.world_id = v_world AND timeline.timeline_id = v_timeline
       AND world.lifecycle_status = 'ready' AND timeline.state = 'active' AND timeline.kind = 'live'
     FOR NO KEY UPDATE OF world FOR SHARE OF timeline;
  ELSE
    PERFORM 1 FROM clockgrove.worlds AS world
      JOIN clockgrove.timelines AS timeline USING (tenant_id, world_id)
     WHERE world.tenant_id = v_tenant AND world.world_id = v_world AND timeline.timeline_id = v_timeline
       AND world.lifecycle_status = 'ready' AND timeline.state = 'active' AND timeline.kind = 'live'
     FOR SHARE OF world, timeline;
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'journal route not found' USING ERRCODE = 'CG005';
  END IF;
  SELECT installation.content_hash INTO v_content
    FROM clockgrove_birth.pack_installations AS installation
   WHERE installation.tenant_id = v_tenant AND installation.world_id = v_world;
  IF v_state.clock_owner_generation::text IS DISTINCT FROM p_place->>'generation'
     OR v_state.revision::text IS DISTINCT FROM p_place->>'revision'
     OR v_head::text IS DISTINCT FROM p_place->>'headSequence'
     OR v_content IS DISTINCT FROM p_place->>'packContentHash'
     -- What can change without a new revision or head: an eventless chunk's continuation, the policy.
     OR v_state.continuation_hash IS DISTINCT FROM p_place->>'continuationHash'
     OR v_state.continuation_command_id IS DISTINCT FROM p_place->>'continuationCommandId'
     -- By value: the owner names a policy it wrote itself as its own canonical JSON.
     OR v_state.clock_policy IS DISTINCT FROM (p_place->>'clockPolicy')::jsonb
     OR (p_place ? 'routingEpoch' AND v_epoch::text IS DISTINCT FROM p_place->>'routingEpoch') THEN
    RAISE EXCEPTION 'place_stale' USING ERRCODE = 'CG040',
      DETAIL = jsonb_build_object('generation', v_state.clock_owner_generation::text,
        'revision', v_state.revision::text, 'headSequence', v_head::text)::text;
  END IF;
  -- An actor's learned cognition changes only with one of these events, whose sequence only grows,
  -- or when the world forgets a deleted thing, whose count only grows: so their sum tells either.
  -- Read as the world's owner reads it; each act below installs its own caller again.
  IF p_place ? 'learned' THEN
    PERFORM set_config('app.privacy_ceiling',
              p_writes#>>ARRAY['callers', p_acts#>>'{0,by}', 'ownerCeiling'], true),
            set_config('app.world_step', v_world, true),
            set_config('app.world_step_timeline', v_timeline, true);
    IF EXISTS (
      SELECT 1 FROM jsonb_to_recordset(p_place->'learned') AS held(actor_id text, version text)
       WHERE held.version IS DISTINCT FROM (
         SELECT (coalesce(max(learned.actor_sequence), 0) + clockgrove.media_epoch(v_tenant, v_world))::text
           FROM clockgrove.cognitive_events AS learned
          WHERE learned.tenant_id = v_tenant AND learned.world_id = v_world
            AND learned.timeline_id = v_timeline AND learned.actor_id = held.actor_id
            AND learned.event_type = ANY (ARRAY['BeliefRevised'::text, 'ConsolidationRecorded'::text,
              'EpisodeAccessibilityChanged'::text, 'EpisodeRecorded'::text]))
    ) THEN
      RAISE EXCEPTION 'place_stale' USING ERRCODE = 'CG040',
        DETAIL = jsonb_build_object('revision', v_state.revision::text)::text;
    END IF;
  END IF;

  -- Each act is what `begin_command` and `append_command` take: this place's, allowed, sealing its own
  -- decision, on the revision the act before it left, within what it expects.
  SELECT * INTO v_fault FROM (
    SELECT act.n, act."commandId" AS command_id, act.expected,
           -- The fence above holds for this place only: every act must target it.
           act.target->>'tenantId' IS DISTINCT FROM v_tenant
             OR act.target->>'worldId' IS DISTINCT FROM v_world
             OR act.target->>'timelineId' IS DISTINCT FROM v_timeline
             OR act.route->>'partitionId' IS DISTINCT FROM v_partition
             OR act.route->>'spaceId' IS DISTINCT FROM v_space
             OR act.route->>'streamId' IS DISTINCT FROM v_stream AS outside,
           p_writes#>ARRAY['callers', act.by::text] IS NULL
             OR act."commandId" IS NULL OR act."commandBytes" IS NULL OR act."correlationId" IS NULL
             OR jsonb_typeof(act.attribution) IS DISTINCT FROM 'object'
             OR act.attribution->>'causalRootActionId' IS NULL
             OR jsonb_typeof(act.expected) IS DISTINCT FROM 'object'
             OR act.decision->'version' IS DISTINCT FROM '1'::jsonb
             OR act.decision->>'authorityDecisionId' IS NULL
             OR act.decision->>'outcome' IS DISTINCT FROM 'allow'
             OR act.decision->>'tenantId' IS DISTINCT FROM v_tenant
             OR act.decision->>'worldId' IS DISTINCT FROM v_world
             OR act.decision->>'timelineId' IS DISTINCT FROM v_timeline
             OR act.decision->>'commandId' IS DISTINCT FROM act."commandId"
             OR act.decision->'attribution' IS DISTINCT FROM act.attribution
             OR act.decision->>'actionId' IS DISTINCT FROM act.attribution->>'causalRootActionId'
             OR jsonb_typeof(act.decision->'inputs') IS DISTINCT FROM 'object'
             OR jsonb_typeof(act.decision->'reasonCode') = 'string'
             OR jsonb_typeof(act.events) IS DISTINCT FROM 'array'
             OR act.outcome IS NULL OR act.outcome NOT IN ('committed', 'rejected')
             OR (act.outcome = 'committed') <> (act.revision IS NOT NULL)
             OR (act.outcome = 'rejected' AND jsonb_array_length(act.events) <> 0)
             OR (act."visitorDenial" IS NOT NULL AND (act.visitor IS NULL OR act.outcome <> 'rejected'
               OR NOT clockgrove.visitor_denial_known(act."visitorDenial"))) AS malformed,
           act."basisRevision" IS DISTINCT FROM act.basis AS stale,
           (act.expected->>'streamSequence')::bigint
             <> v_stream_head + act.before AS stream_moved, v_stream_head + act.before AS stream_at,
           (act.expected->>'partitionRevision')::bigint <> act.basis AS revision_moved, act.basis,
           (act.expected->>'routingEpoch')::integer <> v_epoch AS epoch_moved
      FROM (
        SELECT entry.*, item.n,
               coalesce(max(entry.revision) OVER (
                 ORDER BY item.n ROWS UNBOUNDED PRECEDING EXCLUDE CURRENT ROW
               ), v_state.revision) AS basis,
               coalesce(sum(jsonb_array_length(entry.events)) OVER (
                 ORDER BY item.n ROWS UNBOUNDED PRECEDING EXCLUDE CURRENT ROW
               ), 0) AS before
          FROM jsonb_array_elements(p_acts) WITH ORDINALITY AS item(act, n)
          CROSS JOIN LATERAL jsonb_to_recordset(jsonb_build_array(item.act)) AS entry(
                 "commandId" text, "commandBytes" text, by integer, target jsonb, route jsonb,
                 expected jsonb, attribution jsonb, "correlationId" text, decision jsonb, outcome text,
                 "visitorDenial" text, visitor jsonb, "basisRevision" bigint, revision bigint,
                 events jsonb, "stableResult" jsonb, "projectionDelta" jsonb)
      ) AS act
  ) AS checked
   WHERE outside OR malformed OR stale OR stream_moved OR revision_moved OR epoch_moved
   ORDER BY n LIMIT 1;
  IF FOUND THEN
    IF v_fault.outside THEN
      RAISE EXCEPTION 'place act outside its place' USING ERRCODE = '22023';
    ELSIF v_fault.malformed THEN
      RAISE EXCEPTION 'malformed place act %', v_fault.command_id USING ERRCODE = '22023';
    ELSIF v_fault.stale THEN
      RAISE EXCEPTION 'place_stale' USING ERRCODE = 'CG040',
        DETAIL = jsonb_build_object('revision', v_fault.basis::text)::text;
    ELSIF v_fault.stream_moved THEN
      RAISE EXCEPTION 'stream revision conflict' USING ERRCODE = 'CG002',
        DETAIL = (v_fault.expected->>'streamSequence') || ':' || v_fault.stream_at;
    ELSIF v_fault.revision_moved THEN
      RAISE EXCEPTION 'partition revision conflict' USING ERRCODE = 'CG003',
        DETAIL = (v_fault.expected->>'partitionRevision') || ':' || v_fault.basis;
    END IF;
    RAISE EXCEPTION 'routing epoch conflict' USING ERRCODE = 'CG004',
      DETAIL = (v_fault.expected->>'routingEpoch') || ':' || v_epoch;
  END IF;
  -- An act that has a receipt was decided or claimed before: it runs alone and finds it.
  SELECT act.command_id, act.bytes IS DISTINCT FROM encode(found.command_bytes, 'hex') AS reused
    INTO v_fault
    FROM (SELECT item->>'commandId' AS command_id, item->>'commandBytes' AS bytes, n
            FROM jsonb_array_elements(p_acts) WITH ORDINALITY AS acts(item, n) OFFSET 0) AS act
    CROSS JOIN LATERAL (
      SELECT receipt.command_bytes FROM clockgrove.command_receipts AS receipt
       WHERE receipt.tenant_id = v_tenant AND receipt.command_id = act.command_id LIMIT 1) AS found
   ORDER BY act.n LIMIT 1;
  IF FOUND THEN
    IF v_fault.reused THEN
      RAISE EXCEPTION 'command ID reused with different bytes' USING ERRCODE = 'CG001';
    END IF;
    RAISE EXCEPTION 'place act already decided' USING ERRCODE = 'CG041', DETAIL = v_fault.command_id;
  END IF;

  -- Row security, once for each caller and append ceiling in the batch and not once a row: under each,
  -- the function every policy below calls says whether it may write each privacy class its acts write.
  -- The rows then go in together, under a ceiling of exactly the classes that passed.
  FOR v_caller IN
    -- An act's classes are told apart before they are joined to it: a long advance is megabytes, which a
    -- join of its events to the whole act would copy once an event.
    WITH act AS MATERIALIZED (
      SELECT n, item->>'by' AS by, item->'evidence' AS evidence
        FROM jsonb_array_elements(p_acts) WITH ORDINALITY AS acts(item, n)
    ), written AS MATERIALIZED (
      SELECT acts.n, event->>'privacyClass' AS class
        FROM jsonb_array_elements(p_acts) WITH ORDINALITY AS acts(item, n)
        CROSS JOIN LATERAL jsonb_array_elements(acts.item->'events') AS event
      UNION
      SELECT (dispatch->>'act')::bigint, dispatch->>'privacyClass'
        FROM jsonb_array_elements(p_writes->'dispatches') AS dispatch
    )
    SELECT jsonb_build_object('by', act.by, 'evidence', act.evidence, 'classes',
             coalesce(jsonb_agg(DISTINCT written.class) FILTER (WHERE written.class IS NOT NULL), '[]'))
      FROM act LEFT JOIN written USING (n)
     GROUP BY act.by, act.evidence
  LOOP
    PERFORM clockgrove.install_place_caller(p_writes#>ARRAY['callers', v_caller->>'by']);
    -- What a visitor sensed, heard or holds unseen is private evidence, appended under that ceiling alone.
    IF v_caller->'evidence' = 'true'::jsonb THEN
      PERFORM set_config('app.privacy_ceiling',
        '{"version":1,"allowedCategories":["public_scene","operator_evidence"]}', true);
    END IF;
    IF NOT clockgrove.has_runtime_context(v_tenant) THEN
      RAISE EXCEPTION 'place act caller has no context' USING ERRCODE = '42501';
    END IF;
    FOR v_class IN SELECT jsonb_array_elements_text(v_caller->'classes') LOOP
      IF NOT clockgrove.runtime_can_access(v_tenant, v_class) THEN
        RAISE EXCEPTION 'place act writes above its privacy ceiling' USING ERRCODE = '42501';
      END IF;
      IF NOT v_classes ? v_class THEN v_classes := v_classes || to_jsonb(v_class); END IF;
    END LOOP;
  END LOOP;
  PERFORM set_config('app.privacy_ceiling',
    jsonb_build_object('version', 1, 'allowedCategories', v_classes)::text, true);

  SELECT coalesce(sum(jsonb_array_length(act->'events')), 0) INTO v_events
    FROM jsonb_array_elements(p_acts) AS acts(act);
  SELECT array_agg(drawn.position ORDER BY drawn.position) INTO v_positions
    FROM (SELECT nextval(pg_get_serial_sequence('clockgrove.journal_events', 'journal_position')) AS position
            FROM generate_series(1, v_events)) AS drawn;
  v_recorded_at := to_char(transaction_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  -- Every act's receipt, decision, events and outbox intent: the rows a lone command writes, in one
  -- statement, so each act's finished receipt is written once. Events are numbered in act order.
  WITH act AS MATERIALIZED (
    SELECT item, n, item->>'commandId' AS command_id, item->'decision' AS decision,
           item#>>'{decision,authorityDecisionId}' AS decision_id, item ? 'visitor' AS visits,
           item->>'outcome' AS outcome, decode(item->>'commandBytes', 'hex') AS bytes
      FROM jsonb_array_elements(p_acts) WITH ORDINALITY AS acts(item, n)
  ), numbered AS MATERIALIZED (
    SELECT act.n, act.command_id, act.decision_id, drafts.draft,
           row_number() OVER (ORDER BY act.n, drafts.ordinal) AS k
      FROM act CROSS JOIN LATERAL jsonb_array_elements(act.item->'events')
             WITH ORDINALITY AS drafts(draft, ordinal)
  ), built AS MATERIALIZED (
    SELECT n, command_id, draft, k,
      jsonb_build_object(
        'envelopeVersion', 3, 'schemaVersion', 2, 'eventId', draft->>'eventId', 'type', draft->>'type',
        'tenantId', v_tenant, 'worldId', v_world, 'timelineId', v_timeline,
        'partitionId', v_partition, 'streamId', v_stream,
        'streamSequence', (v_stream_head + k)::text, 'partitionSequence', (v_head + k)::text,
        'simulationTime', draft->>'simulationTime',
        'recordedAt', v_recorded_at, 'commandId', command_id,
        'correlationId', draft->>'correlationId', 'attribution', draft->'attribution',
        'policyVersions', draft->'policyVersions', 'privacyClass', draft->>'privacyClass',
        'payloadHash', draft->>'payloadHash', 'payload', draft->'payload'
      )
      || CASE WHEN draft ? 'causationId' THEN jsonb_build_object('causationId', draft->>'causationId') ELSE '{}'::jsonb END
      || CASE WHEN draft ? 'actor' THEN jsonb_build_object('actor', draft->'actor') ELSE '{}'::jsonb END
      || CASE WHEN draft ? 'principalId' THEN jsonb_build_object('principalId', draft->>'principalId') ELSE '{}'::jsonb END
      || CASE WHEN draft ? 'decisionTraceId' THEN jsonb_build_object('decisionTraceId', draft->>'decisionTraceId') ELSE '{}'::jsonb END
      || CASE WHEN draft ? 'ruleFiringId' THEN jsonb_build_object('ruleFiringId', draft->>'ruleFiringId') ELSE '{}'::jsonb END
        AS canonical_event
      FROM numbered
     -- A draft for another route, of another version or sealing another decision is left out here, and
     -- the count below refuses the batch.
     WHERE draft->>'partitionId' = v_partition AND draft->>'spaceId' = v_space
       AND draft->>'streamId' = v_stream AND draft->>'schemaVersion' = '2'
       AND draft#>>'{attribution,authorityDecisionId}' = decision_id
  ), gathered AS (
    SELECT n, jsonb_agg(canonical_event ORDER BY k) AS events,
           jsonb_agg(canonical_event ORDER BY k)
             FILTER (WHERE draft->>'type' NOT IN ('visitor.sense', 'visitor.hearing', 'visitor.holding')) AS visible,
           bool_or(draft->>'type' = 'visitor.holding') AS deals,
           array_agg(draft->>'eventId' ORDER BY k) AS ids
      FROM built GROUP BY n
  ), decided AS MATERIALIZED (
    SELECT act.*, coalesce(gathered.ids, '{}') AS ids,
      jsonb_build_object('receiptVersion', 2, 'value', item->'stableResult',
        'events', coalesce(CASE WHEN visits OR gathered.deals THEN gathered.visible ELSE gathered.events END, '[]'::jsonb),
        'projectionDelta', item->'projectionDelta')
      || CASE WHEN outcome = 'rejected' THEN '{"outcome": "rejected"}'::jsonb ELSE '{}'::jsonb END AS result
      FROM act LEFT JOIN gathered USING (n)
  ), receipts AS (
    INSERT INTO clockgrove.command_receipts (
      tenant_id, command_id, request_hash, command_bytes, target_address, status, canonical_event_ids,
      result, committed_at, provenance, attribution, action_id, correlation_id, trace_id, causation_id,
      expected, authority_decision_id, routed_space_id
    )
    SELECT v_tenant, command_id, 'sha256:' || encode(sha256(bytes), 'hex'), bytes, item->'target',
      outcome, ids, result, statement_timestamp(), 'attributed', item->'attribution',
      item#>>'{attribution,causalRootActionId}', item->>'correlationId',
      coalesce(item->>'traceId', replace(gen_random_uuid()::text, '-', '')),
      item->>'causationId', item->'expected', decision_id, v_space
      FROM decided ORDER BY n
  ), decisions AS (
    INSERT INTO clockgrove.authority_decisions (
      tenant_id, authority_decision_id, command_id, outcome, world_id, timeline_id, action_id,
      attribution, inputs, reason_code
    )
    SELECT v_tenant, decision_id, command_id,
      CASE WHEN item->>'visitorDenial' IS NULL THEN 'allow' ELSE 'deny' END, v_world, v_timeline,
      decision->>'actionId', decision->'attribution',
      CASE WHEN visits THEN (decision->'inputs') - 'mobility' - 'referee'
          || CASE WHEN item ? 'referee' THEN jsonb_build_object('referee', item->'referee') ELSE '{}'::jsonb END
          || CASE WHEN item ? 'mobility' THEN jsonb_build_object('mobility', item->'mobility') ELSE '{}'::jsonb END
        ELSE decision->'inputs' END,
      item->>'visitorDenial'
      FROM act ORDER BY n
  ), appended AS (
    INSERT INTO clockgrove.events (
      event_id, tenant_id, world_id, timeline_id, partition_id, space_id, stream_id,
      stream_sequence, partition_sequence, journal_position, event_type, schema_version,
      simulation_time, recorded_at, command_id, correlation_id, causation_id, principal_id,
      actor_id, privacy_class, payload_hash, attribution, actor_address, policy_versions,
      payload, event_bytes
    ) OVERRIDING SYSTEM VALUE
    SELECT draft->>'eventId', v_tenant, v_world, v_timeline, v_partition, v_space, v_stream,
      v_stream_head + k, v_head + k, v_positions[k], draft->>'type', 2,
      (draft->>'simulationTime')::bigint, v_recorded_at::timestamptz, command_id,
      draft->>'correlationId', draft->>'causationId', draft->>'principalId', draft#>>'{actor,id}',
      draft->>'privacyClass', draft->>'payloadHash', draft->'attribution', draft->'actor',
      draft->'policyVersions', draft->'payload', convert_to(canonical_event::text, 'UTF8')
      FROM built ORDER BY k
  ), outbox AS (
    INSERT INTO clockgrove.event_dispatches (
      tenant_id, world_id, timeline_id, partition_id, space_id, dispatch_id,
      event_id, channel, status, privacy_class, payload
    )
    SELECT v_tenant, v_world, v_timeline, v_partition, v_space, dispatch->>'dispatchId',
      dispatch->>'eventId', dispatch->>'channel', 'pending', dispatch->>'privacyClass',
      dispatch->'payload'
      FROM jsonb_array_elements(p_writes->'dispatches') AS dispatch
  )
  SELECT (SELECT count(*) FROM built),
         (SELECT count(*) FROM jsonb_array_elements(p_writes->'dispatches') AS dispatch
           WHERE NOT EXISTS (SELECT 1 FROM built WHERE built.n = (dispatch->>'act')::bigint
                               AND built.draft->>'eventId' = dispatch->>'eventId'))
    INTO v_matched, v_unsent;
  IF v_matched <> v_events THEN
    RAISE EXCEPTION 'event draft failed authoritative route validation' USING ERRCODE = 'CG005';
  END IF;
  IF v_unsent > 0 THEN
    RAISE EXCEPTION 'dispatch does not reference its act''s event' USING ERRCODE = '23503';
  END IF;

  -- The owner's connection keeps its plans, foreign-key checks' among them. Those made while a database
  -- is new find any index on the tenant as good as the row's own key, and then read every row the tenant
  -- has. So they are made afresh each time the place's journal has doubled.
  IF floor(log(2, v_head + v_events + 1)) > floor(log(2, v_head + 1)) THEN
    DISCARD PLANS;
  END IF;

  -- The heads and the place itself move once, to where the last act left them.
  IF v_events > 0 THEN
    UPDATE clockgrove.streams AS head SET current_sequence = v_stream_head + v_events
     WHERE head.tenant_id = v_tenant AND head.timeline_id = v_timeline
       AND head.partition_id = v_partition AND head.space_id = v_space AND head.stream_id = v_stream;
    UPDATE clockgrove.timeline_partitions AS head SET head_sequence = v_head + v_events
     WHERE head.tenant_id = v_tenant AND head.timeline_id = v_timeline
       AND head.partition_id = v_partition AND head.space_id = v_space;
  END IF;
  IF coalesce(jsonb_typeof(v_new) = 'object', false) <> EXISTS (
       SELECT 1 FROM jsonb_array_elements(p_acts) AS act WHERE act->>'outcome' = 'committed')
     OR (jsonb_typeof(v_new) = 'object' AND (
       v_new->>'revision' IS DISTINCT FROM (
         SELECT max((act->>'revision')::bigint)::text FROM jsonb_array_elements(p_acts) AS act)
       OR jsonb_typeof(v_new->'document') IS DISTINCT FROM 'array'
       OR v_new->>'simulationTime' IS NULL OR v_new->>'documentHash' IS NULL
       OR v_new->>'stateHash' IS NULL
       OR jsonb_typeof(v_new->'rows'->'put') IS DISTINCT FROM 'array'
       OR jsonb_typeof(v_new->'rows'->'removed') IS DISTINCT FROM 'array'
       OR jsonb_typeof(v_new->'rows'->'dropped') IS DISTINCT FROM 'array'
       OR jsonb_typeof(v_new->'schedules'->'done') IS DISTINCT FROM 'array'
       OR jsonb_typeof(v_new->'schedules'->'put') IS DISTINCT FROM 'array'
       OR jsonb_typeof(v_new->'schedules'->'completers') IS DISTINCT FROM 'number'
       OR NOT v_new ? 'continuation'
       OR jsonb_typeof(v_new->'continuation') NOT IN ('null', 'object'))) THEN
    RAISE EXCEPTION 'malformed partition state' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(v_new) = 'object' THEN
    PERFORM set_config('clockgrove.batch_retires_schedules', 'on', true);
    -- Occurrences the queue held before the batch leave it first, then the new or changed ones go in as
    -- the batch left them, so the pending indexes never see two live entries for one ID or tuple.
    UPDATE clockgrove.partition_schedules AS schedule
       SET status = 'done', completed_by_command_id = done.entry->>'by',
           updated_at = statement_timestamp()
      FROM jsonb_array_elements(v_new->'schedules'->'done') AS done(entry)
     WHERE schedule.tenant_id = v_tenant AND schedule.timeline_id = v_timeline
       AND schedule.partition_id = v_partition AND schedule.status = 'pending'
       AND schedule.schedule_id = done.entry->>'scheduleId'
       AND schedule.idempotency_key = done.entry->>'idempotencyKey';
    GET DIAGNOSTICS v_matched = ROW_COUNT;
    IF v_matched <> jsonb_array_length(v_new->'schedules'->'done') THEN
      RAISE EXCEPTION 'schedule mutation names no pending occurrence' USING ERRCODE = 'CG011';
    END IF;
    -- Each act that completed an occurrence retires as much as it would alone, whichever rows are left
    -- to show it: one act's occurrence may be put or completed again by a later one.
    PERFORM clockgrove.retire_expired_schedules(v_tenant, v_timeline, v_partition,
      (v_new->'schedules'->>'completers')::integer);
    INSERT INTO clockgrove.partition_schedules AS schedule (
      tenant_id, world_id, timeline_id, partition_id, space_id, schedule_id, idempotency_key,
      owner_partition_id, due_at, priority, tie_break_key, kind, payload_version, catch_up_class,
      supersedes, item, item_hash, status, scheduled_by_command_id, completed_by_command_id
    )
    SELECT v_tenant, v_world, v_timeline, v_partition, v_space, put.item->>'scheduleId',
      put.item->>'idempotencyKey', put.item->>'ownerPartitionId', (put.item->>'dueAt')::bigint,
      (put.item->>'priority')::bigint, put.item->>'tieBreakKey', put.item->>'kind',
      (put.item->>'payloadVersion')::integer, put.item->>'catchUpClass', put.item->>'supersedes',
      put.item->'item', put.item->>'itemHash',
      CASE WHEN put.item ? 'doneBy' THEN 'done' ELSE 'pending' END, put.item->>'by',
      put.item->>'doneBy'
      FROM jsonb_array_elements(v_new->'schedules'->'put') AS put(item)
    ON CONFLICT (tenant_id, timeline_id, partition_id, schedule_id, idempotency_key) DO UPDATE
       SET owner_partition_id = excluded.owner_partition_id, due_at = excluded.due_at,
           priority = excluded.priority, tie_break_key = excluded.tie_break_key,
           kind = excluded.kind, payload_version = excluded.payload_version,
           catch_up_class = excluded.catch_up_class, supersedes = excluded.supersedes,
           item = excluded.item, item_hash = excluded.item_hash, status = excluded.status,
           scheduled_by_command_id = excluded.scheduled_by_command_id,
           completed_by_command_id = excluded.completed_by_command_id,
           updated_at = statement_timestamp();
    UPDATE clockgrove.partition_states AS state
       SET revision = (v_new->>'revision')::bigint,
           simulation_time = (v_new->>'simulationTime')::bigint,
           document_version = 3,
           document = v_new->'document',
           document_hash = v_new->>'documentHash',
           state_hash = v_new->>'stateHash',
           continuation = nullif(v_new->'continuation', 'null'::jsonb)->'document',
           continuation_hash = v_new->'continuation'->>'documentHash',
           continuation_command_id = v_new->'continuation'->>'commandId',
           covered_head_sequence = v_head + v_events,
           updated_at = statement_timestamp()
     WHERE state.tenant_id = v_tenant AND state.timeline_id = v_timeline
       AND state.partition_id = v_partition;
    -- Each changed world row leaves, and a changed or new one returns as the batch left it. A row the
    -- batch both made and took away (`dropped`) may never have been stored. One key lookup each, since
    -- a join with the changes may scan every row the table holds.
    FOR v_act IN SELECT entry FROM jsonb_array_elements(v_new->'rows'->'removed') AS entry LOOP
      DELETE FROM clockgrove.partition_state_rows AS held
       WHERE held.tenant_id = v_tenant AND held.timeline_id = v_timeline
         AND held.partition_id = v_partition
         AND held.collection = v_act->>0 AND held.row_key = v_act->>1;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'partition state change removes a row it does not hold' USING ERRCODE = '22023';
      END IF;
    END LOOP;
    FOR v_act IN SELECT entry FROM jsonb_array_elements((v_new->'rows'->'dropped') || (v_new->'rows'->'put')) AS entry LOOP
      DELETE FROM clockgrove.partition_state_rows AS held
       WHERE held.tenant_id = v_tenant AND held.timeline_id = v_timeline
         AND held.partition_id = v_partition
         AND held.collection = v_act->>0 AND held.row_key = v_act->>1;
    END LOOP;
    INSERT INTO clockgrove.partition_state_rows
      (tenant_id, timeline_id, partition_id, collection, row_key, value)
    SELECT v_tenant, v_timeline, v_partition, entry->>0, entry->>1, entry->2
      FROM jsonb_array_elements(v_new->'rows'->'put') AS entry;
  END IF;

  -- What the acts' routine decisions read, for each caller under the world owner's ceiling.
  FOR v_caller IN
    SELECT to_jsonb(capture.by) FROM json_to_recordset(p_captures) AS capture(by integer)
    UNION SELECT entry->'by' FROM jsonb_array_elements(p_writes->'records') AS entry
  LOOP
    PERFORM clockgrove.install_place_caller(p_writes#>ARRAY['callers', v_caller#>>'{}']);
    PERFORM set_config('app.privacy_ceiling', p_writes#>>ARRAY['callers', v_caller#>>'{}', 'ownerCeiling'], true),
            set_config('app.world_step', v_world, true),
            set_config('app.world_step_timeline', v_timeline, true);
    -- A capture is written as its difference from an earlier one, which must be here as it was then.
    IF EXISTS (
      SELECT 1 FROM json_to_recordset(p_captures) AS item(by integer, prior_command_id text,
             prior_draft_index integer, prior_hash text, links integer)
       WHERE item.by = (v_caller#>>'{}')::integer AND item.prior_hash IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM clockgrove.decision_utility_inputs AS prior
            WHERE prior.tenant_id = v_tenant AND prior.command_id = item.prior_command_id
              AND prior.draft_index = item.prior_draft_index AND prior.timeline_id = v_timeline
              AND prior.partition_id = v_partition AND prior.input_hash = item.prior_hash
              AND prior.links = item.links - 1)
    ) THEN
      RAISE EXCEPTION 'place_stale' USING ERRCODE = 'CG040',
        DETAIL = jsonb_build_object('revision', v_state.revision::text)::text;
    END IF;
    INSERT INTO clockgrove.decision_utility_inputs
      (tenant_id, timeline_id, partition_id, command_id, draft_index, principal_id,
       authority_decision_id, document, input_hash, prior_command_id, prior_draft_index,
       links)
    SELECT v_tenant, v_timeline, v_partition, item.command_id, item.draft_index,
           clockgrove.runtime_principal_id(), item.decision_id, item.document, item.hash,
           item.prior_command_id, item.prior_draft_index, item.links
      FROM json_to_recordset(p_captures) AS item(by integer, command_id text,
           decision_id text, draft_index integer, document json, hash text,
           prior_command_id text, prior_draft_index integer, links integer)
     WHERE item.by = (v_caller#>>'{}')::integer;
    INSERT INTO clockgrove.decision_cognition_reads
      (tenant_id, timeline_id, partition_id, command_id, draft_index, object_id, simulation_time,
       privacy_class, document_version, document, reads_hash, principal_id, authority_decision_id)
    SELECT v_tenant, v_timeline, v_partition, item.command_id, item.draft_index,
           item.object_id, item.simulation_time::bigint, 'private_cognition', item.document_version,
           item.document, item.reads_hash, clockgrove.runtime_principal_id(), item.decision_id
      FROM jsonb_to_recordset(p_writes->'records') AS item(by jsonb, command_id text,
           decision_id text, draft_index integer, object_id text, simulation_time text,
           document_version integer, document jsonb, reads_hash text)
     WHERE item.by = v_caller;
  END LOOP;
  -- What an act read that can change without the place is checked under its own caller, and what only it
  -- writes beside its rows is written, in act order. Any of these refuses the whole batch.
  FOR v_act IN
    SELECT act FROM jsonb_array_elements(p_acts) WITH ORDINALITY AS acts(act, n)
     WHERE act ?| ARRAY['visitor', 'reached', 'bringing', 'absent', 'proposal', 'clockPolicy', 'graph']
     ORDER BY n
  LOOP
    v_caller := p_writes#>ARRAY['callers', v_act->>'by'];
    PERFORM clockgrove.install_place_caller(v_caller);
    -- The memberships read here stay locked until the batch commits, as a lone visitor command's do.
    IF v_act ? 'visitor' AND NOT clockgrove.visitor_authorized(v_tenant, v_world, v_timeline, v_partition,
         v_space, v_act#>>'{visitor,membershipId}', v_act#>>'{visitor,personaId}',
         ARRAY(SELECT jsonb_array_elements_text(v_act#>'{visitor,roles}'))) THEN
      RAISE EXCEPTION 'place act must run alone' USING ERRCODE = 'CG041',
        DETAIL = v_act->>'commandId';
    END IF;
    -- A listener of a physical act is judged for that act's own open command, as `begin_command` opens it.
    IF v_act ? 'reached' THEN
      PERFORM set_config('app.journal_command', jsonb_build_object('commandId', v_act->>'commandId',
        'authorityDecisionId', v_act#>>'{decision,authorityDecisionId}',
        'route', jsonb_build_object('partitionId', v_partition, 'spaceId', v_space),
        'basisRevision', v_act->>'basisRevision')::text, true);
    END IF;
    IF v_act ? 'reached' AND EXISTS (
         SELECT 1 FROM jsonb_to_recordset(v_act->'reached') AS other(event_id text, authorized boolean)
          WHERE other.authorized IS DISTINCT FROM clockgrove.visitor_authorized(v_tenant, v_world,
            v_timeline, v_partition, v_space, v_act#>>'{visitor,membershipId}',
            v_act#>>'{visitor,personaId}', NULL, other.event_id)) THEN
      RAISE EXCEPTION 'place_stale' USING ERRCODE = 'CG040',
        DETAIL = jsonb_build_object('revision', v_act->>'basisRevision')::text;
    END IF;
    -- An item is erased under this lock (`PostgreSqlMediaItems`), so it is brought first or not at all.
    IF v_act ? 'bringing' THEN
      PERFORM pg_advisory_xact_lock_shared(hashtextextended(
        'media_desk_items/' || v_tenant || '/' || v_world || '/' || (v_act#>>'{bringing,item}'), 1926));
    END IF;
    IF v_act ? 'bringing' AND NOT EXISTS (
         SELECT 1 FROM clockgrove.media_desk_items AS desk
          WHERE desk.tenant_id = v_tenant AND desk.world_id = v_world
            AND desk.item_id = v_act#>>'{bringing,item}' AND desk.kind = v_act#>>'{bringing,kind}'
            AND desk.state IN ('kept', 'words') AND desk.principal_id = clockgrove.runtime_principal_id()
            AND encode(sha256(convert_to(desk.words, 'UTF8')), 'hex') = v_act#>>'{bringing,wordsSha256}') THEN
      RAISE EXCEPTION 'place act must run alone' USING ERRCODE = 'CG041',
        DETAIL = v_act->>'commandId';
    END IF;
    -- What an act named and its owner did not find is refused; one that has come since runs alone.
    IF v_act#>'{absent,item}' IS NOT NULL AND EXISTS (
         SELECT 1 FROM clockgrove.media_desk_items AS desk
          WHERE desk.tenant_id = v_tenant AND desk.world_id = v_world
            AND desk.item_id = v_act#>>'{absent,item}' AND desk.state IN ('kept', 'words')
            AND desk.principal_id = clockgrove.runtime_principal_id()) THEN
      RAISE EXCEPTION 'place act must run alone' USING ERRCODE = 'CG041',
        DETAIL = v_act->>'commandId';
    END IF;
    IF v_act#>'{absent,lead}' IS NOT NULL THEN
      PERFORM set_config('app.privacy_ceiling', v_caller->>'ownerCeiling', true),
              set_config('app.world_step', v_world, true),
              set_config('app.world_step_timeline', v_timeline, true);
      -- As `readWitnessedLead` reads it.
      IF EXISTS (
           SELECT 1 FROM clockgrove.cognitive_events AS perceived
             JOIN clockgrove.events AS offered ON offered.tenant_id = perceived.tenant_id
              AND offered.event_id = perceived.payload->>'sourceEventId'
            WHERE perceived.tenant_id = v_tenant AND perceived.world_id = v_world
              AND perceived.timeline_id = v_timeline
              AND perceived.actor_id = v_act#>>'{absent,lead,recipientId}'
              AND perceived.event_id = v_act#>>'{absent,lead,perceptionId}'
              AND perceived.event_type = 'PerceptionRecorded' AND perceived.schema_version = 2
              AND perceived.payload->>'sourceEventType' = 'social.lead-offered'
              AND perceived.payload->>'detailLevel' = 'full'
              AND perceived.payload->'perceived'->>'actorId' = v_act#>>'{absent,lead,guideId}'
              AND perceived.payload->'perceived'->>'targetId' = v_act#>>'{absent,lead,recipientId}'
              AND offered.world_id = v_world AND offered.timeline_id = v_timeline
              AND offered.partition_id = v_partition
              AND offered.command_id = v_act#>>'{absent,lead,invitationId}'
              AND offered.event_type = 'social.lead-offered') THEN
        RAISE EXCEPTION 'place act must run alone' USING ERRCODE = 'CG041',
          DETAIL = v_act->>'commandId';
      END IF;
      PERFORM clockgrove.install_place_caller(v_caller);
    END IF;
    IF v_act ? 'proposal' THEN
      PERFORM 1 FROM clockgrove.run_steps AS step
        JOIN clockgrove.agent_runs AS run USING (tenant_id, run_id, session_id)
        JOIN clockgrove.conversation_sessions AS session USING (tenant_id, session_id)
       WHERE step.tenant_id = v_tenant AND step.evaluation_id = v_act#>>'{proposal,evaluationId}'
         AND step.kind = 'policy_evaluation' AND step.outcome_code = 'evaluated'
         AND step.status = 'succeeded' AND step.policy_proposal_hash = v_act#>>'{proposal,hash}'
         AND run.world_id = v_world AND run.timeline_id = v_timeline AND run.partition_id = v_partition
         AND run.actor_id = v_act#>>'{proposal,actorId}'
         AND run.principal_id = clockgrove.runtime_principal_id()
         AND session.actor_id = run.actor_id AND session.world_id = run.world_id
         AND session.timeline_id = run.timeline_id AND session.state IN ('active', 'archived')
         AND clockgrove.runtime_actor_memory_reader(session.tenant_id, session.world_id,
           session.timeline_id, session.actor_id)
         FOR NO KEY UPDATE OF session;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'place act must run alone' USING ERRCODE = 'CG041',
          DETAIL = v_act->>'commandId';
      END IF;
    END IF;
    -- A clock control's policy, in the transaction that appends its change, as a lone command writes it.
    IF v_act ? 'clockPolicy' THEN
      UPDATE clockgrove.partition_states SET clock_policy = v_act->'clockPolicy'
       WHERE tenant_id = v_tenant AND timeline_id = v_timeline AND partition_id = v_partition;
    END IF;
    -- The graph its committed events project, as the world's system principal (issue 543).
    IF v_act ? 'graph' THEN
      PERFORM set_config('app.principal_id', 'system:world:' || v_world, true),
              set_config('app.privacy_ceiling', '{"version":1,"allowedCategories":["public_scene"]}', true);
      PERFORM clockgrove.project_world_graph(v_tenant, v_world, v_timeline, v_act->'graph');
    END IF;
  END LOOP;
  PERFORM set_config('app.journal_command', '', true);
  IF p_failure_stage = 'before-commit' THEN
    RAISE EXCEPTION 'injected failure before place batch commit';
  END IF;
  -- What only this transaction knows of the receipts it stored: the owner has the rest of each answer.
  RETURN jsonb_build_object('streamSequence', v_stream_head::text, 'recordedAt', v_recorded_at);
END;
$$;

CREATE OR REPLACE FUNCTION clockgrove.rebase_activation_order() RETURNS void
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'rebase_activation_order needs a read committed transaction'
      USING ERRCODE = '25000';
  END IF;
  LOCK TABLE clockgrove.journal_events, clockgrove.actor_activation_policies,
    clockgrove.member_feed_cursors IN EXCLUSIVE MODE;
  -- Administrative repair changes the coordinate system, not the member's read progress.
  -- The table lock excludes runtime writers while its monotonic guard is suspended.
  ALTER TABLE clockgrove.member_feed_cursors DISABLE TRIGGER guard_feed_cursor;
  WITH cursors AS (
    SELECT DISTINCT tenant_id, world_id, timeline_id,
      event_cursor_transaction AS transaction_id, event_cursor AS position
    FROM clockgrove.actor_activation_policies
    UNION
    SELECT tenant_id, world_id, timeline_id, transaction_id, journal_position
    FROM clockgrove.member_feed_cursors
  ), keys AS (
    -- A cursor sorts after an event with the same pair: that event is at, not below, the cursor.
    SELECT tenant_id, world_id, timeline_id, transaction_id, position, 1 AS is_cursor,
      NULL::text AS event_id
    FROM cursors
    UNION ALL
    SELECT tenant_id, world_id, timeline_id, transaction_id, journal_position, 0, event_id
    FROM clockgrove.journal_events
  ), ranked AS (
    SELECT keys.*, count(*) FILTER (WHERE is_cursor = 1) OVER (
      PARTITION BY tenant_id, world_id, timeline_id
      ORDER BY transaction_id, position, is_cursor ROWS UNBOUNDED PRECEDING) AS cursors_at_or_below
    FROM keys
  ), rebased_events AS (
    UPDATE clockgrove.journal_events AS e
    SET transaction_id = r.cursors_at_or_below::text::xid8
    FROM ranked AS r
    WHERE r.is_cursor = 0 AND e.tenant_id = r.tenant_id AND e.event_id = r.event_id
  ), rebased_member_cursors AS (
    UPDATE clockgrove.member_feed_cursors AS c
    SET transaction_id = (r.cursors_at_or_below - 1)::text::xid8,
      journal_position = (SELECT coalesce(max(journal_position), 0) FROM clockgrove.journal_events)
    FROM ranked AS r
    WHERE r.is_cursor = 1 AND c.tenant_id = r.tenant_id AND c.world_id = r.world_id
      AND c.timeline_id = r.timeline_id AND c.transaction_id = r.transaction_id
      AND c.journal_position = r.position
  )
  UPDATE clockgrove.actor_activation_policies AS p
  SET event_cursor_transaction = (r.cursors_at_or_below - 1)::text::xid8,
    event_cursor = (SELECT coalesce(max(journal_position), 0) FROM clockgrove.journal_events)
  FROM ranked AS r
  WHERE r.is_cursor = 1 AND p.tenant_id = r.tenant_id AND p.world_id = r.world_id
    AND p.timeline_id = r.timeline_id AND p.event_cursor_transaction = r.transaction_id
    AND p.event_cursor = r.position;
  ALTER TABLE clockgrove.member_feed_cursors ENABLE TRIGGER guard_feed_cursor;
  -- What undo notes is keyed by the old cluster's transactions, so no act before here can go back.
  DELETE FROM clockgrove.undo_requests;
  DELETE FROM clockgrove.undo_points;
  DELETE FROM clockgrove.undo_images;
END;
$$;

CREATE OR REPLACE FUNCTION clockgrove.delete_kept_worlds(t text, doomed text[]) RETURNS void
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  WITH d1 AS (DELETE FROM clockgrove.actor_activation_policies WHERE tenant_id = t AND world_id = ANY (doomed)),
  d2 AS (DELETE FROM clockgrove.actor_activations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d3 AS (DELETE FROM clockgrove.actor_beliefs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d4 AS (DELETE FROM clockgrove.actor_document_versions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d5 AS (DELETE FROM clockgrove.actor_documents WHERE tenant_id = t AND world_id = ANY (doomed)),
  d6 AS (DELETE FROM clockgrove.actor_mute_changes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d7 AS (DELETE FROM clockgrove.actor_mutes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d8 AS (DELETE FROM clockgrove.actor_policy_bindings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d9 AS (DELETE FROM clockgrove.actor_policy_retirements WHERE tenant_id = t AND world_id = ANY (doomed)),
  d10 AS (DELETE FROM clockgrove.actor_process_segments WHERE tenant_id = t AND process_id IN (SELECT process_id FROM clockgrove.actor_processes WHERE tenant_id = t AND world_id = ANY (doomed))),
  d11 AS (DELETE FROM clockgrove.actor_processes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d12 AS (DELETE FROM clockgrove.actor_relationships WHERE tenant_id = t AND world_id = ANY (doomed)),
  d13 AS (DELETE FROM clockgrove.actor_reply_shadow WHERE tenant_id = t AND world_id = ANY (doomed)),
  d14 AS (DELETE FROM clockgrove.agent_runs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d15 AS (DELETE FROM clockgrove.artifact_data_keys WHERE tenant_id = t AND world_id = ANY (doomed)),
  d16 AS (DELETE FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed)),
  d17 AS (DELETE FROM clockgrove.artifact_tombstones WHERE tenant_id = t AND world_id = ANY (doomed)),
  d18 AS (DELETE FROM clockgrove.authoring_workflow_events WHERE tenant_id = t AND authority_decision_id IN (SELECT authority_decision_id FROM clockgrove.authority_decisions WHERE tenant_id = t AND world_id = ANY (doomed))),
  d19 AS (DELETE FROM clockgrove.authoring_workflow_transitions WHERE tenant_id = t AND run_id IN (SELECT run_id FROM clockgrove.authoring_workflows WHERE tenant_id = t AND world_id = ANY (doomed))),
  d20 AS (DELETE FROM clockgrove.authoring_workflows WHERE tenant_id = t AND world_id = ANY (doomed)),
  d21 AS (DELETE FROM clockgrove.authority_decisions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d22 AS (DELETE FROM clockgrove.changeset_applications WHERE tenant_id = t AND (branch_timeline_id, changeset_id) IN (SELECT branch_timeline_id, changeset_id FROM clockgrove.changesets WHERE tenant_id = t AND world_id = ANY (doomed))),
  d23 AS (DELETE FROM clockgrove.changesets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d24 AS (DELETE FROM clockgrove.channel_bindings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d25 AS (DELETE FROM clockgrove.clock_admissions WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d26 AS (DELETE FROM clockgrove.cognitive_embeddings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d27 AS (DELETE FROM clockgrove.cognitive_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d28 AS (DELETE FROM clockgrove.cognitive_search WHERE tenant_id = t AND world_id = ANY (doomed)),
  d29 AS (DELETE FROM clockgrove.command_receipts WHERE tenant_id = t AND target_address ->> 'worldId' = ANY (doomed)),
  d30 AS (DELETE FROM clockgrove.compiled_policy_artifacts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d31 AS (DELETE FROM clockgrove.consolidation_jobs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d32 AS (DELETE FROM clockgrove.consolidation_wake_inputs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d33 AS (DELETE FROM clockgrove.context_manifests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d34 AS (DELETE FROM clockgrove.conversation_messages WHERE tenant_id = t AND (content_artifact_id, privacy_class) IN (SELECT artifact_id, privacy_class FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed))),
  d35 AS (DELETE FROM clockgrove.conversation_participants WHERE tenant_id = t AND session_id IN (SELECT session_id FROM clockgrove.conversation_sessions WHERE tenant_id = t AND world_id = ANY (doomed))),
  d36 AS (DELETE FROM clockgrove.conversation_sessions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d37 AS (DELETE FROM clockgrove.conversation_turn_fibers WHERE tenant_id = t AND world_id = ANY (doomed)),
  d38 AS (DELETE FROM clockgrove.conversation_turns WHERE tenant_id = t AND (session_id, input_sequence) IN (SELECT session_id, sequence FROM clockgrove.conversation_messages WHERE tenant_id = t AND (content_artifact_id, privacy_class) IN (SELECT artifact_id, privacy_class FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed)))),
  d39 AS (DELETE FROM clockgrove.decision_call_recoveries WHERE tenant_id = t AND world_id = ANY (doomed)),
  d40 AS (DELETE FROM clockgrove.decision_calls WHERE tenant_id = t AND world_id = ANY (doomed)),
  d41 AS (DELETE FROM clockgrove.decision_cognition_reads WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d42 AS (DELETE FROM clockgrove.decision_utility_inputs WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d43 AS (DELETE FROM clockgrove.deliveries WHERE tenant_id = t AND world_id = ANY (doomed)),
  d44 AS (DELETE FROM clockgrove.delivery_consent WHERE tenant_id = t AND world_id = ANY (doomed)),
  d45 AS (DELETE FROM clockgrove.delivery_sink_receipts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d46 AS (DELETE FROM clockgrove.document_change_sets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d47 AS (DELETE FROM clockgrove.effect_approvals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d48 AS (DELETE FROM clockgrove.effect_attempts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d49 AS (DELETE FROM clockgrove.effect_intents WHERE tenant_id = t AND world_id = ANY (doomed)),
  d50 AS (DELETE FROM clockgrove.effect_resolutions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d51 AS (DELETE FROM clockgrove.embedding_routes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d52 AS (DELETE FROM clockgrove.embedding_sweeps WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_taken_back AS (DELETE FROM clockgrove.taken_back WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_taken_back_rows AS (DELETE FROM clockgrove.taken_back_rows WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_undo_images AS (DELETE FROM clockgrove.undo_images WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d_undo_lines AS (DELETE FROM clockgrove.undo_lines WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_undo_points AS (DELETE FROM clockgrove.undo_points WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_undo_requests AS (DELETE FROM clockgrove.undo_requests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d53 AS (DELETE FROM clockgrove.event_dispatches WHERE tenant_id = t AND world_id = ANY (doomed)),
  d54 AS (DELETE FROM clockgrove.journal_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d55 AS (DELETE FROM clockgrove.feature_model_calls WHERE tenant_id = t AND world_id = ANY (doomed)),
  d56 AS (DELETE FROM clockgrove.field_guide_operations WHERE tenant_id = t AND proposal_artifact_id IN (SELECT artifact_id FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed))),
  d57 AS (DELETE FROM clockgrove.fork_manifests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d58 AS (DELETE FROM clockgrove.graph_claims WHERE tenant_id = t AND world_id = ANY (doomed)),
  d59 AS (DELETE FROM clockgrove.graph_edges WHERE tenant_id = t AND world_id = ANY (doomed)),
  d60 AS (DELETE FROM clockgrove.graph_evidence WHERE tenant_id = t AND world_id = ANY (doomed)),
  d61 AS (DELETE FROM clockgrove.graph_nodes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d62 AS (DELETE FROM clockgrove.graph_proposal_decisions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d63 AS (DELETE FROM clockgrove.graph_proposals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d64 AS (DELETE FROM clockgrove.graph_provider_refusals WHERE tenant_id = t AND request_id IN (SELECT request_id FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed))),
  d65 AS (DELETE FROM clockgrove.ingestion_chunks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d66 AS (DELETE FROM clockgrove.ingestion_deletions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d67 AS (DELETE FROM clockgrove.ingestion_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d68 AS (DELETE FROM clockgrove.ingestion_reconcile_picks WHERE tenant_id = t AND request_id IN (SELECT request_id FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed))),
  d69 AS (DELETE FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d70 AS (DELETE FROM clockgrove.inspector_accesses WHERE tenant_id = t AND world_id = ANY (doomed)),
  d71 AS (DELETE FROM clockgrove.mcp_bindings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d72 AS (DELETE FROM clockgrove.mcp_installations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d73 AS (DELETE FROM clockgrove.mcp_read_admissions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d74 AS (DELETE FROM clockgrove.mcp_read_retry_refusals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d75 AS (DELETE FROM clockgrove.mcp_read_switches WHERE tenant_id = t AND world_id = ANY (doomed)),
  d76 AS (DELETE FROM clockgrove.mcp_read_turn_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d77 AS (DELETE FROM clockgrove.media_deletions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d78 AS (DELETE FROM clockgrove.media_desk_consents WHERE tenant_id = t AND world_id = ANY (doomed)),
  d79_gone AS (DELETE FROM clockgrove.media_desk_gone WHERE tenant_id = t AND world_id = ANY (doomed)),
  d79 AS (DELETE FROM clockgrove.media_desk_items WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80 AS (DELETE FROM clockgrove.media_desk_tickets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_addresses AS (DELETE FROM clockgrove.member_news_addresses WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_news AS (DELETE FROM clockgrove.member_news WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_places AS (DELETE FROM clockgrove.member_news_places WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_signals AS (DELETE FROM clockgrove.member_news_signals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d81 AS (DELETE FROM clockgrove.media_forgettings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d82 AS (DELETE FROM clockgrove.media_forgotten_runs WHERE tenant_id = t AND world_id = ANY (doomed)),
  game_writings AS (DELETE FROM clockgrove.game_writings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d82_writings AS (DELETE FROM clockgrove.media_writings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d83 AS (DELETE FROM clockgrove.member_feed_cursors WHERE tenant_id = t AND world_id = ANY (doomed)),
  d84 AS (DELETE FROM clockgrove.model_breaker_transitions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d85 AS (DELETE FROM clockgrove.model_calls WHERE tenant_id = t AND world_id = ANY (doomed)),
  d86 AS (DELETE FROM clockgrove.model_delivery_heads WHERE tenant_id = t AND world_id = ANY (doomed)),
  d87 AS (DELETE FROM clockgrove.moderation_case_audit WHERE tenant_id = t AND world_id = ANY (doomed)),
  d88 AS (DELETE FROM clockgrove.moderation_case_evidence WHERE tenant_id = t AND world_id = ANY (doomed)),
  d89 AS (DELETE FROM clockgrove.moderation_case_grants WHERE tenant_id = t AND world_id = ANY (doomed)),
  d90 AS (DELETE FROM clockgrove.moderation_case_keys WHERE tenant_id = t AND world_id = ANY (doomed)),
  d91 AS (DELETE FROM clockgrove.moderation_case_widenings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d92 AS (DELETE FROM clockgrove.moderation_cases WHERE tenant_id = t AND world_id = ANY (doomed)),
  d93 AS (DELETE FROM clockgrove.moderation_eval_label_settings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d94 AS (DELETE FROM clockgrove.moderation_eval_labels WHERE tenant_id = t AND world_id = ANY (doomed)),
  d95 AS (DELETE FROM clockgrove.moderation_legal_holds WHERE tenant_id = t AND world_id = ANY (doomed)),
  d96 AS (DELETE FROM clockgrove.moderation_shadow WHERE tenant_id = t AND world_id = ANY (doomed)),
  d97 AS (DELETE FROM clockgrove.offer_presentations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d97_owners AS (DELETE FROM clockgrove.owner_placements WHERE tenant_id = t AND world_id = ANY (doomed)),
  d98 AS (DELETE FROM clockgrove.partition_cognition WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d99 AS (DELETE FROM clockgrove.partition_schedules WHERE tenant_id = t AND world_id = ANY (doomed)),
  d100 AS (DELETE FROM clockgrove.partition_state_rows WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d101 AS (DELETE FROM clockgrove.partition_states WHERE tenant_id = t AND world_id = ANY (doomed)),
  d102 AS (DELETE FROM clockgrove.perception_cursors WHERE tenant_id = t AND world_id = ANY (doomed)),
  d103 AS (DELETE FROM clockgrove.pilot_turn_budgets WHERE tenant_id = t AND session_id IN (SELECT session_id FROM clockgrove.conversation_sessions WHERE tenant_id = t AND world_id = ANY (doomed))),
  d104 AS (DELETE FROM clockgrove.pilot_world_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d105 AS (DELETE FROM clockgrove.preview_activity_receipts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d106 AS (DELETE FROM clockgrove.preview_installation_denials WHERE tenant_id = t AND world_id = ANY (doomed)),
  d107 AS (DELETE FROM clockgrove.preview_model_binding_denials WHERE tenant_id = t AND world_id = ANY (doomed)),
  d108 AS (DELETE FROM clockgrove.principal_sanction_journal WHERE tenant_id = t AND world_id = ANY (doomed)),
  d109 AS (DELETE FROM clockgrove.principal_sanction_statements WHERE tenant_id = t AND world_id = ANY (doomed)),
  d110 AS (DELETE FROM clockgrove.principal_sanctions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d111 AS (DELETE FROM clockgrove.promotions WHERE tenant_id = t AND authority_decision_id IN (SELECT authority_decision_id FROM clockgrove.authority_decisions WHERE tenant_id = t AND world_id = ANY (doomed))),
  d112 AS (DELETE FROM clockgrove.referee_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d113 AS (DELETE FROM clockgrove.rerun_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d114 AS (DELETE FROM clockgrove.retrieval_cache WHERE tenant_id = t AND world_id = ANY (doomed)),
  d115 AS (DELETE FROM clockgrove.rule_firings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d116 AS (DELETE FROM clockgrove.rule_pass_cursors WHERE tenant_id = t AND world_id = ANY (doomed)),
  d117 AS (DELETE FROM clockgrove.run_steps WHERE tenant_id = t AND run_id IN (SELECT run_id FROM clockgrove.agent_runs WHERE tenant_id = t AND world_id = ANY (doomed))),
  d118 AS (DELETE FROM clockgrove.runtime_operator_actions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d119 AS (DELETE FROM clockgrove.snapshot_cognition WHERE tenant_id = t AND snapshot_id IN (SELECT snapshot_id FROM clockgrove.snapshots WHERE tenant_id = t AND world_id = ANY (doomed))),
  d120 AS (DELETE FROM clockgrove.snapshots WHERE tenant_id = t AND world_id = ANY (doomed)),
  d121 AS (DELETE FROM clockgrove.streams WHERE tenant_id = t AND world_id = ANY (doomed)),
  d122 AS (DELETE FROM clockgrove.tenant_principals WHERE tenant_id = t AND system_world_id = ANY (doomed)),
  d123 AS (DELETE FROM clockgrove.timeline_partitions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d124 AS (DELETE FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed)),
  d125 AS (DELETE FROM clockgrove.turn_memory_selections WHERE tenant_id = t AND (session_id, message_id) IN (SELECT session_id, message_id FROM clockgrove.conversation_turn_fibers WHERE tenant_id = t AND world_id = ANY (doomed))),
  d126 AS (DELETE FROM clockgrove.usage_admission_hooks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d127 AS (DELETE FROM clockgrove.usage_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d128 AS (DELETE FROM clockgrove.usage_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d129 AS (DELETE FROM clockgrove.usage_reservations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d130 AS (DELETE FROM clockgrove.usage_tallies WHERE tenant_id = t AND world_id = ANY (doomed)),
  d131 AS (DELETE FROM clockgrove.usage_webhooks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d132 AS (DELETE FROM clockgrove.visitor_moderation_settings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d133 AS (DELETE FROM clockgrove.visitor_moderator_actions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d134 AS (DELETE FROM clockgrove.visitor_reviews WHERE tenant_id = t AND world_id = ANY (doomed)),
  d134_waiting AS (DELETE FROM clockgrove.waiting_acts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135 AS (DELETE FROM clockgrove.wake_triage WHERE tenant_id = t AND world_id = ANY (doomed)),
  d136 AS (DELETE FROM clockgrove.world_memberships WHERE tenant_id = t AND world_id = ANY (doomed)),
  d137 AS (DELETE FROM clockgrove.world_modes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d138 AS (DELETE FROM clockgrove.world_offers WHERE tenant_id = t AND world_id = ANY (doomed)),
  d139 AS (DELETE FROM clockgrove_birth.birth_cognitive_seed_refs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d140 AS (DELETE FROM clockgrove_birth.birth_random_streams WHERE tenant_id = t AND world_id = ANY (doomed)),
  d141 AS (DELETE FROM clockgrove_birth.birth_schedules WHERE tenant_id = t AND world_id = ANY (doomed)),
  d142 AS (DELETE FROM clockgrove_birth.birth_space_state WHERE tenant_id = t AND world_id = ANY (doomed)),
  d143 AS (DELETE FROM clockgrove_birth.birth_state_sections WHERE tenant_id = t AND world_id = ANY (doomed)),
  d144 AS (DELETE FROM clockgrove_birth.pack_installations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d145 AS (DELETE FROM clockgrove_birth.provisioning_cases WHERE tenant_id = t AND world_id = ANY (doomed)),
  d146 AS (DELETE FROM clockgrove_birth.world_birth_states WHERE tenant_id = t AND world_id = ANY (doomed)),
  d147 AS (DELETE FROM clockgrove_mcp.credentials WHERE tenant_id = t AND world_id = ANY (doomed)),
  d148 AS (DELETE FROM clockgrove_birth.world_invitations WHERE tenant_id = t AND world_id = ANY (doomed))
  DELETE FROM clockgrove.worlds WHERE tenant_id = t AND world_id = ANY (doomed);
END $$;

CREATE OR REPLACE FUNCTION clockgrove.leave_game_writing(t text,w text,tl text,s text,instance text,said text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  person text := clockgrove.runtime_principal_id();
  source text;
  build text;
  ending_event text;
  fact jsonb;
  membership text;
  persona text;
  opts clockgrove.visitor_moderation_settings;
BEGIN
  IF clockgrove.runtime_can_access(t,'public_scene') IS NOT TRUE OR btrim(said)='' OR said IS NULL
    OR EXISTS (SELECT FROM clockgrove.world_mode(t,w,tl,s) WHERE mode IN ('read_only','paused'))
    THEN RETURN false; END IF;
  SELECT k.town_world_id,b.content_hash,e.event_id,e.payload->'fact',m.membership_id,m.persona_id
    INTO source,build,ending_event,fact,membership,persona
    FROM clockgrove.events e
    JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
    JOIN clockgrove_birth.world_birth_states b USING (tenant_id,world_id,timeline_id)
    JOIN clockgrove_birth.kept_worlds k USING (tenant_id,world_id)
    JOIN clockgrove.world_memberships m USING (tenant_id,world_id,timeline_id)
    WHERE (e.tenant_id,e.world_id,e.timeline_id)=(t,w,tl) AND l.kind='live' AND l.state='active'
      AND k.town_world_id IS NOT NULL AND NOT k.expiring
      AND m.principal_id=person AND m.space_id=s AND clockgrove.membership_in_force(m)
      AND 'runtime:world-command'=ANY(m.grants)
      AND NOT (m.roles && ARRAY['actor','world-watcher','world-overseer'])
      AND e.event_type='visitor.commons' AND e.payload #>> '{fact,action}'='game-ended'
      AND e.payload #>> '{fact,gameId}'=instance AND e.payload #>> '{fact,carryover,kind}'='writing'
    FOR SHARE OF m,k;
  IF NOT FOUND OR char_length(said) > (fact #>> '{carryover,maxLength}')::integer
    OR (fact->'players' @> jsonb_build_array(jsonb_build_object(
      'principalId',person,'worldMembershipId',membership,'personaId',persona))) IS NOT TRUE
    THEN RETURN false; END IF;

  -- As in review_visitor_speech, serialize the review cursor and honour a mute even when
  -- recording is off. Nobody in the source room is a recipient.
  SELECT * INTO opts FROM clockgrove.visitor_moderation_settings
    WHERE tenant_id=t AND world_id=w FOR UPDATE;
  IF EXISTS (SELECT FROM clockgrove.visitor_moderator_actions
    WHERE tenant_id=t AND world_id=w AND speaker=person AND action='mute')
    THEN RETURN false; END IF;

  -- Assign publication order under the collection lock so concurrent games cannot exceed keep.
  PERFORM pg_advisory_xact_lock(hashtextextended(
    jsonb_build_array(t,source,build,fact->>'game',fact->>'ending')::text,2209));
  INSERT INTO clockgrove.game_writings
    (tenant_id,world_id,event_id,principal_id,town,pack_hash,game,ending,destination,words)
    VALUES (t,w,ending_event,person,source,build,fact->>'game',fact->>'ending',fact #>> '{carryover,space}',said)
    ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN false; END IF;
  -- A writing of an ending since taken back stays until the world is ended again: then it gives its place to this one.
  UPDATE clockgrove.game_writings g SET recent=false WHERE (g.tenant_id,g.world_id)=(t,w) AND g.recent
    AND NOT EXISTS (SELECT FROM clockgrove.events e WHERE (e.tenant_id,e.event_id)=(t,g.event_id));
  UPDATE clockgrove.game_writings SET recent=false WHERE tenant_id=t AND event_id IN (
    SELECT event_id FROM clockgrove.game_writings
      WHERE recent AND (tenant_id,town,pack_hash,game,ending)=(t,source,build,fact->>'game',fact->>'ending')
      ORDER BY ordinal DESC OFFSET (fact #>> '{carryover,keep}')::integer
  );
  IF opts.terms IS NOT NULL THEN
    UPDATE clockgrove.visitor_moderation_settings SET last_id=last_id+1
      WHERE tenant_id=t AND world_id=w RETURNING last_id INTO opts.last_id;
    INSERT INTO clockgrove.visitor_reviews VALUES (t,w,opts.last_id,ending_event,person,'{}',
      EXISTS (SELECT FROM unnest(opts.terms) term WHERE said ~ ('(?iq)' || term)));
  END IF;
  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION clockgrove.expire_idle_worlds(p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  due record;
  played timestamptz;
  gone integer := 0;
BEGIN
  FOR due IN
    SELECT k.tenant_id AS t, k.world_id AS w, k.played_at, idle.since
      FROM clockgrove_birth.kept_worlds k JOIN clockgrove_birth.world_start_rules r USING (tenant_id)
     CROSS JOIN LATERAL (SELECT statement_timestamp()
       - make_interval(days => CASE WHEN k.guest THEN r.guest_idle_days ELSE r.person_idle_days END) AS since) idle
     WHERE NOT k.waiting AND k.played_at <= idle.since
       AND NOT EXISTS (SELECT FROM clockgrove.moderation_cases m WHERE (m.tenant_id, m.world_id) = (k.tenant_id, k.world_id))
       AND NOT EXISTS (SELECT FROM clockgrove.principal_sanction_journal s WHERE (s.tenant_id, s.world_id) = (k.tenant_id, k.world_id))
     ORDER BY k.played_at LIMIT greatest(p_limit, 0) FOR UPDATE OF k SKIP LOCKED
  LOOP
    -- An act in flight holds its partition: wait for it, then look for play since the last known: an act
    -- by anyone but the world itself, its birth aside.
    PERFORM 1 FROM clockgrove.timeline_partitions p WHERE (p.tenant_id, p.world_id) = (due.t, due.w)
      ORDER BY p.timeline_id, p.partition_id FOR UPDATE;
    SELECT max(d.decided_at) INTO played FROM clockgrove.authority_decisions d
     WHERE d.tenant_id = due.t AND d.world_id = due.w AND d.outcome = 'allow'
       AND d.inputs ->> 'principalId' IS DISTINCT FROM 'system:world:' || due.w
       AND NOT EXISTS (SELECT FROM clockgrove.journal_events e WHERE (e.tenant_id, e.command_id) = (d.tenant_id, d.command_id)
         AND e.event_type = 'WorldGenesisCreated');
    IF played > due.played_at THEN
      UPDATE clockgrove_birth.kept_worlds k SET played_at = played WHERE (k.tenant_id, k.world_id) = (due.t, due.w);
    END IF;
    CONTINUE WHEN played > due.since;
    -- An ordered turn or a sealed round waits for its players, however long that is.
    -- Recheck the committed game after taking the partition locks. Renew only due
    -- candidates so long waits cannot occupy every slot of the next sweep.
    IF EXISTS (
      SELECT FROM clockgrove.partition_states s
        JOIN clockgrove.timelines t USING (tenant_id, world_id, timeline_id)
       WHERE (s.tenant_id, s.world_id) = (due.t, due.w) AND t.state = 'active' AND t.kind <> 'branch'
         AND jsonb_path_exists(s.document,
          'strict $[1][*] ? (@[0] == "header")[1][1][*]
            ? (@[0] == "state")[1][1][*]
            ? (@[0] == "games")[1][1][*]
            ? (@[0] == "open")[1][1][*][1][*] ? (@[0] == "turn")[1][1][*]
            ? (@[0] == "holder" || @[0] == "waits")')
    ) THEN
      UPDATE clockgrove_birth.kept_worlds k SET played_at = statement_timestamp()
        WHERE (k.tenant_id, k.world_id) = (due.t, due.w);
      CONTINUE;
    END IF;
    INSERT INTO clockgrove_birth.expired_objects (tenant_id, storage_key)
      SELECT DISTINCT a.tenant_id, a.storage_key FROM clockgrove.artifact_references a
       WHERE a.tenant_id = due.t AND a.world_id = due.w AND a.storage_key IS NOT NULL;
    UPDATE clockgrove_birth.kept_worlds k SET expiring = true WHERE (k.tenant_id, k.world_id) = (due.t, due.w);
    gone := gone + 1;
  END LOOP;
  PERFORM clockgrove.delete_kept_worlds(k.tenant_id, array_agg(k.world_id))
     FROM clockgrove_birth.kept_worlds k WHERE k.expiring GROUP BY k.tenant_id;
  -- Where nobody has acted, nothing can be taken back. The lock waits for an act that is just marking its point.
  FOR due IN SELECT l.tenant_id AS t, l.timeline_id AS w FROM clockgrove.undo_lines l
      WHERE pg_try_advisory_xact_lock(hashtextextended('undo/' || l.tenant_id || '/' || l.timeline_id, 2172)) LOOP
    -- With the lock held no act is on its way in, so an entry with no act before it holds nothing back.
    DELETE FROM clockgrove.undo_points p WHERE (p.tenant_id, p.timeline_id) = (due.t, due.w) AND p.entry
      AND NOT EXISTS (SELECT FROM clockgrove.undo_points act WHERE (act.tenant_id, act.timeline_id) = (due.t, due.w)
        AND NOT act.entry AND act.point_id < p.point_id);
    PERFORM clockgrove.trim_undo(due.t, due.w, 100);
  END LOOP;
  RETURN gone;
END $$;

-- When a post of a signal last succeeded. No earlier signal can tell of anything an undo takes back, as an
-- undo reaches no further back than this upgrade.
ALTER TABLE clockgrove.member_news_signals ADD COLUMN delivered_at timestamptz;

-- Undo in a private world (issue 2172, docs/protocols/undo.md). The journal is never rewritten: an
-- undo puts a stretch of it out of play, restores what the world's other stores held just before the
-- act from the images kept here, and is then an event of its own.
-- Each function here names `pg_temp` last: left out, it is searched first, and a caller's own table or type
-- there would stand in for the catalog's while the function acts as the schema's owner.

-- A world whose acts can be taken back, and how often it went back: `line` tells a rule firing on
-- the new line from the same firing on the one left behind.
CREATE TABLE clockgrove.undo_lines (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  line bigint DEFAULT 0 NOT NULL CHECK (line >= 0),
  PRIMARY KEY (tenant_id, timeline_id),
  UNIQUE (tenant_id, world_id),
  FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove.worlds (tenant_id, world_id)
);

-- One player's act, and the moment just before it: `seen` is what had committed by then. A row
-- written later, or by the act's own transaction, is after the point.
CREATE TABLE clockgrove.undo_points (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  point_id bigint GENERATED ALWAYS AS IDENTITY,
  principal_id text NOT NULL,
  persona_id text,
  command_id text,
  -- Coming and going, and what a round did for its player, need their agreement to be taken back, and are no
  -- act to take back.
  entry boolean NOT NULL,
  -- Orders of a sealed round: that this player gave any is theirs alone to know.
  secret boolean DEFAULT false NOT NULL,
  xid xid8 NOT NULL,
  seen pg_snapshot NOT NULL,
  acted_at timestamptz DEFAULT statement_timestamp() NOT NULL,
  PRIMARY KEY (tenant_id, timeline_id, point_id),
  FOREIGN KEY (tenant_id, timeline_id) REFERENCES clockgrove.undo_lines (tenant_id, timeline_id)
);

-- What one row held before a write: nothing, for a row the write added.
CREATE TABLE clockgrove.undo_images (
  tenant_id text NOT NULL,
  timeline_id text NOT NULL,
  image_id bigint GENERATED ALWAYS AS IDENTITY,
  xid xid8 DEFAULT pg_current_xact_id() NOT NULL,
  store text NOT NULL,
  row_key jsonb NOT NULL,
  was jsonb,
  PRIMARY KEY (tenant_id, timeline_id, image_id),
  FOREIGN KEY (tenant_id, timeline_id) REFERENCES clockgrove.undo_lines (tenant_id, timeline_id)
);

-- One open question to the players of a world: may the acts from `point_id` on be taken back?
-- `agreed` holds each player who said yes, with the latest act there was when they did.
CREATE TABLE clockgrove.undo_requests (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  request_id text NOT NULL,
  point_id bigint NOT NULL,
  -- None when the point is orders of a sealed round: that this player gave any is theirs alone to know.
  asked_by text,
  agreed jsonb NOT NULL CHECK (jsonb_typeof(agreed) = 'object'),
  PRIMARY KEY (tenant_id, timeline_id),
  FOREIGN KEY (tenant_id, timeline_id) REFERENCES clockgrove.undo_lines (tenant_id, timeline_id)
);

-- The stretches of a partition's journal that are out of play. Undos in a row share one row.
CREATE TABLE clockgrove.taken_back (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  partition_id text NOT NULL,
  after_sequence bigint NOT NULL,
  through_sequence bigint NOT NULL,
  CHECK (after_sequence >= 0 AND through_sequence > after_sequence),
  PRIMARY KEY (tenant_id, timeline_id, partition_id, through_sequence),
  FOREIGN KEY (tenant_id, timeline_id) REFERENCES clockgrove.undo_lines (tenant_id, timeline_id)
);

-- Rows that taken-back acts had added to records beside the journal, whole and out of play.
CREATE TABLE clockgrove.taken_back_rows (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  entry_id bigint GENERATED ALWAYS AS IDENTITY,
  store text NOT NULL,
  held jsonb NOT NULL,
  line bigint NOT NULL,
  -- Later than all that had read the row in play: an undo waits for those before it writes this.
  taken_back_at timestamptz DEFAULT clock_timestamp() NOT NULL,
  PRIMARY KEY (tenant_id, timeline_id, entry_id),
  FOREIGN KEY (tenant_id, timeline_id) REFERENCES clockgrove.undo_lines (tenant_id, timeline_id)
);

ALTER TABLE clockgrove.undo_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.undo_lines FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.undo_points ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.undo_points FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.undo_images ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.undo_images FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.undo_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.undo_requests FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.taken_back ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.taken_back FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.taken_back_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.taken_back_rows FORCE ROW LEVEL SECURITY;
-- The images, the points and the rows set aside are read by functions alone: a row set aside may be a
-- character's own thoughts, which its store shows to fewer than may read the record. Whoever may read
-- an event may read that it was taken back, so nobody is shown one as in play.
CREATE POLICY undo_lines_tenant ON clockgrove.undo_lines FOR SELECT TO clockgrove_runtime
  USING (clockgrove.has_runtime_context(tenant_id));
CREATE POLICY taken_back_tenant ON clockgrove.taken_back FOR SELECT TO clockgrove_runtime
  USING (clockgrove.has_runtime_context(tenant_id));
GRANT SELECT ON clockgrove.undo_lines, clockgrove.taken_back TO clockgrove_runtime;

-- The journal is `journal_events`. `events` is the journal in play, and every reader and writer uses
-- it; a reader of the whole record names the table.
CREATE VIEW clockgrove.events WITH (security_invoker = true) AS
  SELECT * FROM clockgrove.journal_events AS event
   WHERE (SELECT NOT EXISTS (SELECT FROM clockgrove.taken_back))
      OR NOT EXISTS (
        SELECT FROM clockgrove.taken_back AS gone
         WHERE gone.tenant_id = event.tenant_id AND gone.timeline_id = event.timeline_id
           AND gone.partition_id = event.partition_id
           AND gone.through_sequence >= event.partition_sequence
           AND gone.after_sequence < event.partition_sequence);
GRANT SELECT, INSERT ON clockgrove.events TO clockgrove_runtime;

-- All that a world's characters ever perceived and remembered, taken back or not: what an erasure looks through.
CREATE VIEW clockgrove.cognitive_record WITH (security_invoker = true) AS
  SELECT own.tenant_id, own.world_id, own.event_id, own.event_type, own.payload FROM clockgrove.cognitive_events AS own
  UNION ALL
  SELECT aside.tenant_id, aside.world_id, aside.held ->> 'event_id', aside.held ->> 'event_type', aside.held -> 'payload'
    FROM clockgrove.taken_back_rows AS aside WHERE aside.store = 'cognitive_events';

-- Every version a document ever had and the run that wrote it, taken back or not. `stretch` is the line an undo
-- left it on, and `until` when; one still in play has the greatest there is.
CREATE VIEW clockgrove.document_record WITH (security_invoker = true) AS
  SELECT v.tenant_id, v.document_id, v.version, v.content, made.run_id, v.created_at AS made_at,
         9223372036854775807 AS stretch, 'infinity'::timestamptz AS until
    FROM clockgrove.actor_document_versions AS v JOIN clockgrove.document_change_sets AS made USING (tenant_id, change_set_id)
  UNION ALL
  SELECT aside.tenant_id, aside.held ->> 'document_id', (aside.held ->> 'version')::integer, aside.held ->> 'content',
         coalesce(made.run_id, (SELECT gone.held ->> 'run_id' FROM clockgrove.taken_back_rows AS gone
           WHERE (gone.tenant_id, gone.timeline_id, gone.store) = (aside.tenant_id, aside.timeline_id, 'document_change_sets')
             AND gone.held ->> 'change_set_id' = aside.held ->> 'change_set_id' LIMIT 1)),
         (aside.held ->> 'created_at')::timestamptz, aside.line, aside.taken_back_at
    FROM clockgrove.taken_back_rows AS aside LEFT JOIN clockgrove.document_change_sets AS made
      ON (made.tenant_id, made.change_set_id) = (aside.tenant_id, aside.held ->> 'change_set_id')
   WHERE aside.store = 'actor_document_versions';

-- These documents as they stood on each stretch, version by version. Numbers are used again after an undo, so
-- what a version followed is the one of each lower number that was in play with it: its own stretch's, or else
-- the first that a later undo took back, or the one in play. `own`: the version is of this very stretch.
CREATE FUNCTION clockgrove.document_stretches(t text, documents text[])
RETURNS TABLE(document text, stretch bigint, version integer, content text, run_id text, made_at timestamptz, until timestamptz, own boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  WITH known AS MATERIALIZED (
    SELECT * FROM clockgrove.document_record r WHERE r.tenant_id = t AND r.document_id = ANY (documents)
  ), stood AS (
    SELECT k.document_id, k.stretch, max(k.version) AS latest FROM known k GROUP BY k.document_id, k.stretch
  )
  SELECT DISTINCT ON (s.document_id, s.stretch, k.version)
         s.document_id, s.stretch, k.version, k.content, k.run_id, k.made_at, k.until, k.stretch = s.stretch
    FROM stood s JOIN known k ON k.document_id = s.document_id AND k.stretch >= s.stretch AND k.version <= s.latest
   ORDER BY s.document_id, s.stretch, k.version, k.stretch
$$;
REVOKE ALL ON FUNCTION clockgrove.document_stretches(text,text[]) FROM PUBLIC;

-- The stores an undo restores, each after those its rows refer to, with their primary keys.
CREATE FUNCTION clockgrove.undo_stores() RETURNS TABLE(place bigint, store text, keys text[])
LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
  SELECT named.place, named.store, ARRAY(SELECT a.attname::text FROM pg_catalog.pg_index i
      CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, nth)
      JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
     WHERE i.indrelid = ('clockgrove.' || named.store)::regclass AND i.indisprimary ORDER BY k.nth)
    FROM unnest(ARRAY['partition_states', 'partition_state_rows', 'partition_schedules', 'partition_cognition',
      'document_change_sets', 'actor_documents', 'actor_document_versions', 'actor_policy_bindings', 'actor_policy_retirements',
      'actor_processes', 'actor_process_segments', 'cognitive_events', 'cognitive_search', 'cognitive_embeddings',
      'actor_beliefs', 'actor_relationships', 'consolidation_jobs', 'consolidation_wake_inputs',
      'actor_activation_policies', 'actor_activations', 'graph_nodes', 'graph_edges', 'graph_evidence', 'graph_claims',
      'graph_proposals', 'graph_proposal_decisions', 'perception_cursors', 'rule_firings', 'rule_pass_cursors',
      'media_writings', 'field_guide_operations', 'conversation_sessions']) WITH ORDINALITY AS named(store, place)
$$;
REVOKE ALL ON FUNCTION clockgrove.undo_stores() FROM PUBLIC;

-- Keeps what each changed row held, for a world that can go back. A town has no line, and pays the
-- one look for it. The shared lock holds an undo until this transaction has ended.
CREATE FUNCTION clockgrove.record_undo_images() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  lines text[];
BEGIN
  IF NOT EXISTS (SELECT FROM clockgrove.undo_lines) THEN RETURN NULL; END IF;
  IF TG_TABLE_NAME = 'media_writings' THEN
    WITH kept AS (INSERT INTO clockgrove.undo_images (tenant_id, timeline_id, store, row_key, was)
      SELECT l.tenant_id, l.timeline_id, TG_TABLE_NAME,
             (SELECT jsonb_object_agg(k, to_jsonb(c) -> k) FROM unnest(TG_ARGV) AS k), CASE TG_OP WHEN 'INSERT' THEN NULL ELSE to_jsonb(c) END
        FROM changed AS c JOIN clockgrove.undo_lines AS l USING (tenant_id, world_id) RETURNING tenant_id, timeline_id)
    SELECT array_agg(DISTINCT tenant_id || '/' || timeline_id) INTO lines FROM kept;
  ELSIF TG_TABLE_NAME = 'actor_process_segments' THEN
    WITH kept AS (INSERT INTO clockgrove.undo_images (tenant_id, timeline_id, store, row_key, was)
      SELECT l.tenant_id, l.timeline_id, TG_TABLE_NAME,
             (SELECT jsonb_object_agg(k, to_jsonb(c) -> k) FROM unnest(TG_ARGV) AS k), CASE TG_OP WHEN 'INSERT' THEN NULL ELSE to_jsonb(c) END
        FROM changed AS c JOIN clockgrove.actor_processes AS p USING (tenant_id, process_id)
        JOIN clockgrove.undo_lines AS l ON (l.tenant_id, l.timeline_id) = (p.tenant_id, p.timeline_id) RETURNING tenant_id, timeline_id)
    SELECT array_agg(DISTINCT tenant_id || '/' || timeline_id) INTO lines FROM kept;
  ELSIF TG_TABLE_NAME = 'field_guide_operations' THEN
    WITH kept AS (INSERT INTO clockgrove.undo_images (tenant_id, timeline_id, store, row_key, was)
      SELECT l.tenant_id, l.timeline_id, TG_TABLE_NAME,
             (SELECT jsonb_object_agg(k, to_jsonb(c) -> k) FROM unnest(TG_ARGV) AS k), CASE TG_OP WHEN 'INSERT' THEN NULL ELSE to_jsonb(c) END
        FROM changed AS c JOIN clockgrove.conversation_sessions AS s USING (tenant_id, session_id)
        JOIN clockgrove.undo_lines AS l ON (l.tenant_id, l.timeline_id) = (s.tenant_id, s.timeline_id) RETURNING tenant_id, timeline_id)
    SELECT array_agg(DISTINCT tenant_id || '/' || timeline_id) INTO lines FROM kept;
  ELSE
    WITH kept AS (INSERT INTO clockgrove.undo_images (tenant_id, timeline_id, store, row_key, was)
      SELECT l.tenant_id, l.timeline_id, TG_TABLE_NAME,
             (SELECT jsonb_object_agg(k, to_jsonb(c) -> k) FROM unnest(TG_ARGV) AS k), CASE TG_OP WHEN 'INSERT' THEN NULL ELSE to_jsonb(c) END
        FROM changed AS c JOIN clockgrove.undo_lines AS l USING (tenant_id, timeline_id) RETURNING tenant_id, timeline_id)
    SELECT array_agg(DISTINCT tenant_id || '/' || timeline_id) INTO lines FROM kept;
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('undo/' || line, 2172)) FROM unnest(lines) AS line ORDER BY line;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.record_undo_images() FROM PUBLIC;

-- A clock's owner marks the state row at every tick; only a change of the world itself is worth keeping.
CREATE FUNCTION clockgrove.record_undo_state() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  lines text[];
BEGIN
  IF NOT EXISTS (SELECT FROM clockgrove.undo_lines) THEN RETURN NULL; END IF;
  WITH kept AS (INSERT INTO clockgrove.undo_images (tenant_id, timeline_id, store, row_key, was)
    SELECT l.tenant_id, l.timeline_id, TG_TABLE_NAME, (SELECT jsonb_object_agg(k, to_jsonb(c) -> k) FROM unnest(TG_ARGV) AS k), to_jsonb(c)
      FROM changed AS c JOIN clockgrove.undo_lines AS l USING (tenant_id, timeline_id)
      JOIN became AS b USING (tenant_id, timeline_id, partition_id)
     WHERE (c.revision, c.state_hash, c.document_hash, c.clock_policy, c.continuation_hash, c.simulation_time)
       IS DISTINCT FROM (b.revision, b.state_hash, b.document_hash, b.clock_policy, b.continuation_hash, b.simulation_time)
    RETURNING tenant_id, timeline_id)
  SELECT array_agg(DISTINCT tenant_id || '/' || timeline_id) INTO lines FROM kept;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('undo/' || line, 2172)) FROM unnest(lines) AS line ORDER BY line;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.record_undo_state() FROM PUBLIC;

-- Every rule on how a store that goes back may change steps aside while its rows go back, and so does
-- the one on the thread of a conversation that ends with it. One on TRUNCATE alone stays as it is.
DO $$
DECLARE
  held record;
  made record;
BEGIN
  FOR made IN SELECT t.oid, t.tgname, t.tgrelid::regclass AS store, t.tgqual IS NOT NULL AS conditional FROM pg_trigger t
      JOIN (SELECT store FROM clockgrove.undo_stores() UNION ALL SELECT 'channel_bindings') s ON t.tgrelid = ('clockgrove.' || s.store)::regclass
     WHERE NOT t.tgisinternal AND (t.tgtype & 28) <> 0 ORDER BY t.tgrelid::regclass::text, t.tgname LOOP
    held := NULL;
    SELECT pg_get_triggerdef(made.oid) AS def INTO held;
    EXECUTE format('DROP TRIGGER %I ON %s', made.tgname, made.store);
    EXECUTE CASE WHEN made.conditional THEN regexp_replace(held.def, ' WHEN \(', ' WHEN (NOT clockgrove.taking_back() AND ')
      ELSE regexp_replace(held.def, ' EXECUTE FUNCTION ', ' WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION ') END;
  END LOOP;
END $$;

-- Each store's writes keep their images. Every other trigger on one steps aside while its rows go back,
-- and one added later must do the same, as `apps/runtime/test/undo-stores.postgres.test.ts` checks.
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.partition_states REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.partition_states REFERENCING OLD TABLE AS changed NEW TABLE AS became FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_state('tenant_id', 'timeline_id', 'partition_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.partition_states REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.partition_state_rows REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id', 'collection', 'row_key');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.partition_state_rows REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id', 'collection', 'row_key');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.partition_state_rows REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id', 'collection', 'row_key');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.partition_schedules REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id', 'schedule_id', 'idempotency_key');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.partition_schedules REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id', 'schedule_id', 'idempotency_key');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.partition_schedules REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id', 'schedule_id', 'idempotency_key');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.partition_cognition REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.partition_cognition REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.partition_cognition REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.document_change_sets REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'change_set_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.document_change_sets REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'change_set_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.document_change_sets REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'change_set_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.actor_documents REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'document_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.actor_documents REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'document_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.actor_documents REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'document_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.actor_document_versions REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'document_id', 'version');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.actor_document_versions REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'document_id', 'version');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.actor_document_versions REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'document_id', 'version');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.actor_policy_bindings REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'binding_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.actor_policy_bindings REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'binding_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.actor_policy_bindings REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'binding_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.actor_policy_retirements REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'binding_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.actor_policy_retirements REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'binding_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.actor_policy_retirements REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'binding_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.actor_processes REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'process_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.actor_processes REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'process_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.actor_processes REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'process_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.actor_process_segments REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'process_id', 'segment');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.actor_process_segments REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'process_id', 'segment');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.actor_process_segments REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'process_id', 'segment');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.cognitive_events REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'event_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.cognitive_events REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'event_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.cognitive_events REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'event_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.cognitive_search REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'event_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.cognitive_search REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'event_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.cognitive_search REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'event_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.cognitive_embeddings REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'source_kind', 'source_id', 'revision', 'chunk_ordinal', 'source_hash', 'alias', 'version');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.cognitive_embeddings REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'source_kind', 'source_id', 'revision', 'chunk_ordinal', 'source_hash', 'alias', 'version');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.cognitive_embeddings REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'source_kind', 'source_id', 'revision', 'chunk_ordinal', 'source_hash', 'alias', 'version');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.actor_beliefs REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'actor_id', 'belief_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.actor_beliefs REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'actor_id', 'belief_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.actor_beliefs REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'actor_id', 'belief_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.actor_relationships REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'actor_id', 'relationship_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.actor_relationships REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'actor_id', 'relationship_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.actor_relationships REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'actor_id', 'relationship_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.consolidation_jobs REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'consolidation_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.consolidation_jobs REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'consolidation_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.consolidation_jobs REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'consolidation_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.consolidation_wake_inputs REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'consolidation_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.consolidation_wake_inputs REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'consolidation_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.consolidation_wake_inputs REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'consolidation_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.actor_activation_policies REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'actor_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.actor_activation_policies REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'actor_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.actor_activation_policies REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'actor_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.actor_activations REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'actor_id', 'causal_root');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.actor_activations REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'actor_id', 'causal_root');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.actor_activations REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'actor_id', 'causal_root');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.graph_nodes REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'node_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.graph_nodes REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'node_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.graph_nodes REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'node_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.graph_edges REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'edge_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.graph_edges REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'edge_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.graph_edges REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'edge_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.graph_evidence REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'edge_id', 'role');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.graph_evidence REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'edge_id', 'role');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.graph_evidence REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'edge_id', 'role');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.graph_claims REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'claim_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.graph_claims REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'claim_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.graph_claims REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'claim_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.graph_proposals REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'source_id', 'proposal_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.graph_proposals REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'source_id', 'proposal_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.graph_proposals REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'source_id', 'proposal_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.graph_proposal_decisions REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'source_id', 'proposal_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.graph_proposal_decisions REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'source_id', 'proposal_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.graph_proposal_decisions REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'source_id', 'proposal_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.perception_cursors REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.perception_cursors REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.perception_cursors REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.rule_firings REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'firing_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.rule_firings REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'firing_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.rule_firings REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'firing_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.rule_pass_cursors REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.rule_pass_cursors REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.rule_pass_cursors REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.media_writings REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'writing_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.media_writings REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'writing_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.media_writings REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'writing_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.field_guide_operations REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'session_id', 'message_id', 'proposal_artifact_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.field_guide_operations REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'session_id', 'message_id', 'proposal_artifact_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.field_guide_operations REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'session_id', 'message_id', 'proposal_artifact_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.conversation_sessions REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'session_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.conversation_sessions REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'session_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.conversation_sessions REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'session_id');

-- A private world can go back from its first moment, whichever of its two rows is written last.
CREATE FUNCTION clockgrove.open_undo_line() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO clockgrove.undo_lines (tenant_id, world_id, timeline_id)
    SELECT k.tenant_id, k.world_id, l.timeline_id FROM clockgrove_birth.kept_worlds k JOIN clockgrove.timelines l USING (tenant_id, world_id)
     WHERE (k.tenant_id, k.world_id) = (NEW.tenant_id, NEW.world_id) AND l.parent_timeline_id IS NULL
    ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.open_undo_line() FROM PUBLIC;
CREATE TRIGGER timelines_undo_line AFTER INSERT ON clockgrove.timelines
  FOR EACH ROW EXECUTE FUNCTION clockgrove.open_undo_line();
CREATE TRIGGER kept_worlds_undo_line AFTER INSERT ON clockgrove_birth.kept_worlds
  FOR EACH ROW EXECUTE FUNCTION clockgrove.open_undo_line();

INSERT INTO clockgrove.undo_lines (tenant_id, world_id, timeline_id)
  SELECT k.tenant_id, k.world_id, l.timeline_id FROM clockgrove_birth.kept_worlds k
    JOIN clockgrove.timelines l ON (l.tenant_id, l.world_id) = (k.tenant_id, k.world_id) AND l.parent_timeline_id IS NULL
  ON CONFLICT DO NOTHING;

-- Drops what no kept point needs: `keep` acts stay, the latest, with every entry since the first of them, whose
-- player must agree. While there are fewer nothing goes: an act still being written may come before an entry.
CREATE FUNCTION clockgrove.trim_undo(t text, tl text, keep integer) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  oldest clockgrove.undo_points;
BEGIN
  DELETE FROM clockgrove.undo_points p WHERE (p.tenant_id, p.timeline_id) = (t, tl) AND (keep = 0 OR p.point_id < (
    SELECT n.point_id FROM clockgrove.undo_points n WHERE (n.tenant_id, n.timeline_id) = (t, tl) AND NOT n.entry
     ORDER BY n.point_id DESC OFFSET greatest(keep, 1) - 1 LIMIT 1));
  SELECT * INTO oldest FROM clockgrove.undo_points p WHERE (p.tenant_id, p.timeline_id) = (t, tl) ORDER BY p.point_id LIMIT 1;
  DELETE FROM clockgrove.undo_images i WHERE (i.tenant_id, i.timeline_id) = (t, tl)
    AND (oldest.point_id IS NULL OR i.xid <> oldest.xid AND pg_visible_in_snapshot(i.xid, oldest.seen));
END $$;
REVOKE ALL ON FUNCTION clockgrove.trim_undo(text,text,integer) FROM PUBLIC;

-- The act a turn with a character is part of: the words, or the sound, it answers when a guest's Talk began it,
-- else itself. Only the server makes a turn under a Talk's id, but anyone may send a command under one: the record
-- must hold that the same player, as the same persona, said it to this character, the turn must be in the thread
-- they talk aloud in, and be the first that answers it.
CREATE FUNCTION clockgrove.act_of_turn(turn clockgrove.conversation_turn_fibers) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT coalesce((SELECT said.command_id FROM clockgrove.command_receipts said
      JOIN clockgrove.authority_decisions d ON (d.tenant_id, d.authority_decision_id) = (said.tenant_id, said.authority_decision_id)
      CROSS JOIN LATERAL (SELECT convert_from(said.command_bytes, 'UTF8') AS words) AS sent
     WHERE turn.message_id LIKE 'guest-talk:%'
       AND (said.tenant_id, said.command_id, said.status) = (turn.tenant_id, turn.message_id || ':said', 'committed')
       AND (d.world_id, d.timeline_id, d.inputs ->> 'principalId', d.attribution ->> 'personaId')
         = (turn.world_id, turn.timeline_id, turn.principal_id, turn.persona_id)
       -- The bytes are canonical JSON, where a quotation mark of anyone's own words is escaped.
       AND (strpos(sent.words, '["type",["string","visitor.say"]]') > 0
            AND strpos(sent.words, '["actorId",["string",' || to_jsonb(turn.actor_id)::text || ']]') > 0
         OR strpos(sent.words, '["type",["string","visitor.sound"]]') > 0
            AND strpos(sent.words, '["characterId",["string",' || to_jsonb(turn.actor_id)::text || ']]') > 0)
       AND EXISTS (SELECT FROM clockgrove.channel_bindings b WHERE (b.tenant_id, b.session_id, b.principal_id, b.thread_id)
         = (turn.tenant_id, turn.session_id, turn.principal_id, 'aloud:' || turn.actor_id))
       AND NOT EXISTS (SELECT FROM clockgrove.conversation_turn_fibers other
         WHERE (other.tenant_id, other.world_id, other.principal_id, other.message_id)
             = (turn.tenant_id, turn.world_id, turn.principal_id, turn.message_id)
           AND (other.created_at, other.session_id) < (turn.created_at, turn.session_id))),
    turn.session_id || '/' || turn.message_id)
$$;
REVOKE ALL ON FUNCTION clockgrove.act_of_turn(clockgrove.conversation_turn_fibers) FROM PUBLIC;

-- Marks the moment before a player's act. A decision is written with the place's locks held and
-- before the act's events, so nothing of the act, and all before it, is in the snapshot.
CREATE FUNCTION clockgrove.mark_undo_point() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  line clockgrove.undo_lines;
  said text;
  who text;
  persona text;
  acted text;
  begun text;
  acts integer;
BEGIN
  SELECT * INTO line FROM clockgrove.undo_lines l WHERE (l.tenant_id, l.timeline_id) = (NEW.tenant_id, NEW.timeline_id);
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF TG_TABLE_NAME = 'authority_decisions' THEN
    -- The bytes are canonical JSON, where a quotation mark of anyone's own words is escaped.
    SELECT convert_from(r.command_bytes, 'UTF8') INTO said FROM clockgrove.command_receipts r
     WHERE (r.tenant_id, r.command_id) = (NEW.tenant_id, NEW.command_id) AND r.status <> 'rejected';
    who := NEW.inputs ->> 'principalId';
    persona := NEW.attribution ->> 'personaId';
    acted := NEW.command_id;
    -- Only the runtime sends a `visitor.answer`: the character's words back to those the Talk began with.
    IF said ~ '\["type",\["string","visitor\.answer"\]\]' THEN
      -- `guest-talk:` and a SHA-256 name the Talk.
      begun := CASE WHEN acted ~ '^guest-talk:[0-9a-f]{64}:answer-[0-9]+$' THEN left(acted, 75) || ':said' END;
    END IF;
    IF NEW.outcome <> 'allow' OR said IS NULL OR NEW.command_id LIKE 'trusted:%'
      OR said LIKE '%["action",["record",[["kind",["string","undo%' THEN
      RETURN NULL;
    END IF;
  ELSE
    who := NEW.principal_id;
    persona := NEW.persona_id;
    acted := NEW.session_id || '/' || NEW.message_id;
    begun := clockgrove.act_of_turn(NEW);
  END IF;
  IF who IS NULL OR who LIKE 'system:%' THEN RETURN NULL; END IF;
  -- Taken before anything is read, so that an undo either finds this act or was done before it.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('undo/' || line.tenant_id || '/' || line.timeline_id, 2172));
  -- A guest's Talk is one act: their words, the turn and the answer said aloud. Anyone may send a
  -- command under an id like a Talk's, so what follows is a part of it only when it is the same player's.
  IF begun <> acted AND EXISTS (SELECT FROM clockgrove.undo_points p
      WHERE (p.tenant_id, p.timeline_id, p.principal_id, p.command_id) = (line.tenant_id, line.timeline_id, who, begun)
        AND p.persona_id IS NOT DISTINCT FROM persona) THEN
    RETURN NULL;
  END IF;
  INSERT INTO clockgrove.undo_points (tenant_id, world_id, timeline_id, principal_id, persona_id, command_id, entry, secret, xid, seen)
    VALUES (line.tenant_id, line.world_id, line.timeline_id, who, persona, acted,
      coalesce(said ~ '\["type",\["string","visitor\.(join|leave)"\]\]', false),
      coalesce(said ~ '\["kind",\["string","game-(orders|choose|withdraw)"\]\]', false), pg_current_xact_id(), pg_current_snapshot());
  SELECT count(*) INTO acts FROM clockgrove.undo_points p WHERE (p.tenant_id, p.timeline_id) = (line.tenant_id, line.timeline_id) AND NOT p.entry;
  -- A hundred acts back, twice what issue 2172 asks for; trimmed a few at a time.
  IF acts = 1 OR acts > 110 THEN PERFORM clockgrove.trim_undo(line.tenant_id, line.timeline_id, 100); END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.mark_undo_point() FROM PUBLIC;
CREATE TRIGGER authority_decisions_undo_point AFTER INSERT ON clockgrove.authority_decisions
  FOR EACH ROW EXECUTE FUNCTION clockgrove.mark_undo_point();
CREATE TRIGGER conversation_turn_fibers_undo_point AFTER INSERT ON clockgrove.conversation_turn_fibers
  FOR EACH ROW EXECUTE FUNCTION clockgrove.mark_undo_point();

-- Settling a sealed round does what each player had ordered as an act of their own, by the world's command. So
-- whoever had given something must agree before the round goes back. A player never learns who that was.
CREATE FUNCTION clockgrove.mark_settled_orders() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  IF NOT jsonb_path_exists(NEW.payload, '$.told.outcomes[*] ? (@.result != "none")')
    OR NOT EXISTS (SELECT FROM clockgrove.undo_lines l WHERE (l.tenant_id, l.timeline_id) = (NEW.tenant_id, NEW.timeline_id)) THEN
    RETURN NULL;
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('undo/' || NEW.tenant_id || '/' || NEW.timeline_id, 2172));
  INSERT INTO clockgrove.undo_points (tenant_id, world_id, timeline_id, principal_id, persona_id, command_id, entry, secret, xid, seen)
    VALUES (NEW.tenant_id, NEW.world_id, NEW.timeline_id, NEW.payload #>> '{told,principalId}', NEW.payload #>> '{told,personaId}',
      NEW.command_id, true, true, pg_current_xact_id(), pg_current_snapshot());
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.mark_settled_orders() FROM PUBLIC;
CREATE TRIGGER events_settled_orders_undo_point AFTER INSERT ON clockgrove.journal_events
  FOR EACH ROW WHEN (NEW.event_type = 'visitor.holding' AND NEW.payload ->> 'action' = 'round-told') EXECUTE FUNCTION clockgrove.mark_settled_orders();

-- An act that was refused changed nothing, so there is nothing of it to take back.
CREATE FUNCTION clockgrove.drop_undo_point() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  DELETE FROM clockgrove.undo_points p WHERE (p.tenant_id, p.timeline_id, p.command_id) = (NEW.tenant_id, NEW.target_address ->> 'timelineId', NEW.command_id);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.drop_undo_point() FROM PUBLIC;
CREATE TRIGGER command_receipts_undo_point AFTER UPDATE ON clockgrove.command_receipts
  FOR EACH ROW WHEN (NEW.status = 'rejected') EXECUTE FUNCTION clockgrove.drop_undo_point();

-- Erased words never come back: undo ends at what a deletion of media wrote, from the moment the desk is
-- to erase the file until the thing is out of the world.
CREATE FUNCTION clockgrove.end_undo() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  gone text;
BEGIN
  SELECT l.timeline_id INTO gone FROM clockgrove.undo_lines l WHERE (l.tenant_id, l.world_id) = (NEW.tenant_id, NEW.world_id);
  IF FOUND THEN
    -- An undo under way ends first, and is not read past.
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('undo/' || NEW.tenant_id || '/' || gone, 2172));
    PERFORM clockgrove.trim_undo(NEW.tenant_id, gone, 0);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.end_undo() FROM PUBLIC;
-- Deferred, so that it follows everything the deletion wrote.
CREATE CONSTRAINT TRIGGER media_desk_gone_ends_undo AFTER INSERT ON clockgrove.media_desk_gone
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION clockgrove.end_undo();
CREATE CONSTRAINT TRIGGER media_desk_items_end_undo AFTER UPDATE ON clockgrove.media_desk_items
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.state = 'erased') EXECUTE FUNCTION clockgrove.end_undo();
CREATE CONSTRAINT TRIGGER media_forgettings_end_undo AFTER INSERT OR UPDATE ON clockgrove.media_forgettings
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION clockgrove.end_undo();
CREATE CONSTRAINT TRIGGER media_withdrawn_ends_undo AFTER INSERT ON clockgrove.journal_events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.event_type = 'visitor.withdrawn') EXECUTE FUNCTION clockgrove.end_undo();

-- What was set aside of a forgotten thing goes with it: what was written on it, what characters perceived
-- of it and drew from that, however far, and each line its runs added to a document. All else set aside stays.
CREATE FUNCTION clockgrove.forget_taken_back() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  about text[];
BEGIN
  IF NOT EXISTS (SELECT FROM clockgrove.taken_back_rows r WHERE (r.tenant_id, r.world_id) = (NEW.tenant_id, NEW.world_id)) THEN
    RETURN NULL;
  END IF;
  WITH RECURSIVE cited(event_id) AS (
    SELECT e.event_id FROM clockgrove.journal_events e
     WHERE e.tenant_id = NEW.tenant_id AND e.world_id = NEW.world_id AND e.event_type LIKE 'visitor.%'
       AND clockgrove.event_names_thing(e.payload, NEW.object_id)
    UNION SELECT own.event_id FROM clockgrove.cognitive_record own
     WHERE own.tenant_id = NEW.tenant_id AND own.world_id = NEW.world_id
       AND (own.payload -> 'participants' ? NEW.object_id OR own.payload #>> '{perceived,targetId}' = NEW.object_id)
    UNION SELECT own.event_id FROM cited JOIN clockgrove.cognitive_record own
      ON own.tenant_id = NEW.tenant_id AND own.world_id = NEW.world_id
     AND (own.payload ->> 'sourceEventId' = cited.event_id
       OR own.payload #> '{provenance,sources}' @> jsonb_build_array(jsonb_build_object('id', cited.event_id)))
  ) SELECT coalesce(array_agg(cited.event_id), '{}') INTO about FROM cited;
  -- An undo that ended since the runs' lines were taken out of the documents may have set some aside unread.
  PERFORM clockgrove.scrub_run_documents(NEW.tenant_id, ARRAY(SELECT f.run_id FROM clockgrove.media_forgotten_runs f
    WHERE (f.tenant_id, f.world_id, f.object_id) = (NEW.tenant_id, NEW.world_id, NEW.object_id)));
  DELETE FROM clockgrove.taken_back_rows r WHERE (r.tenant_id, r.world_id) = (NEW.tenant_id, NEW.world_id) AND CASE r.store
    WHEN 'media_writings' THEN r.held ->> 'object_id' = NEW.object_id
    WHEN 'cognitive_events' THEN r.held ->> 'event_id' = ANY (about)
    -- These hold what they were made from, by its id.
    WHEN 'consolidation_jobs' THEN EXISTS (SELECT FROM (SELECT NEW.object_id UNION ALL SELECT unnest(about)
        UNION ALL SELECT coalesce(own.payload ->> 'beliefId', own.payload ->> 'episodeId') FROM clockgrove.cognitive_record own
         WHERE own.tenant_id = NEW.tenant_id AND own.world_id = NEW.world_id AND own.event_id = ANY (about)) AS named(id)
      WHERE r.held::text LIKE '%' || to_jsonb(named.id)::text || '%')
    WHEN 'rule_firings' THEN EXISTS (SELECT FROM (SELECT NEW.object_id UNION ALL SELECT unnest(about)) AS named(id)
      WHERE r.held::text LIKE '%' || named.id || '%')
    ELSE false END;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.forget_taken_back() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER media_forgettings_forget_taken_back AFTER INSERT OR UPDATE ON clockgrove.media_forgettings
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION clockgrove.forget_taken_back();

-- What of `news` is still so: each kind of it but those whose event was taken back. A claim's warning is no
-- event, and is worked out again whenever it is told.
CREATE FUNCTION clockgrove.news_in_play(t text, tl text, news jsonb) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT coalesce(jsonb_object_agg(one.kind, one.told), '{}') FROM jsonb_each(news) AS one(kind, told)
   WHERE NOT EXISTS (SELECT FROM clockgrove.journal_events e JOIN clockgrove.taken_back gone USING (tenant_id, timeline_id, partition_id)
     WHERE (e.tenant_id, e.timeline_id, e.event_id) = (t, tl, one.told ->> 'eventId')
       AND e.partition_sequence > gone.after_sequence AND e.partition_sequence <= gone.through_sequence)
$$;
REVOKE ALL ON FUNCTION clockgrove.news_in_play(text,text,jsonb) FROM PUBLIC;

-- Lets go of news that waits to be told and was taken back. A signal no post of which is recorded as delivered
-- is unmade, so that it uses up nothing, and what else it told waits again; a delivered one stays, and is sent
-- to no other address when none of its news is left. Whoever loses news so is looked at again from their last act on,
-- or from what they were told since, for what is left may stand behind it. A sweep that was looking
-- meanwhile (30_news_signals.sql) keeps nothing of what it found.
CREATE FUNCTION clockgrove.reconcile_news(t text, w text, tl text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  place record;
  signal clockgrove.member_news_signals;
  left_over jsonb;
  waits jsonb;
  told_through bigint;
  lost boolean;
BEGIN
  FOR place IN SELECT p.principal_id, p.space_id, p.acted_at, p.waiting, s.partition_id FROM clockgrove.member_news_places p
      JOIN clockgrove.partition_states s USING (tenant_id, world_id, timeline_id, space_id)
     WHERE (p.tenant_id, p.world_id, p.timeline_id) = (t, w, tl) ORDER BY p.principal_id, p.space_id FOR UPDATE OF p LOOP
    waits := clockgrove.news_in_play(t, tl, place.waiting);
    lost := waits <> place.waiting;
    told_through := 0;
    FOR signal IN SELECT * FROM clockgrove.member_news_signals g WHERE (g.tenant_id, g.world_id, g.timeline_id, g.principal_id, g.space_id)
        = (t, w, tl, place.principal_id, place.space_id) AND g.decision ->> 'status' <> 'rejected' LOOP
      left_over := clockgrove.news_in_play(t, tl, signal.told);
      IF left_over <> signal.told AND signal.delivered_at IS NULL THEN
        lost := true;
        waits := left_over || waits;
        DELETE FROM clockgrove.member_news_signals g WHERE (g.tenant_id, g.world_id, g.timeline_id, g.principal_id, g.event_id)
          = (t, w, tl, place.principal_id, signal.event_id);
        left_over := '{}';
      ELSE
        told_through := greatest(told_through, (SELECT max(e.partition_sequence) FROM jsonb_each(signal.told) AS one(kind, told)
          JOIN clockgrove.journal_events e ON (e.tenant_id, e.event_id) = (t, one.told ->> 'eventId')
         WHERE (e.timeline_id, e.partition_id) = (tl, place.partition_id)));
      END IF;
      IF left_over = '{}' THEN
        UPDATE clockgrove.member_news_addresses a SET signal_id = NULL, attempt_at = NULL, attempts = 0
         WHERE (a.tenant_id, a.world_id, a.timeline_id, a.principal_id, a.space_id, a.signal_id)
           = (t, w, tl, place.principal_id, place.space_id, signal.event_id);
      END IF;
    END LOOP;
    UPDATE clockgrove.member_news_places p SET leased_until = NULL, waiting = waits,
        looked_through = CASE WHEN lost THEN least(p.looked_through, greatest(told_through, (SELECT max(e.partition_sequence)
          FROM clockgrove.events e WHERE (e.tenant_id, e.timeline_id, e.partition_id) = (t, tl, place.partition_id)
           AND e.recorded_at <= place.acted_at), 0)) ELSE p.looked_through END
     WHERE (p.tenant_id, p.world_id, p.timeline_id, p.principal_id, p.space_id) = (t, w, tl, place.principal_id, place.space_id);
  END LOOP;
  -- Where nothing is registered any more, as when the last address was gone, nobody is left to tell the rest.
  DELETE FROM clockgrove.member_news_signals g WHERE (g.tenant_id, g.world_id, g.timeline_id) = (t, w, tl)
    AND g.decision ->> 'status' <> 'rejected' AND g.delivered_at IS NULL AND clockgrove.news_in_play(t, tl, g.told) <> g.told
    AND NOT EXISTS (SELECT FROM clockgrove.member_news_places p WHERE (p.tenant_id, p.world_id, p.timeline_id, p.principal_id, p.space_id)
      = (g.tenant_id, g.world_id, g.timeline_id, g.principal_id, g.space_id));
END $$;
REVOKE ALL ON FUNCTION clockgrove.reconcile_news(text,text,text) FROM PUBLIC;

-- What the engine spent and sent in a world since a moment, which no undo gets back: calls to a model, those
-- under way too, and what went outside the world: what characters began to do there, whenever it was asked for,
-- and news delivered to a player's storyteller, which stays counted. A reply is told in the world, and is not that.
CREATE FUNCTION clockgrove.spent_since(t text, w text, tl text, since timestamptz) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT jsonb_build_object(
    'modelCalls', (SELECT coalesce(sum(coalesce((u.quantities ->> 'calls')::bigint, 1)), 0) FROM clockgrove.usage_events u
        WHERE (u.tenant_id, u.world_id, u.timeline_id) = (t, w, tl) AND u.category = 'model_call' AND u.occurred_at >= since)
      + (SELECT coalesce(sum(r.calls), 0) FROM clockgrove.usage_reservations r
        WHERE (r.tenant_id, r.world_id, r.timeline_id) = (t, w, tl) AND r.category = 'model_call' AND r.expires_at > statement_timestamp()),
    'sent', (SELECT count(*) FROM clockgrove.effect_attempts a WHERE (a.tenant_id, a.world_id, a.timeline_id) = (t, w, tl)
        AND a.started_at >= since)
      + (SELECT count(*) FROM clockgrove.member_news_signals g WHERE (g.tenant_id, g.world_id, g.timeline_id) = (t, w, tl)
        AND g.delivered_at >= since))
$$;
REVOKE ALL ON FUNCTION clockgrove.spent_since(text,text,text,timestamptz) FROM PUBLIC;

-- Whether anyone may come in: then time that runs on its own is everyone's, and nobody takes it back.
CREATE FUNCTION clockgrove.undo_is_everyones(t text, tl text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT FROM clockgrove.undo_lines l JOIN clockgrove_birth.kept_worlds k USING (tenant_id, world_id)
   WHERE (l.tenant_id, l.timeline_id) = (t, tl) AND k.entry = 'anyone')
$$;
REVOKE ALL ON FUNCTION clockgrove.undo_is_everyones(text,text) FROM PUBLIC;

-- Whether the caller has an act to take back in this world now: `take_back` then does it, or asks whoever
-- has acted since. It answers a member about themselves alone, and is false for anyone else.
CREATE FUNCTION clockgrove.may_undo(w text, tl text, running boolean) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT FROM clockgrove.world_memberships m WHERE (m.tenant_id, m.world_id, m.timeline_id, m.principal_id)
      = (clockgrove.runtime_tenant_id(), w, tl, clockgrove.runtime_principal_id()) AND clockgrove.membership_in_force(m))
     AND NOT (running AND clockgrove.undo_is_everyones(clockgrove.runtime_tenant_id(), tl))
     AND coalesce((SELECT NOT EXISTS (SELECT FROM clockgrove.fork_manifests f
           WHERE (f.tenant_id, f.parent_timeline_id) = (p.tenant_id, p.timeline_id) AND f.created_at >= p.acted_at)
         FROM clockgrove.undo_points p
        WHERE (p.tenant_id, p.world_id, p.timeline_id, p.principal_id) = (clockgrove.runtime_tenant_id(), w, tl, clockgrove.runtime_principal_id())
          AND NOT p.entry ORDER BY p.point_id DESC LIMIT 1), false)
$$;
REVOKE ALL ON FUNCTION clockgrove.may_undo(text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.may_undo(text,text,boolean) TO clockgrove_runtime;

-- A firing that waits again though its command was decided after the point: that receipt is of the line left
-- behind. The firing is set aside with it, and waits under an id of its own, so that its command runs anew. One
-- whose command was decided before the point keeps its receipt, and is settled from it.
CREATE FUNCTION clockgrove.renew_firings(t text, tl text, since timestamptz, went bigint) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  firing clockgrove.rule_firings;
  was jsonb;
  anew text;
BEGIN
  FOR firing IN SELECT f.* FROM clockgrove.rule_firings f JOIN clockgrove.command_receipts r ON (r.tenant_id, r.command_id) = (f.tenant_id, f.command_id)
     WHERE (f.tenant_id, f.timeline_id, f.disposition) = (t, tl, 'pending')
       AND CASE WHEN r.status = 'committed' AND r.canonical_event_ids <> '{}' THEN EXISTS (
           SELECT FROM clockgrove.journal_events e JOIN clockgrove.taken_back gone USING (tenant_id, timeline_id, partition_id)
            WHERE (e.tenant_id, e.timeline_id, e.command_id) = (t, tl, f.command_id)
              AND e.partition_sequence > gone.after_sequence AND e.partition_sequence <= gone.through_sequence)
         -- One that changed nothing left no event to go by.
         ELSE r.status IN ('committed', 'rejected') AND r.committed_at >= since END LOOP
    was := to_jsonb(firing);
    anew := encode(sha256(convert_to(firing.firing_id || '/line/' || went, 'UTF8')), 'hex');
    DELETE FROM clockgrove.rule_firings f WHERE (f.tenant_id, f.firing_id) = (t, firing.firing_id);
    INSERT INTO clockgrove.taken_back_rows (tenant_id, world_id, timeline_id, store, held, line)
      VALUES (t, firing.world_id, tl, 'rule_firings', was, went - 1);
    -- An undo to an earlier point finds the firing as it was.
    INSERT INTO clockgrove.undo_images (tenant_id, timeline_id, store, row_key, was)
      VALUES (t, tl, 'rule_firings', jsonb_build_object('tenant_id', t, 'firing_id', firing.firing_id), was),
             (t, tl, 'rule_firings', jsonb_build_object('tenant_id', t, 'firing_id', 'rule-firing:' || anew), NULL);
    firing.firing_id := 'rule-firing:' || anew;
    firing.command_id := 'trusted:rule:' || anew;
    INSERT INTO clockgrove.rule_firings SELECT firing.*;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION clockgrove.renew_firings(text,text,timestamptz,bigint) FROM PUBLIC;

-- Restores the world of the open command to just before its caller's last act, or says why not:
-- `refused` is a code, and `waiting` names the players who have yet to agree, but for any who only gave
-- orders in secret. The caller then writes the undo as an event. `p_action` is the act's: undo, undo-agree or undo-decline; `p_running`, whether
-- time runs on its own.
CREATE FUNCTION clockgrove.take_back(p_action jsonb, p_running boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  t text := clockgrove.runtime_tenant_id();
  who text := clockgrove.runtime_principal_id();
  opened jsonb := nullif(current_setting('app.journal_command', true), '')::jsonb;
  tl text := opened ->> 'timelineId';
  part text := opened #>> '{route,partitionId}';
  line clockgrove.undo_lines;
  asked clockgrove.undo_requests;
  point clockgrove.undo_points;
  latest bigint;
  waiting jsonb;
  taken jsonb;
  held record;
  named text;
  made text;
  target text;
  setting text;
  matching text;
  facts jsonb := '[]';
  -- What each changed row held at the point. No temporary table: a caller could have made one of its name, whose
  -- triggers would run as the schema's owner.
  firsts clockgrove.undo_images[];
  changed clockgrove.undo_images[];
  -- The conversations where a turn that is taken back is still being answered.
  answering text[];
  went bigint;
  state clockgrove.partition_states;
BEGIN
  IF t IS NULL OR who IS NULL OR opened ->> 'tenantId' IS DISTINCT FROM t THEN
    RAISE EXCEPTION 'no journal command is open for this request' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('undo/' || t || '/' || tl, 2172));
  SELECT * INTO line FROM clockgrove.undo_lines l WHERE (l.tenant_id, l.timeline_id) = (t, tl);
  IF NOT FOUND THEN RETURN '{"refused": "not-private"}'; END IF;
  IF p_running AND clockgrove.undo_is_everyones(t, tl) THEN RETURN '{"refused": "world-goes-on"}'; END IF;
  SELECT * INTO asked FROM clockgrove.undo_requests r WHERE (r.tenant_id, r.timeline_id) = (t, tl);
  SELECT max(p.point_id) INTO latest FROM clockgrove.undo_points p WHERE (p.tenant_id, p.timeline_id) = (t, tl);
  IF p_action ->> 'kind' = 'undo' THEN
    SELECT * INTO point FROM clockgrove.undo_points p
     WHERE (p.tenant_id, p.timeline_id, p.principal_id) = (t, tl, who) AND NOT p.entry ORDER BY p.point_id DESC LIMIT 1;
    IF NOT FOUND THEN RETURN '{"refused": "nothing-to-undo"}'; END IF;
    IF asked.point_id IS DISTINCT FROM point.point_id THEN
      asked := ROW(t, line.world_id, tl, opened ->> 'commandId', point.point_id,
        CASE WHEN NOT point.secret THEN coalesce(point.persona_id, who) END, '{}'::jsonb);
    END IF;
  ELSE
    SELECT * INTO point FROM clockgrove.undo_points p WHERE (p.tenant_id, p.timeline_id, p.point_id) = (t, tl, asked.point_id);
    IF NOT FOUND OR asked.request_id IS DISTINCT FROM p_action ->> 'undoId' THEN RETURN '{"refused": "no-such-undo"}'; END IF;
    IF p_action ->> 'kind' = 'undo-decline' THEN
      DELETE FROM clockgrove.undo_requests r WHERE (r.tenant_id, r.timeline_id) = (t, tl);
      RETURN '{"refused": "undo-declined"}';
    END IF;
  END IF;
  -- A yes covers what had been done when it was said: whoever has acted since must say it again.
  asked.agreed := asked.agreed || jsonb_build_object(who, latest);
  -- One who has only given orders in secret is waited for, and not named.
  SELECT CASE WHEN count(*) > 0 THEN coalesce(jsonb_agg(DISTINCT coalesce(p.persona_id, p.principal_id)) FILTER (WHERE NOT p.secret), '[]') END
    INTO waiting FROM clockgrove.undo_points p
   WHERE (p.tenant_id, p.timeline_id) = (t, tl) AND p.point_id >= point.point_id
     AND p.point_id > coalesce((asked.agreed ->> p.principal_id)::bigint, 0);
  IF waiting IS NOT NULL THEN
    INSERT INTO clockgrove.undo_requests SELECT asked.*
      ON CONFLICT (tenant_id, timeline_id) DO UPDATE SET request_id = EXCLUDED.request_id,
        point_id = EXCLUDED.point_id, asked_by = EXCLUDED.asked_by, agreed = EXCLUDED.agreed;
    RETURN jsonb_build_object('refused', 'agreement-needed', 'waiting', waiting, 'undoId', asked.request_id);
  END IF;
  IF EXISTS (SELECT FROM clockgrove.fork_manifests f
      WHERE (f.tenant_id, f.parent_timeline_id) = (t, tl) AND f.created_at >= point.acted_at) THEN
    RETURN '{"refused": "previewed"}';
  END IF;

  SELECT jsonb_build_object('acts', count(*), 'players', coalesce(jsonb_agg(DISTINCT p.persona_id)
      FILTER (WHERE NOT p.secret), '[]')) INTO taken
    FROM clockgrove.undo_points p WHERE (p.tenant_id, p.timeline_id) = (t, tl) AND p.point_id >= point.point_id AND NOT p.entry;
  PERFORM set_config('app.taking_back', pg_current_xact_id()::text, true);
  PERFORM 1 FROM clockgrove.timeline_partitions h WHERE (h.tenant_id, h.timeline_id) = (t, tl) ORDER BY h.partition_id FOR UPDATE;

  -- The first image after the point is what each row held at it.
  firsts := ARRAY(SELECT DISTINCT ON (i.store, i.row_key) i FROM clockgrove.undo_images i
   WHERE (i.tenant_id, i.timeline_id) = (t, tl) AND (i.xid = point.xid OR NOT pg_visible_in_snapshot(i.xid, point.seen))
   ORDER BY i.store, i.row_key, i.image_id);

  -- What the journal gained since goes out of play, with the stretches it holds already.
  FOR held IN SELECT e.partition_id, min(e.partition_sequence) - 1 AS after, h.head_sequence AS through
      FROM clockgrove.journal_events e JOIN clockgrove.timeline_partitions h USING (tenant_id, timeline_id, partition_id)
     WHERE e.tenant_id = t AND e.world_id = line.world_id AND e.timeline_id = tl
       AND e.transaction_id >= pg_snapshot_xmin(point.seen)
       AND (e.transaction_id = point.xid OR NOT pg_visible_in_snapshot(e.transaction_id, point.seen))
     GROUP BY e.partition_id, h.head_sequence LOOP
    facts := facts || (SELECT coalesce(jsonb_agg(e.payload -> 'fact' ORDER BY e.partition_sequence), '[]') FROM clockgrove.events e
      WHERE (e.tenant_id, e.timeline_id, e.partition_id) = (t, tl, held.partition_id) AND e.partition_sequence > held.after
        AND e.event_type = 'visitor.commons' AND e.payload #>> '{fact,action}' IN ('game-start', 'game-points', 'undone'));
    WITH joined AS (DELETE FROM clockgrove.taken_back b WHERE (b.tenant_id, b.timeline_id, b.partition_id) = (t, tl, held.partition_id)
      AND b.through_sequence >= held.after RETURNING b.after_sequence)
    INSERT INTO clockgrove.taken_back SELECT t, line.world_id, tl, held.partition_id,
      least(held.after, (SELECT min(after_sequence) FROM joined)), held.through;
    -- A snapshot that holds any of it is of the line left behind, and nothing waits to be told of it.
    DELETE FROM clockgrove.snapshots s WHERE (s.tenant_id, s.timeline_id, s.partition_id) = (t, tl, held.partition_id)
      AND s.covered_partition_sequence > held.after;
    UPDATE clockgrove.event_dispatches d SET status = 'delivered', settled_at = statement_timestamp()
      FROM clockgrove.journal_events e WHERE (e.tenant_id, e.event_id) = (d.tenant_id, d.event_id)
       AND (e.tenant_id, e.timeline_id, e.partition_id) = (t, tl, held.partition_id) AND e.partition_sequence > held.after
       AND d.status IN ('pending', 'leased');
  END LOOP;

  -- A turn still being answered has not touched its conversation yet, which is reached into all the same.
  answering := ARRAY(SELECT DISTINCT f.session_id
    FROM clockgrove.undo_points p JOIN clockgrove.conversation_turn_fibers f ON (f.tenant_id, f.timeline_id) = (p.tenant_id, p.timeline_id)
     AND p.principal_id = f.principal_id AND p.command_id = clockgrove.act_of_turn(f)
   WHERE (p.tenant_id, p.timeline_id) = (t, tl) AND p.point_id >= point.point_id
     AND f.phase NOT IN ('completed', 'rejected', 'cancelled', 'failed', 'abandoned'));
  firsts := firsts || ARRAY(SELECT ROW(t, tl, 0, point.xid, 'conversation_sessions',
      jsonb_build_object('session_id', s.session_id), to_jsonb(s))::clockgrove.undo_images
    FROM clockgrove.conversation_sessions s WHERE s.tenant_id = t AND s.session_id = ANY (answering)
     AND NOT EXISTS (SELECT FROM unnest(firsts) AS u WHERE u.store = 'conversation_sessions' AND u.row_key ->> 'session_id' = s.session_id));

  -- A conversation it reaches into is over; its words stay where they are, marked by their entry here.
  -- Its thread goes by a new name from now on, so that the next Talk there opens another. A caller may have given
  -- any name to a thread, a session's id too, so this one is made here.
  -- One its player had archived already is marked too, when words in it are taken back or still being answered.
  WITH ended AS (UPDATE clockgrove.conversation_sessions s SET state = 'archived', updated_at = statement_timestamp()
      FROM unnest(firsts) AS f WHERE f.store = 'conversation_sessions' AND (s.tenant_id, s.session_id) = (t, f.row_key ->> 'session_id')
       AND (s.state = 'active' OR s.state = 'archived' AND (s.session_id = ANY (answering)
         OR s.message_count > coalesce((f.was ->> 'message_count')::bigint, 0)))
      RETURNING s.session_id, coalesce((f.was ->> 'message_count')::bigint, 0) AS said),
    freed AS (UPDATE clockgrove.channel_bindings b SET thread_id = 'taken-back:' || gen_random_uuid() FROM ended e WHERE (b.tenant_id, b.session_id) = (t, e.session_id))
  INSERT INTO clockgrove.taken_back_rows (tenant_id, world_id, timeline_id, store, held, line)
    SELECT t, line.world_id, tl, 'conversation_sessions', jsonb_build_object('session_id', e.session_id, 'after_message', e.said), line.line FROM ended e;

  -- First the rows that may now name an added one go back. Then added rows go, those that refer to
  -- others before them, so that what they had taken the place of can return after. What was a record is
  -- set aside whole; the rest can be made again.
  FOR held IN SELECT s.*, step.n AS step FROM clockgrove.undo_stores() s CROSS JOIN (VALUES (1), (2), (3)) AS step(n)
     WHERE CASE step.n WHEN 2 THEN true ELSE (step.n = 1) = (s.store IN ('graph_nodes', 'graph_edges', 'actor_beliefs', 'actor_relationships')) END
       AND s.store <> 'conversation_sessions' AND EXISTS (SELECT FROM unnest(firsts) AS f WHERE f.store = s.store)
     ORDER BY step.n, CASE step.n WHEN 2 THEN -s.place ELSE s.place END LOOP
    changed := ARRAY(SELECT f FROM unnest(firsts) AS f WHERE f.store = held.store);
    IF held.step = 2 THEN
      SELECT string_agg(format('gone.%1$I = keyed.%1$I', k), ' AND ') INTO matching FROM unnest(held.keys) AS k;
      -- One schedule may wait where another did, so all that changed make way for what was.
      EXECUTE format('WITH gone AS (DELETE FROM clockgrove.%1$I AS gone USING unnest($5) AS f
          CROSS JOIN LATERAL jsonb_populate_record(NULL::clockgrove.%1$I, f.row_key) AS keyed
          WHERE (f.was IS NULL OR %4$L) AND %2$s RETURNING to_jsonb(gone) AS held)
        INSERT INTO clockgrove.taken_back_rows (tenant_id, world_id, timeline_id, store, held, line)
        SELECT $1, $2, $3, %1$L, gone.held, $4 FROM gone WHERE %3$L', held.store, matching,
        held.store IN ('cognitive_events', 'actor_documents', 'actor_document_versions', 'document_change_sets', 'actor_policy_bindings',
          'consolidation_jobs', 'rule_firings', 'media_writings', 'field_guide_operations'), held.store = 'partition_schedules') USING t, line.world_id, tl, line.line, changed;
      CONTINUE;
    END IF;
    SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum), string_agg('made.' || quote_ident(a.attname), ', ' ORDER BY a.attnum),
           string_agg(format('%1$I = EXCLUDED.%1$I', a.attname), ', ' ORDER BY a.attnum) FILTER (WHERE a.attname <> ALL (held.keys)
             AND NOT (held.store = 'partition_states' AND a.attname = ANY ('{covered_head_sequence,clock_owner_generation,clock_owner_id,catch_up_run_id,catch_up_owner_generation,catch_up_policy_version,catch_up_wall_time,catch_up_step,catch_up_reconcile_attempted_at,snapshot_attempted_at}'))),
           (SELECT string_agg(quote_ident(k), ', ') FROM unnest(held.keys) AS k)
      INTO named, made, setting, target
      FROM pg_catalog.pg_attribute a WHERE a.attrelid = ('clockgrove.' || held.store)::regclass AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '';
    EXECUTE format('INSERT INTO clockgrove.%1$I (%2$s) SELECT %5$s FROM unnest($1) AS f
      CROSS JOIN LATERAL jsonb_populate_record(NULL::clockgrove.%1$I, f.was) AS made WHERE f.was IS NOT NULL
      ON CONFLICT (%3$s) DO %4$s', held.store, named, target, coalesce('UPDATE SET ' || setting, 'NOTHING'), made) USING changed;
  END LOOP;
  DELETE FROM clockgrove.retrieval_cache c WHERE (c.tenant_id, c.world_id, c.timeline_id) = (t, line.world_id, tl);

  -- What anyone sent to be done after the act now taken back is never done, whether or not they have acted since,
  -- and is off their list if it was. What they had sent before it still waits, as it did then.
  UPDATE clockgrove.waiting_acts w SET request = NULL, settled_at = statement_timestamp(),
      refusal = '{"code": "taken-back", "reason": "It was taken back before its time came. Nothing happened."}'
   WHERE (w.tenant_id, w.world_id, w.timeline_id) = (t, line.world_id, tl) AND w.settled_at IS NULL
     AND w.asked_at >= point.acted_at;
  DELETE FROM clockgrove.waiting_acts w USING clockgrove.undo_points p
   WHERE (w.tenant_id, w.world_id, w.timeline_id) = (t, line.world_id, tl) AND w.refusal IS NULL AND w.settled_at IS NOT NULL
     AND (p.tenant_id, p.timeline_id, p.command_id) = (t, tl, w.command_id) AND p.point_id >= point.point_id;

  PERFORM clockgrove.reconcile_news(t, line.world_id, tl);
  DELETE FROM clockgrove.undo_requests r WHERE (r.tenant_id, r.timeline_id) = (t, tl);
  DELETE FROM clockgrove.undo_points p WHERE (p.tenant_id, p.timeline_id) = (t, tl) AND p.point_id >= point.point_id;
  DELETE FROM clockgrove.undo_images i WHERE (i.tenant_id, i.timeline_id) = (t, tl)
    AND (i.xid = point.xid OR NOT pg_visible_in_snapshot(i.xid, point.seen));
  UPDATE clockgrove.undo_lines l SET line = l.line + 1 WHERE (l.tenant_id, l.timeline_id) = (t, tl) RETURNING l.line INTO went;
  PERFORM clockgrove.renew_firings(t, tl, point.acted_at, went);
  PERFORM set_config('app.taking_back', '', true);

  SELECT * INTO STRICT state FROM clockgrove.partition_states s WHERE (s.tenant_id, s.timeline_id, s.partition_id) = (t, tl, part);
  PERFORM set_config('app.journal_command', jsonb_set(opened, '{basisRevision}', to_jsonb(state.revision::text))::text, true);
  RETURN taken || jsonb_build_object('facts', facts, 'engine', clockgrove.spent_since(t, line.world_id, tl, point.acted_at),
    'wallTime', floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint::text, 'aggregate', jsonb_build_object(
    'revision', state.revision::text, 'coveredHeadSequence', state.covered_head_sequence::text,
    'simulationTime', state.simulation_time::text, 'documentVersion', state.document_version, 'document', state.document,
    'rows', clockgrove.read_partition_rows(t, tl, part), 'documentHash', state.document_hash, 'stateHash', state.state_hash,
    'packContentHash', (SELECT i.content_hash FROM clockgrove_birth.pack_installations i WHERE (i.tenant_id, i.world_id) = (t, line.world_id))));
END $$;
REVOKE ALL ON FUNCTION clockgrove.take_back(jsonb,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.take_back(jsonb,boolean) TO clockgrove_runtime;

-- What a prompt's context is read under: it grows with each thing the world forgets and with each undo, so a
-- context read before either is made again (26_media_deletion.sql, `prompt_outdated`).
CREATE FUNCTION clockgrove.prompt_epoch(t text, w text) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT clockgrove.media_epoch(t, w) + coalesce((SELECT l.line FROM clockgrove.undo_lines l
    WHERE (l.tenant_id, l.world_id) = (t, w) AND clockgrove.has_runtime_context(t)), 0)
$$;
REVOKE ALL ON FUNCTION clockgrove.prompt_epoch(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.prompt_epoch(text,text) TO clockgrove_runtime;

-- The line a timeline is on, which stays so until the caller's transaction ends: no undo runs meanwhile. Work
-- done outside a command from what it read of the world asks one of these three before it writes. Each looks
-- in a statement of its own after the lock, so it sees an undo that it waited for. A town is always on 0.
CREATE FUNCTION clockgrove.hold_line(t text, tl text) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE THEN RETURN NULL; END IF;
  IF NOT EXISTS (SELECT FROM clockgrove.undo_lines l WHERE (l.tenant_id, l.timeline_id) = (t, tl)) THEN RETURN 0; END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('undo/' || t || '/' || tl, 2172));
  RETURN (SELECT l.line FROM clockgrove.undo_lines l WHERE (l.tenant_id, l.timeline_id) = (t, tl));
END $$;
REVOKE ALL ON FUNCTION clockgrove.hold_line(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.hold_line(text,text) TO clockgrove_runtime;

-- Whether nothing these commands did was taken back.
CREATE FUNCTION clockgrove.commands_in_play(t text, tl text, commands text[]) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  held bigint := clockgrove.hold_line(t, tl);
BEGIN
  -- None: the caller may not ask. The first line: nothing was ever taken back.
  IF held IS NULL OR held = 0 THEN RETURN held IS NOT NULL; END IF;
  RETURN NOT EXISTS (SELECT FROM clockgrove.journal_events e JOIN clockgrove.taken_back gone USING (tenant_id, timeline_id, partition_id)
    WHERE e.tenant_id = t AND e.timeline_id = tl AND e.command_id = ANY (commands)
      AND e.partition_sequence > gone.after_sequence AND e.partition_sequence <= gone.through_sequence);
END $$;
REVOKE ALL ON FUNCTION clockgrove.commands_in_play(text,text,text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.commands_in_play(text,text,text[]) TO clockgrove_runtime;

-- Whether a rule firing is still to be acted on: an undo sets aside those made after its point.
CREATE FUNCTION clockgrove.firing_in_play(t text, tl text, firing text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  held bigint := clockgrove.hold_line(t, tl);
BEGIN
  -- None: the caller may not ask. The first line: nothing was ever taken back.
  IF held IS NULL OR held = 0 THEN RETURN held IS NOT NULL; END IF;
  RETURN EXISTS (SELECT FROM clockgrove.rule_firings f WHERE (f.tenant_id, f.timeline_id, f.firing_id) = (t, tl, firing));
END $$;
REVOKE ALL ON FUNCTION clockgrove.firing_in_play(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.firing_in_play(text,text,text) TO clockgrove_runtime;

-- Whether the words a guest's Talk began with are out of play: then nobody answers them any more. `part`
-- is the Talk's id, or that of any command of it.
CREATE FUNCTION clockgrove.talk_taken_back(t text, part text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT clockgrove.has_runtime_context(t) AND part LIKE 'guest-talk:%' AND EXISTS (
    SELECT FROM clockgrove.journal_events said JOIN clockgrove.taken_back gone USING (tenant_id, timeline_id, partition_id)
     WHERE (said.tenant_id, said.command_id, said.principal_id) = (t, left(part, 75) || ':said', clockgrove.runtime_principal_id())
       AND said.partition_sequence > gone.after_sequence AND said.partition_sequence <= gone.through_sequence)
$$;
REVOKE ALL ON FUNCTION clockgrove.talk_taken_back(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.talk_taken_back(text,text) TO clockgrove_runtime;

-- Whether an undo ended this conversation: it is not opened again, and no turn there does anything more. Only its
-- participants are told, so to anyone else it is like one that never was.
CREATE FUNCTION clockgrove.conversation_taken_back(t text, tl text, s text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT clockgrove.runtime_can_access(t, 'conversation') AND clockgrove.runtime_conversation_participant(t, s)
    AND EXISTS (SELECT FROM clockgrove.taken_back_rows gone WHERE (gone.tenant_id, gone.timeline_id, gone.store) = (t, tl, 'conversation_sessions') AND gone.held ->> 'session_id' = s)
$$;
REVOKE ALL ON FUNCTION clockgrove.conversation_taken_back(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.conversation_taken_back(text,text,text) TO clockgrove_runtime;

-- The question open in a world, as its caller may see it: what to agree to, whose act it is about unless that
-- was given in secret, and whether it waits for them.
CREATE FUNCTION clockgrove.asked_undo(w text, tl text) RETURNS TABLE(undo_id text, asked_by text, needs_you boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT r.request_id, r.asked_by, EXISTS (SELECT FROM clockgrove.undo_points p
      WHERE (p.tenant_id, p.timeline_id, p.principal_id) = (r.tenant_id, r.timeline_id, clockgrove.runtime_principal_id())
        AND p.point_id >= r.point_id AND p.point_id > coalesce((r.agreed ->> p.principal_id)::bigint, 0))
    FROM clockgrove.undo_requests r
   WHERE (r.tenant_id, r.world_id, r.timeline_id) = (clockgrove.runtime_tenant_id(), w, tl)
     AND EXISTS (SELECT FROM clockgrove.world_memberships m WHERE (m.tenant_id, m.world_id, m.timeline_id, m.principal_id)
       = (r.tenant_id, r.world_id, r.timeline_id, clockgrove.runtime_principal_id()) AND clockgrove.membership_in_force(m))
$$;
REVOKE ALL ON FUNCTION clockgrove.asked_undo(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.asked_undo(text,text) TO clockgrove_runtime;

-- A context read before an undo is made again, as one read before a deletion is.
CREATE OR REPLACE FUNCTION clockgrove.prompt_outdated(t text, w text, seen bigint, prompt text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF NOT clockgrove.runtime_can_access(t, 'conversation') THEN
    RAISE EXCEPTION 'prompt check refused' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('brought-media/' || t || '/' || w, 1930));
  PERFORM clockgrove.hold_line(t, l.timeline_id) FROM clockgrove.undo_lines AS l WHERE l.tenant_id = t AND l.world_id = w;
  IF clockgrove.prompt_epoch(t, w) = seen THEN RETURN false; END IF;
  UPDATE clockgrove.artifact_references AS kept SET inline_content = NULL, erased_at = statement_timestamp()
   WHERE kept.tenant_id = t AND kept.world_id = w AND kept.artifact_id = prompt AND kept.erased_at IS NULL
     AND clockgrove.unclaimed_prompt(t, kept.artifact_id);
  RETURN true;
END $$;

-- Where the lines of every document these runs wrote came from, version by version: `told` are the
-- places of the lines one of them added, there or in an earlier version that every version since has
-- carried on. What the line says never counts. `added`: this version is such a run's own and adds
-- some. A line that was taken out and later written anew is its new writer's. Versions an undo took back
-- (30_undo.sql) are among them, each followed on its own `stretch` from `made_at` `until` it went. `here`: the
-- version is of that very stretch, and not only one that a version of it followed.
DROP FUNCTION clockgrove.document_lines_of(text,text[]);
CREATE FUNCTION clockgrove.document_lines_of(t text, runs text[])
RETURNS TABLE(document text, stretch bigint, edition integer, lines text[], told integer[], added boolean, made_at timestamptz, until timestamptz, here boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  written record;
  before text[];
  marked boolean[];
  said text[];
  places integer[];
  origin integer[];
BEGIN
  FOR written IN
    SELECT v.document, v.stretch, v.version, v.content, coalesce(v.run_id = ANY (runs), false) AS own,
           v.made_at, v.until, v.own AS of_it
      FROM clockgrove.document_stretches(t, ARRAY(SELECT DISTINCT theirs.document_id FROM clockgrove.document_record AS theirs
        WHERE theirs.tenant_id = t AND theirs.run_id = ANY (runs))) AS v
     ORDER BY v.document, v.stretch, v.version
  LOOP
    IF (document, stretch) IS DISTINCT FROM (written.document, written.stretch) THEN
      before := '{}';
      marked := '{}';
    END IF;
    document := written.document;
    stretch := written.stretch;
    edition := written.version;
    lines := string_to_array(written.content, E'\n');
    SELECT coalesce(array_agg(btrim(l.line, E' \t\r') ORDER BY l.place), '{}'), coalesce(array_agg(l.place::integer ORDER BY l.place), '{}')
      INTO said, places FROM unnest(lines) WITH ORDINALITY AS l(line, place) WHERE btrim(l.line, E' \t\r') <> '';
    IF written.own OR true = ANY (marked) THEN
      origin := clockgrove.carried_lines(before, marked, said);
      SELECT coalesce(array_agg(coalesce(marked[o.place], written.own) ORDER BY o.at), '{}'),
             coalesce(bool_or(o.place IS NULL), false) AND written.own
        INTO marked, added FROM unnest(origin) WITH ORDINALITY AS o(place, at);
    ELSE
      marked := array_fill(false, ARRAY[cardinality(said)]);
      added := false;
    END IF;
    told := ARRAY(SELECT places[m.at] FROM unnest(marked) WITH ORDINALITY AS m(is_told, at) WHERE m.is_told ORDER BY m.at);
    before := said;
    RETURN QUERY SELECT document, stretch, edition, lines, told, added, written.made_at, written.until, written.of_it;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION clockgrove.document_lines_of(text,text[]) FROM PUBLIC;
CREATE OR REPLACE FUNCTION clockgrove.scrub_run_documents(t text, runs text[]) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  written record;
  document text;
  stretch bigint;
  before text[];
  kept text[];
  replaced text[];
  back text[];
  line text;
  room integer;
  cleaned text;
BEGIN
  PERFORM 1 FROM clockgrove.actor_documents AS d WHERE d.tenant_id = t AND d.document_id IN (
      SELECT v.document_id FROM clockgrove.document_change_sets AS made
        JOIN clockgrove.actor_document_versions AS v USING (tenant_id, change_set_id)
       WHERE made.tenant_id = t AND made.run_id = ANY (runs))
    ORDER BY d.document_id FOR UPDATE;
  FOR written IN SELECT * FROM clockgrove.document_lines_of(t, runs) LOOP
    IF (document, stretch) IS DISTINCT FROM (written.document, written.stretch) THEN
      before := '{}';
      replaced := '{}';
    END IF;
    document := written.document;
    stretch := written.stretch;
    IF written.told = '{}' THEN
      before := written.lines;
      replaced := '{}';
      CONTINUE;
    END IF;
    SELECT coalesce(array_agg(l.line ORDER BY l.place), '{}') INTO kept
      FROM unnest(written.lines) WITH ORDINALITY AS l(line, place) WHERE NOT l.place = ANY (written.told);
    -- A later version that only carries the lines carries on what they replaced; its own edits stand.
    SELECT coalesce(array_agg(gone.line ORDER BY gone.place), '{}') INTO replaced FROM (
      SELECT l.line, l.place, btrim(l.line, E' \t\r') AS said,
             row_number() OVER (PARTITION BY btrim(l.line, E' \t\r') ORDER BY l.place) AS nth
        FROM unnest(CASE WHEN written.added THEN before ELSE replaced END) WITH ORDINALITY AS l(line, place)
    ) AS gone
     WHERE gone.said <> '' AND gone.nth > (SELECT count(*) FROM unnest(kept) AS k(line) WHERE btrim(k.line, E' \t\r') = gone.said);
    room := 8193 - (SELECT coalesce(sum(octet_length(k.line) + 1), 0) FROM unnest(kept) AS k(line));
    back := '{}';
    FOREACH line IN ARRAY replaced LOOP
      IF octet_length(line) < room THEN
        back := array_append(back, line);
        room := room - octet_length(line) - 1;
      END IF;
    END LOOP;
    SELECT coalesce(string_agg(all_of.line, E'\n' ORDER BY all_of.place, all_of.within), '') INTO cleaned FROM (
      SELECT l.line, l.place, 0::bigint AS within FROM unnest(written.lines) WITH ORDINALITY AS l(line, place)
       WHERE NOT l.place = ANY (written.told)
      UNION ALL SELECT b.line, written.told[1], b.within FROM unnest(back) WITH ORDINALITY AS b(line, within)
    ) AS all_of;
    IF btrim(cleaned, E' \t\r\n') = '' THEN cleaned := ''; END IF;
    before := kept || replaced;
    -- One this stretch only follows is cleaned on its own.
    CONTINUE WHEN NOT written.here;
    IF written.until <> 'infinity' THEN
      UPDATE clockgrove.taken_back_rows AS aside
         SET held = aside.held || jsonb_build_object('content', cleaned, 'byte_length', octet_length(cleaned),
             'source_hash', encode(sha256(convert_to(cleaned, 'UTF8')), 'hex'),
             'state', CASE WHEN cleaned = '' THEN 'archived' ELSE aside.held ->> 'state' END)
       WHERE aside.tenant_id = t AND aside.store = 'actor_document_versions' AND aside.line = stretch
         AND aside.held ->> 'document_id' = document AND (aside.held ->> 'version')::integer = written.edition;
      CONTINUE;
    END IF;
    UPDATE clockgrove.actor_document_versions AS v
       SET content = cleaned, byte_length = octet_length(cleaned),
           source_hash = encode(sha256(convert_to(cleaned, 'UTF8')), 'hex'),
           state = CASE WHEN cleaned = '' THEN 'archived' ELSE v.state END
     WHERE v.tenant_id = t AND v.document_id = document AND v.version = written.edition;
    IF cleaned = '' THEN
      UPDATE clockgrove.actor_documents AS d SET state = 'archived'
       WHERE d.tenant_id = t AND d.document_id = document AND d.current_version = written.edition;
    END IF;
  END LOOP;
END $$;
CREATE OR REPLACE FUNCTION clockgrove.runs_recalling(t text, w text, recalled text[]) RETURNS text[]
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  touched text[];
  more text[];
BEGIN
  SELECT coalesce(array_agg(DISTINCT m.run_id), '{}') INTO touched
    FROM clockgrove.context_manifests AS m CROSS JOIN LATERAL jsonb_array_elements(m.entries) AS entry
   WHERE m.tenant_id = t AND m.world_id = w AND entry ->> 'decision' = 'included'
     AND entry ->> 'source' IN ('episode', 'belief') AND entry ->> 'sourceId' = ANY (recalled);
  WHILE touched <> '{}' LOOP
    WITH carried AS (
      SELECT l.document, l.edition::text AS version, l.made_at, l.until FROM clockgrove.document_lines_of(t, touched) AS l
       WHERE l.here AND l.told <> '{}'
    ), said AS (
      SELECT DISTINCT r.session_id, r.input_message_id || ':reply' AS message_id FROM clockgrove.agent_runs AS r
       WHERE r.tenant_id = t AND r.run_id = ANY (touched)
    ), read AS (
      SELECT m.run_id, m.session_id, entry ->> 'source' AS source, entry ->> 'sourceId' AS source_id,
             entry ->> 'version' AS version, m.created_at, coalesce(r.started_at, m.created_at) AS began
        FROM clockgrove.context_manifests AS m CROSS JOIN LATERAL jsonb_array_elements(m.entries) AS entry
        LEFT JOIN clockgrove.agent_runs AS r USING (tenant_id, run_id)
       WHERE m.tenant_id = t AND m.world_id = w AND NOT m.run_id = ANY (touched)
         AND entry ->> 'decision' = 'included' AND entry ->> 'source' IN ('document', 'message')
    )
    SELECT array_agg(DISTINCT found.run_id) INTO more FROM (
      SELECT read.run_id FROM read JOIN carried ON read.source = 'document'
         AND (read.source_id, read.version) = (carried.document, carried.version)
         AND read.created_at >= carried.made_at AND read.began < carried.until
      UNION ALL SELECT read.run_id FROM read JOIN said ON read.source = 'message'
         AND (read.session_id, read.source_id) = (said.session_id, said.message_id)
      UNION ALL SELECT r.run_id FROM said JOIN clockgrove.conversation_turn_fibers AS turn
          ON turn.tenant_id = t AND (turn.session_id, turn.said_message_id) = (said.session_id, said.message_id)
        JOIN clockgrove.agent_runs AS r
          ON (r.tenant_id, r.session_id, r.input_message_id) = (turn.tenant_id, turn.session_id, turn.message_id)
       WHERE NOT r.run_id = ANY (touched)
      UNION ALL SELECT child.run_id FROM clockgrove.agent_runs AS child
       WHERE child.tenant_id = t AND child.parent_run_id = ANY (touched) AND NOT child.run_id = ANY (touched)
      UNION ALL SELECT again.run_id FROM clockgrove.agent_runs AS r JOIN clockgrove.agent_runs AS again
          ON (again.tenant_id, again.session_id, again.input_message_id) = (r.tenant_id, r.session_id, r.input_message_id)
       WHERE r.tenant_id = t AND r.run_id = ANY (touched) AND NOT again.run_id = ANY (touched)
    ) AS found;
    EXIT WHEN more IS NULL;
    touched := touched || more;
  END LOOP;
  RETURN touched;
END $$;

-- The caller's signal `event` was posted to one of their addresses, which took it, whatever became of the
-- registration meanwhile: an undo (30_undo.sql) lets such a signal stand, and says it was sent.
CREATE FUNCTION clockgrove.member_news_delivered(t text, w text, tl text, event text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  UPDATE clockgrove.member_news_signals s SET delivered_at = statement_timestamp()
   WHERE clockgrove.has_runtime_context(t) AND s.tenant_id = t AND s.world_id = w AND s.timeline_id = tl
     AND s.principal_id = clockgrove.runtime_principal_id() AND s.event_id = event
$$;
REVOKE ALL ON FUNCTION clockgrove.member_news_delivered(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.member_news_delivered(text,text,text,text) TO clockgrove_runtime;

-- An erasure looks through what an undo set aside too.
CREATE OR REPLACE FUNCTION clockgrove.forget_media_thing(t text, w text, item text, gone text)
RETURNS TABLE(storage_key text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  about text[];
  recalled text[];
  runs text[];
  fresh boolean;
BEGIN
  -- The retrieval cache's lock comes first, as in every write of a character's memory, then the one
  -- a turn's claim shares: its run is either recorded already, or sees the new epoch.
  PERFORM pg_advisory_xact_lock(hashtextextended(t || ':' || w, 740)),
          pg_advisory_xact_lock(hashtextextended('brought-media/' || t || '/' || w, 1930));
  UPDATE clockgrove.media_desk_items AS kept SET state = 'erased', words = NULL, recorded_at = statement_timestamp()
   WHERE (kept.tenant_id, kept.world_id, kept.item_id) = (t, w, item) AND kept.state <> 'erased';
  -- What players wrote on it goes with it (issue 1932).
  DELETE FROM clockgrove.media_writings AS mark WHERE mark.tenant_id = t AND mark.world_id = w AND mark.object_id = gone;
  INSERT INTO clockgrove.media_forgettings (tenant_id, world_id, object_id) VALUES (t, w, gone) ON CONFLICT DO NOTHING;
  fresh := FOUND;
  -- Its events, then what cites them, however far: a perception, its episode, a belief drawn from it. Those
  -- that an undo took back (30_undo.sql) were recalled all the same.
  WITH RECURSIVE cited(event_id) AS (
    SELECT e.event_id FROM clockgrove.journal_events AS e
     WHERE e.tenant_id = t AND e.world_id = w AND e.event_type LIKE 'visitor.%'
       AND clockgrove.event_names_thing(e.payload, gone)
    UNION SELECT own.event_id FROM clockgrove.cognitive_record AS own
     WHERE own.tenant_id = t AND own.world_id = w
       AND (own.payload -> 'participants' ? gone OR own.payload #>> '{perceived,targetId}' = gone)
    UNION SELECT own.event_id FROM cited JOIN clockgrove.cognitive_record AS own
      ON own.tenant_id = t AND own.world_id = w
     AND (own.payload ->> 'sourceEventId' = cited.event_id
       OR own.payload #> '{provenance,sources}' @> jsonb_build_array(jsonb_build_object('id', cited.event_id)))
  ) SELECT coalesce(array_agg(cited.event_id), '{}') INTO about FROM cited;
  SELECT coalesce(array_agg(coalesce(own.payload ->> 'beliefId', own.payload ->> 'episodeId')), '{}') INTO recalled
    FROM clockgrove.cognitive_record AS own
   WHERE own.tenant_id = t AND own.world_id = w AND own.event_type IN ('EpisodeRecorded', 'BeliefRevised')
     AND own.event_id = ANY (about);
  -- Search rows are a projection of the journal: without these it is what a rebuild now writes, and
  -- their embeddings go with them.
  DELETE FROM clockgrove.cognitive_search AS known
   WHERE known.tenant_id = t AND known.world_id = w AND known.event_id = ANY (about);
  runs := clockgrove.runs_recalling(t, w, recalled);
  -- A turn committing now finishes first, or finds itself ended.
  PERFORM 1 FROM clockgrove.conversation_sessions AS open WHERE open.tenant_id = t AND open.session_id IN (
      SELECT r.session_id FROM clockgrove.agent_runs AS r WHERE r.tenant_id = t AND r.run_id = ANY (runs))
    ORDER BY open.session_id FOR UPDATE;
  INSERT INTO clockgrove.media_forgotten_runs (tenant_id, world_id, run_id, object_id, marked_at)
    SELECT t, w, run, gone, clock_timestamp() FROM unnest(runs) AS run ON CONFLICT DO NOTHING;
  PERFORM clockgrove.end_forgotten_runs(t, runs, false);
  PERFORM clockgrove.scrub_run_documents(t, runs);
  IF fresh THEN PERFORM clockgrove.erase_unclaimed_prompts(t, w, 'infinity'); END IF;
  RETURN QUERY SELECT kept.storage_key FROM clockgrove.artifact_references AS kept
    WHERE kept.tenant_id = t AND kept.world_id = w AND kept.erased_at IS NOT NULL AND kept.storage_key IS NOT NULL;
END $$;

-- News that an undo takes back is not told.
CREATE OR REPLACE FUNCTION clockgrove.keep_member_news_signal(t text, w text, tl text, s text, event text, asked integer, decided jsonb,
  news jsonb, at timestamptz, stale_hours integer)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  person text := clockgrove.runtime_principal_id();
  so_still jsonb;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('undo/' || t || '/' || tl, 2172));
  so_still := clockgrove.news_in_play(t, tl, news);
  IF news <> '{}' AND so_still = '{}' THEN RETURN; END IF;
  PERFORM 1 FROM clockgrove.member_news_places p WHERE p.tenant_id = t AND p.world_id = w AND p.timeline_id = tl
    AND p.principal_id = person AND p.space_id = s FOR KEY SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  INSERT INTO clockgrove.member_news_signals (tenant_id, world_id, timeline_id, principal_id, event_id, version, decision, space_id, told)
    VALUES (t, w, tl, person, event, asked, decided, s, so_still)
    ON CONFLICT ON CONSTRAINT member_news_signals_pkey DO UPDATE
      SET decision = excluded.decision, told = excluded.told, decided_at = excluded.decided_at;
  DELETE FROM clockgrove.member_news_signals g WHERE g.tenant_id = t AND g.world_id = w AND g.timeline_id = tl
    AND g.principal_id = person AND g.decision ->> 'status' = 'rejected'
    AND g.decided_at < statement_timestamp() - make_interval(hours => stale_hours);
  IF decided ->> 'status' = 'approved' THEN
    UPDATE clockgrove.member_news_addresses a SET signal_id = event, attempts = 0, attempt_at = at
     WHERE a.tenant_id = t AND a.world_id = w AND a.timeline_id = tl AND a.principal_id = person AND a.space_id = s;
  END IF;
END $$;
CREATE OR REPLACE FUNCTION clockgrove.member_news_looked(t text, w text, tl text, s text, through bigint, news jsonb, claims jsonb) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  UPDATE clockgrove.member_news_places p SET looked_through = greatest(p.looked_through, through), leased_until = NULL,
         waiting = CASE WHEN n.agreement ->> 'on' = 'true' THEN news ELSE '{}' END,
         warned = coalesce(claims, p.warned)
    FROM clockgrove.member_news n
   WHERE clockgrove.has_runtime_context(t) AND p.tenant_id = t AND p.world_id = w AND p.timeline_id = tl
     AND p.principal_id = clockgrove.runtime_principal_id() AND p.space_id = s AND p.leased_until IS NOT NULL
     AND (n.tenant_id, n.world_id, n.timeline_id, n.principal_id) = (p.tenant_id, p.world_id, p.timeline_id, p.principal_id)
$$;

-- A moderator reads words an undo took back where it set them aside.
CREATE OR REPLACE FUNCTION clockgrove.visitor_moderation_queue(t text,w text,after_id bigint)
RETURNS SETOF jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT jsonb_build_object(
    'id',r.review_id::text,'eventId',r.event_id,'speaker',r.speaker,'targets',r.targets,
    -- Empty once the thing it was written on is erased. Words an undo took back are set aside.
    'text',CASE WHEN e.event_type='visitor.commons' THEN coalesce((SELECT words FROM clockgrove.game_writings
      WHERE (tenant_id,event_id)=(t,r.event_id)),'') WHEN e.event_type='visitor.written' THEN coalesce((SELECT words FROM clockgrove.media_writings
      WHERE (tenant_id,world_id,writing_id)=(t,w,e.payload->>'writingId')),(SELECT held->>'words' FROM clockgrove.taken_back_rows
      WHERE (tenant_id,world_id,timeline_id,store)=(t,w,e.timeline_id,'media_writings') AND held->>'writing_id'=e.payload->>'writingId' LIMIT 1),'') ELSE e.payload->>'text' END,'flagged',r.flagged,'action',a.action,'moderator',a.moderator,
    'context',ARRAY(SELECT prior.line FROM (
      SELECT c.payload->>'text' AS line,c.partition_sequence
      FROM clockgrove.journal_events c
      WHERE c.tenant_id=t AND c.world_id=w AND c.partition_id=e.partition_id
        AND (c.timeline_id=e.timeline_id OR EXISTS (
          SELECT FROM clockgrove.public_graph_fork_cut(t,w,e.timeline_id) cut
          WHERE cut.partition_id=e.partition_id AND c.timeline_id=cut.parent_timeline_id
            AND c.partition_sequence<=cut.head_sequence))
        AND c.space_id=e.space_id AND c.payload->>'spaceId'=e.payload->>'spaceId'
        AND c.partition_sequence<e.partition_sequence
        AND c.event_type='VisitorSpeech' AND c.payload->>'kind' IN ('say','emote')
      ORDER BY c.partition_sequence DESC LIMIT 3
    ) prior ORDER BY prior.partition_sequence))
  FROM clockgrove.visitor_reviews r JOIN clockgrove.journal_events e USING (tenant_id,event_id)
  LEFT JOIN clockgrove.visitor_moderator_actions a ON
    (a.tenant_id,a.world_id,a.review_id)=(r.tenant_id,r.world_id,r.review_id)
  WHERE r.tenant_id=t AND r.world_id=w AND r.review_id>after_id
    AND clockgrove.runtime_can_access(t,'public_scene')
    AND clockgrove.runtime_can_access(t,'conversation')
    AND clockgrove.runtime_can_access(t,'operator_evidence')
    AND EXISTS (
      SELECT FROM clockgrove.world_memberships m
      WHERE m.tenant_id=t AND m.world_id=w AND m.principal_id=clockgrove.runtime_principal_id()
        AND clockgrove.membership_in_force(m) AND m.principal_id NOT LIKE 'system:%'
        AND NOT ('actor'=ANY(m.roles)) AND ('owner'=ANY(m.roles) OR 'runtime:moderation-review'=ANY(m.grants))
        AND m.privacy_ceiling->'allowedCategories' ?& ARRAY['public_scene','conversation','operator_evidence'])
  ORDER BY r.review_id LIMIT 50
$$;

-- A turn in a conversation that an undo ended no longer shares or reads a guide.
DO $do$
DECLARE body text := pg_get_functiondef('clockgrove.execute_field_guide_operation(text,text,text,text,text,text,text,jsonb,text,text,jsonb,text)'::regprocedure);
BEGIN
  EXECUTE replace(body, $old$OR NOT clockgrove.runtime_actor_memory_reader(t,w,tl,a) THEN
   RETURN jsonb_build_object('refused','conversation_not_active');$old$, $new$OR NOT clockgrove.runtime_actor_memory_reader(t,w,tl,a)
   -- An undo ended it, and holds the same locks: what a turn there still does belongs to the line left behind.
   OR clockgrove.conversation_taken_back(t,tl,s) THEN
   RETURN jsonb_build_object('refused','conversation_not_active');$new$);
END $do$;
