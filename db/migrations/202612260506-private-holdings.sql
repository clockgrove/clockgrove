-- What a visitor holds unseen is private evidence (issue 2184): no receipt lists it, recovery alone
-- replays it, and the reaction to an act that dealt or put away a hand is still dispatched.
SET check_function_bodies = false;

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
      SELECT 1 FROM clockgrove.events AS existing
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
        SELECT nextval(pg_get_serial_sequence('clockgrove.events', 'journal_position')) AS position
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
    FROM (SELECT nextval(pg_get_serial_sequence('clockgrove.events', 'journal_position')) AS position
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

CREATE OR REPLACE FUNCTION clockgrove.recovery_replay_positions(t text, w text, tl text, p text, first_sequence bigint, last_sequence bigint)
RETURNS TABLE(head text, entry jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT r.position_head, CASE WHEN e.event_id IS NULL THEN r.position_entry
    ELSE r.position_entry || jsonb_build_object('physical',jsonb_build_object(
      'commandId',e.command_id,'payload',e.payload,'payloadHash',e.payload_hash,'schemaVersion',e.schema_version,
      'eventBytes',CASE WHEN convert_from(e.event_bytes,'UTF8')::jsonb->>'privacyClass' = e.privacy_class
        THEN convert_from(e.event_bytes,'UTF8') ELSE NULL END)) END
  FROM clockgrove.perception_replay_positions(t, w, tl, p, first_sequence, last_sequence)
    WITH ORDINALITY AS r(position_head, position_entry, position_order)
  LEFT JOIN clockgrove.events e ON (e.tenant_id,e.world_id,e.timeline_id,e.partition_id)=(t,w,tl,p)
    AND e.event_id = r.position_entry->>'eventId'
    AND (e.event_type = 'visitor.holding'
      OR e.event_type = 'visitor.sense' AND e.payload->>'kind' = 'discovered')
  ORDER BY r.position_order
$$;

CREATE OR REPLACE FUNCTION clockgrove.consume_world_reaction(envelope jsonb, replayed boolean DEFAULT false) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  dispatch clockgrove.event_dispatches%ROWTYPE;
  anchor clockgrove.events%ROWTYPE;
  receipt clockgrove.command_receipts%ROWTYPE;
  batch_ids text[];
  public_count bigint;
  last_public bigint;
  first_private bigint;
  has_death boolean;
  has_hearing boolean;
  batch_valid boolean;
  principal text;
BEGIN
  SELECT * INTO dispatch FROM clockgrove.event_dispatches AS candidate
   WHERE candidate.tenant_id = clockgrove.runtime_tenant_id()
     AND candidate.tenant_id = envelope->>'tenantId'
     AND candidate.dispatch_id = envelope->>'messageId'
     AND clockgrove.runtime_can_access(candidate.tenant_id, candidate.privacy_class)
   FOR UPDATE;
  IF NOT FOUND THEN RETURN 'invalid'; END IF;
  principal := clockgrove.world_reaction_principal(dispatch.tenant_id, dispatch.dispatch_id);
  IF principal IS NULL OR principal IS DISTINCT FROM clockgrove.runtime_principal_id()
     OR envelope->'schemaVersion' IS DISTINCT FROM '2'::jsonb
     OR envelope ?| ARRAY['effectId', 'causationId', 'availableAt']
     OR envelope->>'channel' IS DISTINCT FROM 'world-reactions'
     OR envelope->>'worldId' IS DISTINCT FROM dispatch.world_id
     OR envelope->>'timelineId' IS DISTINCT FROM dispatch.timeline_id
     OR envelope->>'sourceEventId' IS DISTINCT FROM dispatch.event_id
     OR envelope->'payload' IS DISTINCT FROM dispatch.payload THEN
    RETURN 'invalid';
  END IF;
  SELECT * INTO anchor FROM clockgrove.events AS event
   WHERE event.tenant_id = dispatch.tenant_id AND event.event_id = dispatch.event_id;
  IF NOT FOUND OR envelope->>'correlationId' IS DISTINCT FROM anchor.correlation_id THEN
    RETURN 'invalid';
  END IF;
  SELECT * INTO receipt FROM clockgrove.command_receipts AS command
   WHERE command.tenant_id = dispatch.tenant_id AND command.command_id = anchor.command_id;
  IF NOT FOUND OR receipt.status <> 'committed' OR receipt.committed_at IS NULL THEN
    RETURN 'invalid';
  END IF;
  -- The definer verifies every receipt ID, but only the public prefix is dispatched.
  SELECT array_agg(event.event_id ORDER BY event.partition_sequence),
         count(*) FILTER (WHERE event.privacy_class = 'public_scene'),
         max(event.partition_sequence) FILTER (WHERE event.privacy_class = 'public_scene'),
         (array_agg(event.partition_sequence ORDER BY event.partition_sequence)
           FILTER (WHERE event.privacy_class <> 'public_scene'))[1],
         bool_or(event.event_type = 'lifecycle.died'),
         bool_and(event.world_id = dispatch.world_id AND event.timeline_id = dispatch.timeline_id
           AND event.partition_id = dispatch.partition_id AND event.space_id = dispatch.space_id
           AND event.correlation_id = anchor.correlation_id
           AND ((event.privacy_class = 'public_scene'
                 AND clockgrove.runtime_can_access(event.tenant_id, event.privacy_class))
                OR (event.privacy_class = 'operator_evidence' AND event.event_type IN ('visitor.hearing', 'visitor.holding')))),
         bool_or(event.event_type = 'visitor.hearing')
    INTO batch_ids, public_count, last_public, first_private, has_death, batch_valid, has_hearing
    FROM clockgrove.events AS event
   WHERE event.tenant_id = dispatch.tenant_id AND event.command_id = anchor.command_id;
  IF batch_valid IS DISTINCT FROM true
     OR batch_ids IS DISTINCT FROM receipt.canonical_event_ids
     OR batch_ids[1] IS DISTINCT FROM dispatch.event_id
     OR anchor.privacy_class IS DISTINCT FROM 'public_scene'
     OR (first_private IS NOT NULL AND (has_hearing AND NOT has_death OR first_private <= last_public))
     OR dispatch.dispatch_id IS DISTINCT FROM anchor.command_id || ':dispatch:world-reactions'
     OR dispatch.payload IS DISTINCT FROM jsonb_build_object(
       'eventId', dispatch.event_id, 'eventCount', public_count) THEN
    RETURN 'invalid';
  END IF;
  -- The row lock serializes concurrent duplicates. A retry after COMMIT observes this same result;
  -- no transport attempt count, event append or additional audit row participates in correctness.
  IF dispatch.consumed_at IS NOT NULL THEN RETURN 'duplicate'; END IF;
  -- Release the dispatch lock during replay. A crash leaves consumption pending.
  IF NOT replayed AND has_death THEN RETURN 'catch_up'; END IF;
  -- Session locks and consumption share the dispatch fence: neither survives alone.
  UPDATE clockgrove.conversation_sessions AS session SET state = 'locked'
   WHERE session.tenant_id = dispatch.tenant_id
     AND session.world_id = dispatch.world_id
     AND session.timeline_id = dispatch.timeline_id
     AND session.state NOT IN ('deleted', 'locked')
     AND session.actor_id IN (
       SELECT event.payload->>'lifecycleActorId' FROM clockgrove.events AS event
        WHERE event.tenant_id = dispatch.tenant_id AND event.command_id = anchor.command_id
          AND event.event_type = 'lifecycle.died');
  UPDATE clockgrove.actor_activation_policies AS policy
     SET configurations = (
       SELECT coalesce(jsonb_agg(configuration || '{"enabled":false,"nextWakeAt":null,"deathDisposition":"actor_dead"}'::jsonb ORDER BY position), '[]'::jsonb)
         FROM jsonb_array_elements(policy.configurations) WITH ORDINALITY AS entries(configuration, position))
   WHERE policy.tenant_id = dispatch.tenant_id AND policy.world_id = dispatch.world_id
     AND policy.timeline_id = dispatch.timeline_id
     AND policy.actor_id IN (SELECT event.payload->>'lifecycleActorId' FROM clockgrove.events AS event
       WHERE event.tenant_id = dispatch.tenant_id AND event.command_id = anchor.command_id
         AND event.event_type = 'lifecycle.died');
  UPDATE clockgrove.actor_activations AS activation SET status = 'completed', outcome = 'actor_dead'
   WHERE activation.tenant_id = dispatch.tenant_id AND activation.world_id = dispatch.world_id
     AND activation.timeline_id = dispatch.timeline_id AND activation.status IN ('pending','deferred')
     AND activation.actor_id IN (SELECT event.payload->>'lifecycleActorId' FROM clockgrove.events AS event
       WHERE event.tenant_id = dispatch.tenant_id AND event.command_id = anchor.command_id
         AND event.event_type = 'lifecycle.died');
  UPDATE clockgrove.consolidation_jobs AS job
     SET state='failed', reason='actor_dead', updated_at=statement_timestamp(),
         failed_step=CASE job.state WHEN 'requested' THEN 'manifest' WHEN 'manifested' THEN 'decide' ELSE 'commit' END
   WHERE job.tenant_id = dispatch.tenant_id AND job.world_id = dispatch.world_id
     AND job.timeline_id = dispatch.timeline_id AND job.state IN ('requested','manifested','decided')
     AND job.actor_id IN (SELECT event.payload->>'lifecycleActorId' FROM clockgrove.events AS event
       WHERE event.tenant_id = dispatch.tenant_id AND event.command_id = anchor.command_id
         AND event.event_type = 'lifecycle.died');
  UPDATE clockgrove.event_dispatches SET consumed_at = statement_timestamp(),
    consumed_principal_id = principal
   WHERE tenant_id = dispatch.tenant_id AND dispatch_id = dispatch.dispatch_id;
  RETURN 'consumed';
END;
$$;

CREATE OR REPLACE FUNCTION clockgrove.actor_memory_recall(row_tenant_id text, row_session_id text, requested_episode_ids text[], historical boolean DEFAULT false) RETURNS TABLE(source_id text, actor_id text, source_event_type text, perception jsonb, source jsonb, policy jsonb)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  WITH scope AS MATERIALIZED (
    SELECT * FROM clockgrove.actor_memory_scope(row_tenant_id, row_session_id, historical)
  ), world_policy AS MATERIALIZED (
    SELECT (SELECT decoded.policy
              FROM clockgrove_birth.pack_installations AS installation
              JOIN clockgrove_birth.pack_artifact_resources AS resource USING (tenant_id, pack_id, pack_version)
              CROSS JOIN LATERAL (SELECT convert_from(resource.content, 'UTF8')::jsonb AS policy) AS decoded
             WHERE installation.tenant_id = row_tenant_id AND installation.world_id = scope.world_id
               AND resource.resource_kind = 'policies'
               AND decoded.policy ->> 'type' = 'clockgrove.visitor-policy') AS policy
      FROM scope
  )
  SELECT DISTINCT ON (item.source_id)
         item.source_id, c.actor_id, c.payload ->> 'sourceEventType', p.payload,
         CASE WHEN e.event_type = 'VisitorSpeech' THEN jsonb_build_object(
           'kind', e.payload -> 'kind', 'speakerPersonaId', e.attribution ->> 'personaId',
           'speakerActorId', e.payload -> 'speakerActorId',
           'text', CASE WHEN (e.payload ->> 'kind' IN ('say', 'emote') AND e.payload -> 'witnesses' ? c.actor_id)
                          OR (e.payload ->> 'kind' = 'whisper' AND e.payload ->> 'recipientActorId' = c.actor_id
                              AND NOT e.payload ? 'recipientUnheard')
                        THEN e.payload -> 'text' END)
              WHEN e.event_type = 'visitor.commons' THEN jsonb_build_object('text', e.payload #> '{fact,says}',
                'action', e.payload #> '{fact,action}')
              -- Words a carrier was sent to say, for whom they were alone (#2196).
              WHEN e.event_type = 'order.told' THEN jsonb_build_object(
                'speakerActorId', clockgrove.order_told_field(e.payload, 'objectId'),
                'text', CASE WHEN clockgrove.order_told_field(e.payload, 'recipientId') = c.actor_id
                        THEN clockgrove.order_told_field(e.payload, 'text') END)
              WHEN e.event_type = 'visitor.sound' THEN jsonb_build_object('kind', e.payload -> 'kind')
                || CASE WHEN e.payload -> 'saw' ? c.actor_id THEN jsonb_strip_nulls(jsonb_build_object(
                  'speakerPersonaId', e.attribution ->> 'personaId', 'at', e.payload -> 'at')) ELSE '{}'::jsonb END
              WHEN e.event_type = 'visitor.examined' THEN jsonb_build_object('speakerPersonaId', e.attribution ->> 'personaId')
              WHEN e.event_id IS NOT NULL THEN jsonb_build_object(
           'kind', e.payload -> 'kind', 'objectId', e.payload -> 'objectId', 'mediaId', e.payload -> 'mediaId',
           -- A brought thing's words are in no event: its own row holds them until they are erased (#1930).
           'text', CASE WHEN e.payload ? 'mediaId' THEN to_jsonb(clockgrove.played_media_words(e.tenant_id, e.world_id, e.event_id))
                   ELSE e.payload -> 'text' END) END,
         world_policy.policy
    FROM scope
    CROSS JOIN world_policy
    JOIN clockgrove.cognitive_search AS item
      ON item.tenant_id = row_tenant_id AND item.world_id = scope.world_id
     AND item.timeline_id = scope.timeline_id AND item.actor_id = scope.actor_id
     AND item.actor_sequence <= scope.through_sequence
    JOIN clockgrove.cognitive_events AS c
      ON c.tenant_id = item.tenant_id AND c.world_id = item.world_id
     AND c.timeline_id = item.timeline_id AND c.actor_id = item.actor_id
     AND c.event_id = item.event_id AND c.event_type = 'EpisodeRecorded'
    LEFT JOIN clockgrove.cognitive_events AS p
      ON p.tenant_id = c.tenant_id AND p.world_id = c.world_id
     AND p.timeline_id = c.timeline_id AND p.actor_id = c.actor_id AND p.event_type = 'PerceptionRecorded'
     AND p.event_id = c.payload -> 'perceptionIds' ->> 0
     AND p.payload ->> 'sourceEventId' = c.payload ->> 'sourceEventId'
    LEFT JOIN clockgrove.events AS e
      ON e.tenant_id = c.tenant_id AND e.world_id = c.world_id AND e.timeline_id = c.timeline_id
     AND e.event_id = c.payload ->> 'sourceEventId' AND e.event_type = c.payload ->> 'sourceEventType'
     AND e.privacy_class = 'public_scene' AND e.event_type IN (
       SELECT u.event_type FROM clockgrove.event_type_uses AS u WHERE u.use = 'recalled')
   WHERE item.source_kind = 'episode' AND item.source_id = ANY(requested_episode_ids)
     AND (historical OR NOT EXISTS (
       SELECT 1 FROM clockgrove.cognitive_events AS accessibility
        WHERE accessibility.tenant_id = row_tenant_id AND accessibility.world_id = scope.world_id
          AND accessibility.timeline_id = scope.timeline_id AND accessibility.actor_id = scope.actor_id
          AND accessibility.actor_sequence <= scope.through_sequence
          AND accessibility.event_type = 'EpisodeAccessibilityChanged'
          AND accessibility.payload ->> 'episodeId' = item.source_id
          AND accessibility.payload ->> 'accessibility' = 'inaccessible'))
     AND (NOT historical OR clockgrove.runtime_can_access(row_tenant_id, 'private_cognition')
       OR NOT EXISTS (SELECT 1 FROM clockgrove.conversation_sessions AS session
         WHERE session.tenant_id = row_tenant_id AND session.session_id = row_session_id
           AND clockgrove.actor_is_dead(session.tenant_id, session.world_id, session.timeline_id, session.actor_id))
       OR clockgrove.runtime_can_access(row_tenant_id, 'operator_evidence') AND EXISTS (
         SELECT 1 FROM clockgrove.context_manifests AS m
          CROSS JOIN LATERAL clockgrove.actor_memory_scope(m.tenant_id, m.session_id, true) AS cited
          WHERE (m.tenant_id, m.world_id, m.actor_id) = (item.tenant_id, item.world_id, item.actor_id)
            AND (cited.world_id, cited.timeline_id, cited.actor_id) = (m.world_id, item.timeline_id, m.actor_id)
            AND item.actor_sequence <= cited.through_sequence
            AND m.entries @> jsonb_build_array(jsonb_build_object('decision', 'included',
              'source', item.source_kind, 'sourceId', item.source_id,
              'version', item.revision, 'sourceHash', item.source_hash))
            AND clockgrove.runtime_conversation_participant(m.tenant_id, m.session_id)
            AND NOT jsonb_path_exists(m.entries, '$[*].rank.relationship ? (@ > 0)')
            AND clockgrove.manifest_sources_readable(m.tenant_id, m.world_id, m.timeline_id, m.space_id, m.entries)))
   ORDER BY item.source_id, item.revision DESC
$$;
