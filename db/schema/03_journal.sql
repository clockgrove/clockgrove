-- The command journal: streams, receipts, events, dispatches and timeline forks.
-- An earlier area's constraint, trigger or policy that needs an object of this area follows it here.

SET check_function_bodies = false;
SELECT pg_catalog.set_config('search_path', '', false);

CREATE FUNCTION clockgrove.append_command(p_request jsonb, p_failure_stage text DEFAULT NULL::text) RETURNS jsonb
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

-- A standalone refusal installs its caller. A chosen act already has its own caller installed.
CREATE FUNCTION clockgrove.save_ask(p_ask jsonb, p_act jsonb DEFAULT NULL) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE
  req jsonb := (p_ask->>'request')::jsonb;
  caller jsonb := p_ask->'caller';
BEGIN
  IF p_act IS NULL THEN
    PERFORM set_config('app.tenant_id', caller->>'tenantId', true);
    PERFORM clockgrove.install_place_caller(caller);
  ELSIF req#>>'{target,worldId}' IS DISTINCT FROM p_act#>>'{target,worldId}'
     OR req#>>'{target,timelineId}' IS DISTINCT FROM p_act#>>'{target,timelineId}' THEN
    RAISE EXCEPTION 'ask outside the act world' USING ERRCODE = '42501';
  END IF;
  IF req->'askResult' IS NULL OR req ? 'ask'
     OR caller->>'tenantId' IS DISTINCT FROM clockgrove.runtime_tenant_id()
     OR caller->>'principalId' IS DISTINCT FROM clockgrove.runtime_principal_id() THEN
    RAISE EXCEPTION 'ask caller mismatch' USING ERRCODE = '42501';
  END IF;
  PERFORM clockgrove.begin_command(decode(p_ask->>'commandHex', 'hex'), req);
  IF p_act IS NULL AND req#>>'{askResult,stableResult,refusal,code}' = 'no-effect' THEN
    INSERT INTO clockgrove.player_history
      (tenant_id,world_id,timeline_id,principal_id,act_id,partition_id,through_sequence,summary)
    SELECT caller->>'tenantId',req#>>'{target,worldId}',req#>>'{target,timelineId}',
      caller->>'principalId',req->>'commandId',req#>>'{route,partitionId}',
      coalesce((SELECT guest_partition_sequence FROM clockgrove.member_feed_cursors
        WHERE tenant_id=caller->>'tenantId' AND world_id=req#>>'{target,worldId}'
        AND timeline_id=req#>>'{target,timelineId}' AND principal_id=caller->>'principalId'
        AND guest_partition_id=req#>>'{route,partitionId}'),0),
      jsonb_build_object('kind','attempt','outcome',jsonb_build_object(
        'status','refused','code','no-effect','refusalId',req->>'commandId',
        'reason',req#>>'{askResult,stableResult,refusal,reason}'))
    ON CONFLICT DO NOTHING;
  END IF;
END;
$$;

CREATE FUNCTION clockgrove.begin_command(p_command_bytes bytea, p_request jsonb, p_failure_stage text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_tenant text := clockgrove.runtime_tenant_id();
  v_command_id text := p_request->>'commandId';
  v_receipt_bytes bytea := p_command_bytes;
  v_sealed boolean := false;
  v_words text;
  v_fields jsonb;
  v_recipient text;
  v_undo text;
  v_existing boolean;
  v_request_hash text := 'sha256:' || encode(sha256(p_command_bytes), 'hex');
  v_timeline text := p_request#>>'{target,timelineId}';
  v_world text := p_request#>>'{target,worldId}';
  v_primary_partition text := p_request#>>'{route,partitionId}';
  v_primary_space text := p_request#>>'{route,spaceId}';
  v_primary_stream text := p_request#>>'{route,streamId}';
  v_attribution jsonb := p_request->'attribution';
  v_decision jsonb := p_request->'authorityDecision';
  v_decision_id text := p_request#>>'{authorityDecision,authorityDecisionId}';
  v_outcome text := p_request#>>'{authorityDecision,outcome}';
  v_aggregate boolean := coalesce((p_request->>'aggregate')::boolean, false);
  v_line bigint;
  v_ask jsonb := p_request->'askResult';
  v_visitor boolean := v_aggregate AND p_request @> '{"visitor": true}'::jsonb;
  v_timeline_kind text;
  v_timeline_world text;
  v_branch_state text;
  v_branch_events integer;
  v_partitions jsonb;
  v_streams jsonb;
  stored_receipt clockgrove.command_receipts%ROWTYPE;
  stored_state clockgrove.partition_states%ROWTYPE;
  actual_stream bigint;
  actual_partition bigint;
  actual_epoch integer;
  actual_revision bigint;
  content_hash text;
  aggregate jsonb := NULL;
  rejected_result jsonb;
BEGIN
  IF v_tenant IS NULL OR v_command_id IS NULL OR p_command_bytes IS NULL
     OR v_timeline IS NULL OR v_world IS NULL
     OR p_request#>>'{target,tenantId}' IS DISTINCT FROM v_tenant
     OR jsonb_typeof(p_request->'events') IS DISTINCT FROM 'array'
     OR jsonb_typeof(p_request->'dispatches') IS DISTINCT FROM 'array'
     OR NOT p_request ? 'stableResult' OR NOT p_request ? 'projectionDelta'
     OR jsonb_typeof(v_attribution) IS DISTINCT FROM 'object'
     OR v_attribution->>'causalRootActionId' IS NULL
     OR p_request->>'correlationId' IS NULL
     OR jsonb_typeof(p_request->'expected') IS DISTINCT FROM 'object'
     OR (p_request ? 'aggregate' AND jsonb_typeof(p_request->'aggregate') IS DISTINCT FROM 'boolean') THEN
    RAISE EXCEPTION 'malformed journal request' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(v_decision) IS DISTINCT FROM 'object'
     OR v_decision->'version' IS DISTINCT FROM '1'::jsonb
     OR v_decision_id IS NULL
     OR v_outcome IS NULL OR v_outcome NOT IN ('allow', 'deny')
     OR v_decision->>'tenantId' IS DISTINCT FROM v_tenant
     OR v_decision->>'worldId' IS DISTINCT FROM v_world
     OR v_decision->>'timelineId' IS DISTINCT FROM v_timeline
     OR v_decision->>'commandId' IS DISTINCT FROM v_command_id
     OR v_decision->'attribution' IS DISTINCT FROM v_attribution
     OR v_decision->>'actionId' IS DISTINCT FROM v_attribution->>'causalRootActionId'
     OR jsonb_typeof(v_decision->'inputs') IS DISTINCT FROM 'object'
     OR (v_outcome = 'deny') <> (jsonb_typeof(v_decision->'reasonCode') = 'string') THEN
    RAISE EXCEPTION 'malformed authority decision' USING ERRCODE = '22023';
  END IF;
  IF v_outcome = 'allow' AND (
       v_primary_partition IS NULL OR v_primary_space IS NULL OR v_primary_stream IS NULL
     ) OR v_outcome = 'deny' AND (
       jsonb_array_length(p_request->'events') <> 0
       OR jsonb_array_length(p_request->'dispatches') <> 0
     ) THEN
    RAISE EXCEPTION 'malformed journal request' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_request->'events') AS proposed(event)
     WHERE proposed.event#>>'{attribution,authorityDecisionId}' IS DISTINCT FROM v_decision_id
  ) THEN
    RAISE EXCEPTION 'event draft seals another authority decision' USING ERRCODE = 'CG007';
  END IF;
  IF p_failure_stage IS NOT NULL AND p_failure_stage NOT IN (
    'after-receipt', 'after-head-locks', 'after-events', 'after-dispatches', 'after-state',
    'before-commit'
  ) THEN
    RAISE EXCEPTION 'unknown journal failure stage' USING ERRCODE = '22023';
  END IF;
  IF nullif(current_setting('app.journal_command', true), '') IS NOT NULL THEN
    RAISE EXCEPTION 'a journal command is already open in this transaction' USING ERRCODE = '22023';
  END IF;
  IF p_request ? 'ask' THEN
    PERFORM clockgrove.save_ask(p_request->'ask', p_request);
  END IF;
  IF v_ask IS NOT NULL AND (
       NOT v_visitor OR v_outcome <> 'allow'
       OR v_attribution->>'principalId' IS DISTINCT FROM clockgrove.runtime_principal_id()
       OR v_ask->'events' IS DISTINCT FROM '[]'::jsonb
       OR v_ask->'dispatches' IS DISTINCT FROM '[]'::jsonb
       OR v_ask ?| ARRAY['state', 'schedules']
  ) THEN
    RAISE EXCEPTION 'malformed ask receipt' USING ERRCODE = '22023';
  END IF;
  -- The target world and timeline must belong to the authorized tenant. Row-level security hides
  -- every other tenant's timelines, so a foreign or unknown scope writes nothing.
  SELECT timeline.kind, timeline.world_id, timeline.state, timeline.own_event_count
    INTO v_timeline_kind, v_timeline_world, v_branch_state, v_branch_events
    FROM clockgrove.timelines AS timeline
   WHERE timeline.tenant_id = v_tenant AND timeline.timeline_id = v_timeline AND timeline.retired_at IS NULL;
  IF v_timeline_kind = 'branch' AND v_timeline_world <> v_world THEN
    RAISE EXCEPTION 'timeline_other_world' USING ERRCODE = 'CG033';
  END IF;
  IF NOT FOUND OR v_timeline_world <> v_world THEN
    RAISE EXCEPTION 'journal route not found' USING ERRCODE = 'CG005';
  END IF;

  IF v_outcome = 'deny' THEN
    rejected_result := jsonb_build_object(
      'receiptVersion', 2, 'value', p_request->'stableResult', 'events', '[]'::jsonb,
      'projectionDelta', p_request->'projectionDelta', 'outcome', 'rejected'
    );
  END IF;

  -- Only the canonical bytes determine the digest and the undo lock. A writer that
  -- does not know how to seal visitor commands must fail before creating a receipt.
  IF v_visitor THEN
    SELECT encrypted_player_journal INTO STRICT v_sealed FROM clockgrove.worlds
      WHERE tenant_id = v_tenant AND world_id = v_world;
  END IF;
  IF v_sealed AND v_outcome='deny' AND NOT clockgrove.owns_player_journal_key(
      v_tenant, v_world, clockgrove.runtime_principal_id()) THEN
    -- No authority to hold content. Keep only the canonical digest. An
    -- empty envelope cannot be opened, even if the caller later joins.
    v_receipt_bytes := ''::bytea;
  ELSIF v_sealed THEN
    v_receipt_bytes := decode(p_request->>'sealedCommand', 'hex');
    -- Artifact v1 carries a format byte, 12-byte nonce and 16-byte tag.
    IF v_receipt_bytes IS NULL OR octet_length(v_receipt_bytes) <> octet_length(p_command_bytes) + 29
       OR NOT starts_with(p_request->>'sealedCommand', '01')
       OR NOT EXISTS (SELECT FROM clockgrove.player_journal_keys k
           WHERE k.tenant_id=v_tenant AND k.world_id=v_world
             AND k.principal_id=clockgrove.runtime_principal_id()) THEN
      RAISE EXCEPTION 'Sealed player command required' USING ERRCODE='42501';
    END IF;
    -- Only the undo category survives the envelope. Bind Talk to this command
    -- and resident without storing the addressed identifier or any speech.
    IF v_outcome = 'allow' THEN
      v_words := convert_from(p_command_bytes, 'UTF8');
      SELECT jsonb_object_agg(field->>0,field->1) INTO v_fields
        FROM jsonb_array_elements(v_words::jsonb #> '{1,1}') root
        CROSS JOIN LATERAL jsonb_array_elements(root #> '{1,1}') field
        WHERE root->>0 = 'command' AND root #>> '{1,0}' = 'record';
      v_undo := CASE
        WHEN strpos(v_words, '["action",["record",[["kind",["string","undo') > 0 THEN 'skip'
        WHEN v_fields #>> '{type,1}' IN ('visitor.join','visitor.leave') THEN 'entry'
        WHEN v_words ~ '\["kind",\["string","game-(orders|choose|withdraw)"\]\]' THEN 'secret'
        WHEN v_fields #>> '{type,1}' = 'visitor.answer' THEN 'answer'
        ELSE 'act' END;
      -- Speech addresses a resident directly. A sound targets action.at.
      IF v_fields #>> '{type,1}' = 'visitor.say' THEN
        SELECT (field #> '{1,1}')::text INTO v_recipient
          FROM jsonb_array_elements(CASE WHEN v_fields #>> '{payload,0}' = 'record' THEN v_fields #> '{payload,1}' END) field
          WHERE field->>0 = 'actorId' AND field #>> '{1,0}' = 'string';
      ELSIF v_fields #>> '{type,1}' = 'visitor.sound' THEN
        SELECT (aim #> '{1,1}')::text INTO v_recipient
          FROM jsonb_array_elements(CASE WHEN v_fields #>> '{payload,0}' = 'record' THEN v_fields #> '{payload,1}' END) field
          CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN field->>0 = 'action' AND field #>> '{1,0}' = 'record' THEN field #> '{1,1}' END) action_field
          CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN action_field->>0 = 'at' AND action_field #>> '{1,0}' = 'record' THEN action_field #> '{1,1}' END) aim
          WHERE aim->>0 = 'characterId' AND aim #>> '{1,0}' = 'string';
      END IF;
      IF v_recipient IS NOT NULL AND v_undo = 'act' THEN
        v_undo := 'talk:' || encode(sha256(convert_to(v_command_id || v_recipient, 'UTF8')), 'hex');
      END IF;
    END IF;
  ELSIF p_request ? 'sealedCommand' THEN
    RAISE EXCEPTION 'Unexpected sealed command' USING ERRCODE='22023';
  END IF;

  -- The world's lock comes before every other, so that an undo and its writers never wait in a circle.
  -- What answers another place's event holds only on the line it was read on.
  v_line := clockgrove.lock_undo_line(v_tenant, v_timeline, p_command_bytes);
  IF p_request ? 'undoLine' AND (p_request->>'undoLine')::bigint IS DISTINCT FROM v_line THEN
    RAISE EXCEPTION 'the world was taken back since' USING ERRCODE = 'CG009',
      DETAIL = format('%s:%s', p_request->>'undoLine', v_line);
  END IF;
  -- Create/wait for and lock the receipt; compare exact bytes. A decided command returns its stored
  -- outcome without recording another decision.
  INSERT INTO clockgrove.command_receipts (
    tenant_id, command_id, request_hash, command_bytes, command_sealed, sealed_undo, target_address, status, provenance,
    attribution, action_id, correlation_id, causation_id, expected, routed_space_id
  ) VALUES (
    v_tenant, v_command_id, v_request_hash, v_receipt_bytes, v_sealed, v_undo, p_request->'target', 'pending',
    'attributed', v_attribution, v_attribution->>'causalRootActionId',
    p_request->>'correlationId', p_request->>'causationId', p_request->'expected', v_primary_space
  ) ON CONFLICT ON CONSTRAINT command_receipts_pkey DO NOTHING;
  v_existing := NOT FOUND;
  SELECT * INTO STRICT stored_receipt
    FROM clockgrove.command_receipts AS receipt
   WHERE receipt.tenant_id = v_tenant AND receipt.command_id = v_command_id
   FOR UPDATE;
  IF v_sealed AND v_outcome='deny' AND v_receipt_bytes=''::bytea
     AND stored_receipt.command_sealed AND stored_receipt.request_hash=v_request_hash
     AND stored_receipt.target_address=p_request->'target' AND v_existing THEN
    -- A denied retry can never recover an earlier answer.
    RETURN jsonb_build_object('status','decided','result',rejected_result);
  END IF;
  IF stored_receipt.command_sealed IS DISTINCT FROM v_sealed
     OR stored_receipt.command_bytes IS DISTINCT FROM v_receipt_bytes
     OR (v_sealed AND stored_receipt.target_address IS DISTINCT FROM p_request->'target')
     OR stored_receipt.request_hash IS DISTINCT FROM v_request_hash THEN
    RAISE EXCEPTION 'command ID reused with different bytes' USING ERRCODE = 'CG001';
  END IF;
  IF stored_receipt.status IN ('committed', 'rejected') THEN
    IF v_ask IS NOT NULL AND (
      stored_receipt.attribution IS DISTINCT FROM v_attribution
      OR stored_receipt.target_address IS DISTINCT FROM p_request->'target'
      OR stored_receipt.status IS DISTINCT FROM v_ask->>'outcome'
      OR stored_receipt.result->'value' IS DISTINCT FROM v_ask->'stableResult'
    ) THEN
      RAISE EXCEPTION 'ask already decided differently' USING ERRCODE = 'CG001';
    END IF;
    -- Another request can commit after the worker's preparation read.
    IF v_aggregate AND (stored_receipt.result->'value') ?| ARRAY['found','soundChanges'] AND (
      v_outcome <> 'allow' OR v_attribution->>'personaId' IS NULL
      OR v_attribution->>'worldMembershipId' IS NULL
      OR stored_receipt.attribution->>'principalId' IS DISTINCT FROM v_attribution->>'principalId'
      OR stored_receipt.attribution->>'worldMembershipId' IS DISTINCT FROM v_attribution->>'worldMembershipId'
      OR stored_receipt.attribution->>'personaId' IS DISTINCT FROM v_attribution->>'personaId'
    ) THEN
      RAISE EXCEPTION 'command ID reused by another visitor' USING ERRCODE = 'CG001';
    END IF;
    RETURN jsonb_build_object('status', 'decided', 'result', stored_receipt.result);
  END IF;
  IF stored_receipt.utility_dispatch IS NOT NULL THEN
    IF NOT v_aggregate OR v_visitor OR v_outcome <> 'allow'
       OR stored_receipt.attribution IS DISTINCT FROM v_attribution
       OR stored_receipt.utility_dispatch->'route' IS DISTINCT FROM p_request->'route'
       OR stored_receipt.utility_dispatch->>'authorityDecisionId' IS DISTINCT FROM v_decision_id
       OR stored_receipt.utility_dispatch->>'principalId' IS DISTINCT FROM clockgrove.runtime_principal_id() THEN
      RAISE EXCEPTION 'utility dispatch scope mismatch' USING ERRCODE = '42501';
    END IF;
    -- A claim whose answers were held before the step spends nothing, so a later try takes it over.
    IF stored_receipt.utility_answer IS NULL
       AND stored_receipt.utility_dispatch->'held' IS DISTINCT FROM 'true'::jsonb THEN
      RAISE EXCEPTION 'utility dispatch pending' USING ERRCODE = '55P03';
    END IF;
  END IF;
  IF stored_receipt.referee_dispatch IS NOT NULL THEN
    IF NOT v_visitor OR v_outcome <> 'allow'
       OR stored_receipt.attribution IS DISTINCT FROM v_attribution
       OR stored_receipt.referee_dispatch->'route' IS DISTINCT FROM p_request->'route'
       OR stored_receipt.referee_dispatch->>'principalId' IS DISTINCT FROM clockgrove.runtime_principal_id() THEN
      RAISE EXCEPTION 'referee dispatch scope mismatch' USING ERRCODE = '42501';
    END IF;
    IF v_ask IS NOT NULL AND stored_receipt.referee_dispatch->>'authorityDecisionId' IS DISTINCT FROM v_decision_id THEN
      RAISE EXCEPTION 'referee decision mismatch' USING ERRCODE = '42501';
    END IF;
    IF stored_receipt.referee_answer IS NULL AND v_ask->>'outcome' = 'rejected'
       AND p_request#>'{answer,ok}' = 'false'::jsonb THEN
      -- A refused reservation or hook has no model settlement to store the answer.
      UPDATE clockgrove.command_receipts SET referee_answer = p_request->'answer'
       WHERE tenant_id = v_tenant AND command_id = v_command_id;
    ELSIF stored_receipt.referee_answer IS NULL THEN
      RAISE EXCEPTION 'referee dispatch pending' USING ERRCODE = '55P03';
    END IF;
  END IF;
  IF stored_receipt.character_dispatch IS NOT NULL THEN
    IF NOT v_aggregate OR v_outcome <> 'allow'
       OR (NOT v_visitor AND (v_command_id NOT LIKE 'trusted:game:%'
           OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || v_world))
       OR stored_receipt.attribution IS DISTINCT FROM v_attribution
       OR stored_receipt.character_dispatch->'route' IS DISTINCT FROM p_request->'route'
       OR stored_receipt.character_dispatch->>'authorityDecisionId' IS DISTINCT FROM v_decision_id
       OR stored_receipt.character_dispatch->>'principalId' IS DISTINCT FROM clockgrove.runtime_principal_id() THEN
      RAISE EXCEPTION 'character dispatch scope mismatch' USING ERRCODE = '42501';
    END IF;
    IF stored_receipt.character_answer IS NULL THEN
      IF v_visitor THEN
        RAISE EXCEPTION 'character dispatch pending' USING ERRCODE = '55P03';
      END IF;
      -- The clock retries the same deadline ID after a lost answer. Under the receipt lock,
      -- settle with the seats' fallbacks instead of spending another model call.
      UPDATE clockgrove.command_receipts AS receipt
         SET character_answer = jsonb_build_object(
           'revision', p_request#>>'{expected,partitionRevision}', 'gameCharacters', '[]'::jsonb)
       WHERE receipt.tenant_id = v_tenant AND receipt.command_id = v_command_id
       RETURNING receipt.* INTO STRICT stored_receipt;
    END IF;
  END IF;
  IF stored_receipt.status = 'failed' THEN
    RAISE EXCEPTION 'command receipt failed' USING ERRCODE = 'CG008';
  END IF;
  IF v_timeline_kind = 'branch' THEN
    IF v_branch_state <> 'active' THEN
      RAISE EXCEPTION 'branch_archived' USING ERRCODE = 'CG032';
    END IF;
    IF NOT clockgrove.admit_preview_activity(v_tenant,v_world,v_timeline) THEN
      RAISE EXCEPTION 'branch_stopped' USING ERRCODE='CG035';
    END IF;
    IF v_branch_events >= clockgrove.branch_event_limit() THEN
      RAISE EXCEPTION 'branch_event_limit' USING ERRCODE = 'CG031';
    END IF;
  END IF;
  IF p_failure_stage = 'after-receipt' THEN
    RAISE EXCEPTION 'injected failure after receipt';
  END IF;

  -- The ask itself changes no head or state. Only its chosen act needs the aggregate.
  IF v_ask IS NOT NULL THEN
    IF stored_receipt.utility_dispatch IS NOT NULL OR stored_receipt.character_dispatch IS NOT NULL
       OR stored_receipt.attribution IS DISTINCT FROM v_attribution
       OR stored_receipt.target_address IS DISTINCT FROM p_request->'target'
       OR clockgrove.visitor_authorized(v_tenant, v_world, v_timeline, v_primary_partition,
         v_primary_space, v_attribution->>'worldMembershipId', v_attribution->>'personaId') IS NOT TRUE THEN
      RAISE EXCEPTION 'ask scope mismatch' USING ERRCODE = '42501';
    END IF;
    PERFORM set_config('app.journal_command', jsonb_build_object(
      'tenantId', v_tenant, 'commandId', v_command_id, 'worldId', v_world,
      'timelineId', v_timeline, 'authorityDecisionId', v_decision_id,
      'visitorDecision', v_decision, 'route', p_request->'route'
    )::text, true);
    RETURN jsonb_build_object('status', 'decided', 'result', clockgrove.append_command(v_ask));
  END IF;

  -- The destination policy depends on the visitor anchor read under the partition lock.
  -- A utility or deadline character claim committed the original authority decision before inference.
  IF stored_receipt.utility_dispatch IS NULL AND stored_receipt.character_dispatch IS NULL AND (NOT v_visitor OR v_outcome = 'deny') THEN
    INSERT INTO clockgrove.authority_decisions (
      tenant_id, authority_decision_id, command_id, outcome, world_id, timeline_id, action_id,
      attribution, inputs, reason_code
    ) VALUES (
      v_tenant, v_decision_id, v_command_id, v_outcome, v_world, v_timeline,
      v_attribution->>'causalRootActionId', v_attribution, v_decision->'inputs',
      v_decision->>'reasonCode'
    );
  END IF;

  IF v_outcome = 'deny' THEN
    -- A denial appends no events or dispatches and changes no heads or state.
    UPDATE clockgrove.command_receipts AS receipt
       SET status = 'rejected', result = rejected_result,
           authority_decision_id = v_decision_id, committed_at = statement_timestamp()
     WHERE receipt.tenant_id = v_tenant AND receipt.command_id = v_command_id;
    IF p_failure_stage = 'before-commit' THEN
      RAISE EXCEPTION 'injected failure before commit';
    END IF;
    RETURN jsonb_build_object('status', 'decided', 'result', rejected_result);
  END IF;

  -- The lock set: the primary route plus every draft known now. Partition heads, then stream heads,
  -- each in stable lexical order. `append_command` writes only inside this set.
  SELECT coalesce(jsonb_agg(key ORDER BY key), '[]'::jsonb) INTO v_partitions FROM (
    SELECT v_primary_partition AS key UNION
    SELECT event->>'partitionId' FROM jsonb_array_elements(p_request->'events') AS event
  ) AS keys;
  SELECT coalesce(jsonb_agg(key ORDER BY key), '[]'::jsonb) INTO v_streams FROM (
    SELECT v_primary_stream AS key UNION
    SELECT event->>'streamId' FROM jsonb_array_elements(p_request->'events') AS event
  ) AS keys;
  PERFORM 1 FROM clockgrove.timeline_partitions AS head
   WHERE head.tenant_id = v_tenant AND head.timeline_id = v_timeline
     AND head.partition_id IN (SELECT jsonb_array_elements_text(v_partitions))
   ORDER BY head.tenant_id, head.timeline_id, head.partition_id FOR UPDATE;
  PERFORM 1 FROM clockgrove.streams AS head
   WHERE head.tenant_id = v_tenant AND head.timeline_id = v_timeline
     AND head.stream_id IN (SELECT jsonb_array_elements_text(v_streams))
   ORDER BY head.tenant_id, head.timeline_id, head.stream_id FOR UPDATE;
  SELECT stream_head.current_sequence, partition_head.head_sequence, partition_head.routing_epoch
    INTO actual_stream, actual_partition, actual_epoch
    FROM clockgrove.streams AS stream_head
    JOIN clockgrove.timeline_partitions AS partition_head
      ON partition_head.tenant_id = stream_head.tenant_id
     AND partition_head.timeline_id = stream_head.timeline_id
     AND partition_head.partition_id = stream_head.partition_id
     AND partition_head.space_id = stream_head.space_id
   WHERE stream_head.tenant_id = v_tenant AND stream_head.world_id = v_world
     AND stream_head.timeline_id = v_timeline AND stream_head.partition_id = v_primary_partition
     AND stream_head.space_id = v_primary_space AND stream_head.stream_id = v_primary_stream;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'journal route not found' USING ERRCODE = 'CG005';
  END IF;

  -- A world command also locks its partition's state; that row exists only once the world is live.
  actual_revision := actual_partition;
  IF v_aggregate THEN
    SELECT * INTO stored_state
      FROM clockgrove.partition_states AS state
     WHERE state.tenant_id = v_tenant AND state.world_id = v_world
       AND state.timeline_id = v_timeline AND state.partition_id = v_primary_partition
       AND state.space_id = v_primary_space
     FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'partition state not found' USING ERRCODE = 'CG005';
    END IF;
    actual_revision := stored_state.revision;
    SELECT installation.content_hash INTO content_hash
      FROM clockgrove_birth.pack_installations AS installation
     WHERE installation.tenant_id = v_tenant AND installation.world_id = v_world;
    aggregate := jsonb_build_object(
      'revision', stored_state.revision::text,
      'coveredHeadSequence', stored_state.covered_head_sequence::text,
      'simulationTime', stored_state.simulation_time::text,
      'documentVersion', stored_state.document_version,
      'document', stored_state.document,
      'rows', clockgrove.read_partition_rows(v_tenant, v_timeline, v_primary_partition),
      'documentHash', stored_state.document_hash,
      'stateHash', stored_state.state_hash,
      'packContentHash', content_hash
    );
  END IF;
  IF p_failure_stage = 'after-head-locks' THEN
    RAISE EXCEPTION 'injected failure after head locks';
  END IF;

  IF v_timeline_kind = 'branch' THEN
    -- Like the world adapter, acquire world then timeline after the partition locks. Branches
    -- take the stronger timeline lock here so competing partitions queue before their kernel step.
    SELECT timeline.state, timeline.own_event_count INTO STRICT v_branch_state, v_branch_events
      FROM clockgrove.worlds AS world
      JOIN clockgrove.timelines AS timeline USING (tenant_id, world_id)
     WHERE world.tenant_id = v_tenant AND world.world_id = v_world AND timeline.timeline_id = v_timeline
     FOR SHARE OF world FOR NO KEY UPDATE OF timeline;
    IF v_branch_state <> 'active' THEN
      RAISE EXCEPTION 'branch_archived' USING ERRCODE = 'CG032';
    END IF;
    IF v_branch_events >= clockgrove.branch_event_limit() THEN
      RAISE EXCEPTION 'branch_event_limit' USING ERRCODE = 'CG031';
    END IF;
  END IF;

  -- Expected values apply to the command's primary route. The partition revision a client sees is
  -- the kernel revision for a world command and the journal head otherwise.
  IF p_request#>'{expected,streamSequence}' IS NOT NULL
     AND (p_request#>>'{expected,streamSequence}')::bigint IS DISTINCT FROM actual_stream THEN
    RAISE EXCEPTION 'stream revision conflict' USING ERRCODE = 'CG002',
      DETAIL = (p_request#>>'{expected,streamSequence}') || ':' || actual_stream;
  END IF;
  -- A paid answer must settle even on a changed scene. The kernel then records a no-op.
  IF stored_receipt.referee_dispatch IS NULL AND (NOT v_visitor OR stored_receipt.character_dispatch IS NULL)
     AND p_request#>'{expected,partitionRevision}' IS NOT NULL
     AND (p_request#>>'{expected,partitionRevision}')::bigint IS DISTINCT FROM actual_revision THEN
    RAISE EXCEPTION 'partition revision conflict' USING ERRCODE = 'CG003',
      DETAIL = (p_request#>>'{expected,partitionRevision}') || ':' || actual_revision;
  END IF;
  IF p_request#>'{expected,routingEpoch}' IS NOT NULL
     AND (p_request#>>'{expected,routingEpoch}')::integer IS DISTINCT FROM actual_epoch THEN
    RAISE EXCEPTION 'routing epoch conflict' USING ERRCODE = 'CG004',
      DETAIL = (p_request#>>'{expected,routingEpoch}') || ':' || actual_epoch;
  END IF;

  PERFORM set_config('app.journal_command', jsonb_build_object(
    'tenantId', v_tenant, 'commandId', v_command_id, 'worldId', v_world,
    'timelineId', v_timeline, 'authorityDecisionId', v_decision_id,
    'visitorDecision', CASE WHEN v_visitor THEN v_decision END,
    'route', p_request->'route', 'partitions', v_partitions, 'streams', v_streams,
    'basisRevision', CASE WHEN v_aggregate THEN to_jsonb(stored_state.revision::text) ELSE NULL END
  )::text, true);
  RETURN jsonb_build_object('status', 'begun', 'aggregate', aggregate,
    'utilityAnswer', stored_receipt.utility_answer,
    'characterAnswer', stored_receipt.character_answer,
    'referee', CASE WHEN stored_receipt.referee_dispatch IS NOT NULL THEN
      jsonb_build_object('prepared', stored_receipt.referee_dispatch->'prepared', 'answer', stored_receipt.referee_answer)
    END);
END;
$$;

-- The refusals a visitor act's receipt may record.
CREATE FUNCTION clockgrove.visitor_denial_known(p_denial text) RETURNS boolean
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
  SELECT p_denial = ANY (ARRAY['entry-denied','not-joined','policy-denied','not-yours','unavailable',
    'referee-off','referee-budget','referee-paused','referee-unavailable','anchored','space-only',
    'invalid-input','invalid-crossing','wrong-placement','not-held','inaccessible','full','gift-refused','absent','group','unknown-target',
    'unknown-use','same-object','tool-unreachable','target-unreachable','tool-unsupported','target-unsupported',
    'missing-physics','unusable','already-opened','too-dark','not-light','state-condition',
    'not-media','unplayable','no-player',
    'too-much','does-not-fit','too-laden','too-wide','no-footing','too-heavy-for-way','out-of-reach','unsteady',
    'know-how','tired','not-known','already-known','nothing-to-learn','same-person','not-present','not-asked',
    'already-asked','enough-asked','one-is-enough','already-lifting','not-ready','not-together'])
$$;

-- Installs one act's caller for the statements after it, as `installAuthorization` does for a lone
-- command's transaction.
CREATE FUNCTION clockgrove.install_place_caller(p_caller jsonb) RETURNS void
    LANGUAGE plpgsql
    AS $$
BEGIN
  PERFORM set_config('app.principal_id', p_caller->>'principalId', true),
          set_config('app.privacy_ceiling', p_caller->>'privacyCeiling', true),
          set_config('app.world_step', '', true), set_config('app.world_step_timeline', '', true),
          set_config('app.caller_kind', coalesce(p_caller->>'callerKind', ''), true),
          set_config('app.authentication_method', coalesce(p_caller->>'authenticationMethod', ''), true);
END;
$$;

-- One batch of a place owner's acts (issue 1968): one call, sent alone, so its own transaction. It
-- installs the place's tenant and lock bound, as a lone command's transaction does. The owner names
-- its generation and the head it stepped from; any other head refuses the whole batch (CG040), and an
-- act that already has a receipt refuses it too (CG041). It writes the rows `begin_command` and
-- `append_command` write for each act alone, as sets: every act's receipt, decision, events, evidence
-- and outbox, each once and finished, and the place's state, world rows, schedules and heads once, as
-- the last act left them. `p_acts` holds what is each act's own; `p_writes` holds the callers, named by
-- index, and what the batch writes together. What an act read that can change without the place is
-- checked again here: a visitor's right to act and whom it reached, a policy proposal's evidence, a
-- brought media item (or that an item or a Lead's perception is still not there), and the version of
-- the learned cognition the batch's decisions read.
CREATE FUNCTION clockgrove.commit_place_batch(p_place jsonb, p_acts jsonb, p_writes jsonb, p_captures json, p_failure_stage text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_lock_start timestamptz;
  v_lock_ms double precision;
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
  v_answer_checked boolean := false;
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
  -- Only the lone writer can seal or authenticate a visitor receipt.
  -- CG041 without a command detail routes the whole batch through that path.
  IF EXISTS (SELECT FROM clockgrove.worlds WHERE tenant_id=v_tenant AND world_id=v_world
             AND encrypted_player_journal)
     AND EXISTS (SELECT FROM jsonb_array_elements(p_acts) a
                 WHERE a ? 'visitor' OR a->>'commandType' LIKE 'visitor.%') THEN
    RAISE EXCEPTION 'Visitor command needs individual sealing' USING ERRCODE='CG041';
  END IF;
  -- As `begin_command`: before any other lock. An undo is never in a batch.
  v_lock_start := clock_timestamp();
  PERFORM clockgrove.hold_line(v_tenant, v_timeline);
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
  v_lock_ms := greatest(0, extract(epoch FROM clock_timestamp() - v_lock_start) * 1000);
  SELECT installation.content_hash INTO v_content
    FROM clockgrove_birth.pack_installations AS installation
   WHERE installation.tenant_id = v_tenant AND installation.world_id = v_world;
  IF v_state.clock_owner_generation::text IS DISTINCT FROM p_place->>'generation'
     OR v_state.revision::text IS DISTINCT FROM p_place->>'revision'
     OR v_head::text IS DISTINCT FROM p_place->>'headSequence'
     OR v_content IS DISTINCT FROM p_place->>'packContentHash'
     -- What can change without a new revision or head: the state and its schedules, when due work
     -- writes no event; an eventless chunk's continuation; the policy.
     OR v_state.document_hash IS DISTINCT FROM p_place->>'documentHash'
     OR v_state.state_hash IS DISTINCT FROM p_place->>'stateHash'
     OR v_state.continuation_hash IS DISTINCT FROM p_place->>'continuationHash'
     OR v_state.continuation_command_id IS DISTINCT FROM p_place->>'continuationCommandId'
     -- By value: the owner names a policy it wrote itself as its own canonical JSON.
     OR v_state.clock_policy IS DISTINCT FROM (p_place->>'clockPolicy')::jsonb
     OR (p_place ? 'routingEpoch' AND v_epoch::text IS DISTINCT FROM p_place->>'routingEpoch') THEN
    RAISE EXCEPTION 'place_stale' USING ERRCODE = 'CG040',
      DETAIL = jsonb_build_object('generation', v_state.clock_owner_generation::text,
        'revision', v_state.revision::text, 'headSequence', v_head::text)::text;
  END IF;
  IF p_place ? 'admission' THEN
    IF greatest(v_state.clock_admitted_horizon,v_state.simulation_time) <> (p_place#>>'{admission,prior}')::bigint THEN
      RAISE EXCEPTION 'place_stale' USING ERRCODE = 'CG040',
        DETAIL = jsonb_build_object('generation', v_state.clock_owner_generation::text,
          'revision', v_state.revision::text, 'headSequence', v_head::text)::text;
    END IF;
    UPDATE clockgrove.partition_states SET clock_admitted_horizon = (p_place#>>'{admission,horizon}')::bigint
      WHERE tenant_id=v_tenant AND timeline_id=v_timeline AND partition_id=v_partition;
    DELETE FROM clockgrove.clock_admissions
      WHERE tenant_id=v_tenant AND timeline_id=v_timeline AND partition_id=v_partition;
    INSERT INTO clockgrove.clock_admissions
      (tenant_id,timeline_id,partition_id,activation_id,policy_version,horizon,admitted,owner_generation)
      VALUES (v_tenant,v_timeline,v_partition,p_place#>>'{admission,id}',(p_place#>>'{admission,version}')::bigint,
        (p_place#>>'{admission,horizon}')::bigint,
        (p_place#>>'{admission,horizon}')::bigint - (p_place#>>'{admission,prior}')::bigint,v_state.clock_owner_generation);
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

  -- hold_line precedes this statement, so an undo we waited for is visible and no undo
  -- can run between this check and the answer. A lone retry reads its refusal under that lock.
  FOR v_act IN SELECT act FROM jsonb_array_elements(p_acts) AS acts(act)
                WHERE act->>'commandType' = 'visitor.answer'
  LOOP
    PERFORM clockgrove.install_place_caller(p_writes#>ARRAY['callers', v_act->>'by']);
    -- Admission predates the character turn. Check the effective mode, including the town's.
    IF NOT v_answer_checked THEN
      IF NOT EXISTS (SELECT FROM clockgrove.world_mode(v_tenant, v_world, v_timeline, v_space)
                      WHERE mode IN ('active', 'restricted')) THEN
        RAISE EXCEPTION 'answer refused by world mode' USING ERRCODE = 'CG042';
      END IF;
      v_answer_checked := true;
    END IF;
    IF clockgrove.talk_taken_back(v_tenant, v_act->>'commandId') THEN
      RAISE EXCEPTION 'talk taken back' USING ERRCODE = 'CG041', DETAIL = v_act->>'commandId';
    END IF;
  END LOOP;

  FOR v_act IN SELECT act FROM jsonb_array_elements(p_acts) AS acts(act) WHERE act ? 'ask'
  LOOP
    PERFORM clockgrove.install_place_caller(p_writes#>ARRAY['callers', v_act->>'by']);
    PERFORM clockgrove.save_ask(v_act->'ask', v_act);
  END LOOP;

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
    -- Settle provisional entry under this visitor's identity, atomically with the join receipt.
    IF v_act->>'commandType' = 'visitor.join' THEN
      PERFORM clockgrove.settle_entry(v_tenant, v_world, v_timeline, v_act->>'outcome' = 'committed');
    END IF;
    -- An item is erased under this lock (`PostgreSqlMediaItems`), so it is brought first or not at all.
    IF v_act ? 'bringing' THEN
      PERFORM pg_advisory_xact_lock_shared(hashtextextended(
        'media_items/' || v_tenant || '/' || v_world || '/' || (v_act#>>'{bringing,item}'), 1926));
    END IF;
    IF v_act ? 'bringing' AND NOT EXISTS (
         SELECT 1 FROM clockgrove.media_items AS media
          WHERE media.tenant_id = v_tenant AND media.world_id = v_world
            AND media.item_id = v_act#>>'{bringing,item}' AND media.kind = v_act#>>'{bringing,kind}'
            AND media.state IN ('kept', 'words') AND media.principal_id = clockgrove.runtime_principal_id()
            AND encode(sha256(convert_to(media.words, 'UTF8')), 'hex') = v_act#>>'{bringing,wordsSha256}') THEN
      RAISE EXCEPTION 'place act must run alone' USING ERRCODE = 'CG041',
        DETAIL = v_act->>'commandId';
    END IF;
    -- What an act named and its owner did not find is refused; one that has come since runs alone.
    IF v_act#>'{absent,item}' IS NOT NULL AND EXISTS (
         SELECT 1 FROM clockgrove.media_items AS media
          WHERE media.tenant_id = v_tenant AND media.world_id = v_world
            AND media.item_id = v_act#>>'{absent,item}' AND media.state IN ('kept', 'words')
            AND media.principal_id = clockgrove.runtime_principal_id()) THEN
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
  RETURN jsonb_build_object('streamSequence', v_stream_head::text, 'recordedAt', v_recorded_at,
    'lockWaitMs', v_lock_ms);
END;
$$;

CREATE FUNCTION clockgrove.count_branch_events() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  batch record;
  branch_state text;
BEGIN
  FOR batch IN
    SELECT event.tenant_id, event.world_id, event.timeline_id, count(*) AS own_events
      FROM inserted_events AS event
      JOIN clockgrove.timelines AS timeline USING (tenant_id, world_id, timeline_id)
     WHERE timeline.kind = 'branch'
     GROUP BY event.tenant_id, event.world_id, event.timeline_id
     ORDER BY event.tenant_id, event.world_id, event.timeline_id
  LOOP
    UPDATE clockgrove.timelines AS timeline
       SET own_event_count = timeline.own_event_count + batch.own_events
     WHERE timeline.tenant_id = batch.tenant_id AND timeline.world_id = batch.world_id
       AND timeline.timeline_id = batch.timeline_id AND timeline.state = 'active'
       AND timeline.own_event_count <= clockgrove.branch_event_limit() - batch.own_events;
    IF NOT FOUND THEN
      SELECT state INTO branch_state FROM clockgrove.timelines
       WHERE tenant_id = batch.tenant_id AND world_id = batch.world_id
         AND timeline_id = batch.timeline_id;
      IF branch_state <> 'active' THEN
        RAISE EXCEPTION 'branch_archived' USING ERRCODE = 'CG032';
      END IF;
      RAISE EXCEPTION 'branch_event_limit' USING ERRCODE = 'CG031';
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;

-- A dispatch may be anchored on another event of the same command. Read the
-- current line, so undo also retires a crossing from publication recovery.
CREATE FUNCTION clockgrove.is_crossing_batch(t text, anchor_id text) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT EXISTS (
    SELECT FROM clockgrove.events AS anchor
      JOIN clockgrove.events AS step USING (tenant_id, command_id)
     WHERE anchor.tenant_id = t AND anchor.event_id = anchor_id
       AND step.event_type IN ('place.departed', 'place.refused')
  )
$$;
REVOKE ALL ON FUNCTION clockgrove.is_crossing_batch(text, text) FROM PUBLIC;

CREATE FUNCTION clockgrove.claim_dispatches(claim_channel text, claim_limit integer, claim_owner text, lease_ms integer) RETURNS TABLE(tenant_id text, world_id text, timeline_id text, dispatch_id text, event_id text, channel text, attempt integer, privacy_class text, payload jsonb, correlation_id text, backlog_age_ms bigint)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  WITH unpublished AS (
    SELECT candidate.tenant_id, candidate.dispatch_id, candidate.next_attempt_at
    FROM clockgrove.event_dispatches AS candidate
    JOIN clockgrove.timelines tl USING (tenant_id,world_id,timeline_id)
    WHERE tl.retired_at IS NULL AND candidate.tenant_id = clockgrove.runtime_tenant_id()
      AND candidate.channel = claim_channel
      AND candidate.status IN ('pending', 'leased')
      AND candidate.next_attempt_at <= statement_timestamp()
      AND clockgrove.runtime_can_access(candidate.tenant_id, candidate.privacy_class)
      AND NOT EXISTS (
        SELECT 1 FROM clockgrove.tenant_principals AS principal
         WHERE principal.tenant_id = candidate.tenant_id
           AND principal.principal_id = clockgrove.runtime_principal_id()
           AND principal.system_world_id IS NOT NULL
           AND principal.system_world_id <> candidate.world_id
      )
    ORDER BY candidate.next_attempt_at, candidate.dispatch_id
    LIMIT greatest(claim_limit, 0)
    FOR UPDATE OF candidate SKIP LOCKED
  ),
  lost AS (
    SELECT candidate.tenant_id, candidate.dispatch_id, candidate.next_attempt_at
    FROM clockgrove.event_dispatches AS candidate
    JOIN clockgrove.timelines tl USING (tenant_id,world_id,timeline_id)
    WHERE tl.retired_at IS NULL AND candidate.tenant_id = clockgrove.runtime_tenant_id()
      AND candidate.channel = claim_channel
      AND candidate.channel = 'world-reactions' AND candidate.privacy_class = 'public_scene'
      AND candidate.status = 'delivered' AND candidate.consumed_at IS NULL AND candidate.dead_lettered_at IS NULL
      AND clockgrove.is_crossing_batch(candidate.tenant_id, candidate.event_id)
      AND candidate.next_attempt_at <= statement_timestamp()
      AND clockgrove.runtime_can_access(candidate.tenant_id, candidate.privacy_class)
      AND NOT EXISTS (
        SELECT 1 FROM clockgrove.tenant_principals AS principal
         WHERE principal.tenant_id = candidate.tenant_id
           AND principal.principal_id = clockgrove.runtime_principal_id()
           AND principal.system_world_id IS NOT NULL
           AND principal.system_world_id <> candidate.world_id
      )
    ORDER BY candidate.next_attempt_at, candidate.dispatch_id
    LIMIT greatest(claim_limit, 0)
    FOR UPDATE OF candidate SKIP LOCKED
  ),
  due AS (
    SELECT * FROM unpublished UNION ALL SELECT * FROM lost
    ORDER BY next_attempt_at, dispatch_id
    LIMIT greatest(claim_limit, 0)
  ),
  claimed AS (
    UPDATE clockgrove.event_dispatches AS dispatch
       SET status = 'leased', settled_at = NULL,
           attempts = dispatch.attempts + 1,
           lease_owner = claim_owner,
           next_attempt_at = statement_timestamp()
             + make_interval(secs => greatest(lease_ms, 0) / 1000.0)
      FROM due
     WHERE dispatch.tenant_id = due.tenant_id AND dispatch.dispatch_id = due.dispatch_id
    RETURNING dispatch.tenant_id, dispatch.world_id, dispatch.timeline_id, dispatch.dispatch_id,
      dispatch.event_id, dispatch.channel, dispatch.attempts, dispatch.privacy_class,
      dispatch.payload, due.next_attempt_at AS due_at, dispatch.created_at
  )
  SELECT claimed.tenant_id, claimed.world_id, claimed.timeline_id, claimed.dispatch_id,
    claimed.event_id, claimed.channel, claimed.attempts, claimed.privacy_class, claimed.payload,
    event.correlation_id,
    floor(extract(epoch FROM statement_timestamp() - claimed.created_at) * 1000)::bigint
  FROM claimed
  JOIN clockgrove.events AS event
    ON event.tenant_id = claimed.tenant_id AND event.event_id = claimed.event_id
  ORDER BY claimed.due_at, claimed.dispatch_id;
$$;

CREATE FUNCTION clockgrove.execute_journal(p_command_bytes bytea, p_request jsonb, p_failure_stage text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql
    AS $$
DECLARE
  begun jsonb;
BEGIN
  IF p_request ? 'aggregate' THEN
    RAISE EXCEPTION 'malformed journal request' USING ERRCODE = '22023';
  END IF;
  begun := clockgrove.begin_command(p_command_bytes, p_request, p_failure_stage);
  IF begun->>'status' = 'decided' THEN
    RETURN begun->'result';
  END IF;
  RETURN clockgrove.append_command(
    p_request || jsonb_build_object('outcome', 'committed'), p_failure_stage
  );
END;
$$;

CREATE FUNCTION clockgrove.guard_command_receipt() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF clockgrove.expiring_worlds(OLD.tenant_id)
      OR clockgrove.retiring_physical_branch(OLD.tenant_id, OLD.target_address->>'timelineId') THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'command receipts are immutable' USING ERRCODE = 'CG006';
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.command_id IS DISTINCT FROM OLD.command_id
    OR NEW.request_hash IS DISTINCT FROM OLD.request_hash
    OR NEW.command_bytes IS DISTINCT FROM OLD.command_bytes
    OR NEW.target_address IS DISTINCT FROM OLD.target_address
    OR NEW.routed_space_id IS DISTINCT FROM OLD.routed_space_id
    OR NEW.provenance IS DISTINCT FROM OLD.provenance
    OR NEW.attribution IS DISTINCT FROM OLD.attribution
    OR NEW.action_id IS DISTINCT FROM OLD.action_id
    OR NEW.correlation_id IS DISTINCT FROM OLD.correlation_id
    OR NEW.trace_id IS DISTINCT FROM OLD.trace_id
    OR NEW.causation_id IS DISTINCT FROM OLD.causation_id
    OR NEW.expected IS DISTINCT FROM OLD.expected
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
    OR (OLD.authority_decision_id IS NOT NULL
      AND NEW.authority_decision_id IS DISTINCT FROM OLD.authority_decision_id) THEN
    RAISE EXCEPTION 'command receipt identity is immutable' USING ERRCODE = 'CG006';
  END IF;
  IF (OLD.utility_dispatch IS NOT NULL AND NEW.utility_dispatch IS DISTINCT FROM OLD.utility_dispatch)
     OR (OLD.utility_answer IS NOT NULL AND NEW.utility_answer IS DISTINCT FROM OLD.utility_answer) THEN
    RAISE EXCEPTION 'utility evidence is immutable' USING ERRCODE = 'CG006';
  END IF;
  IF (OLD.referee_dispatch IS NOT NULL AND NEW.referee_dispatch IS DISTINCT FROM OLD.referee_dispatch)
     OR (OLD.referee_answer IS NOT NULL AND NEW.referee_answer IS DISTINCT FROM OLD.referee_answer) THEN
    RAISE EXCEPTION 'referee evidence is immutable' USING ERRCODE = 'CG006';
  END IF;
  IF (OLD.character_dispatch IS NOT NULL AND NEW.character_dispatch IS DISTINCT FROM OLD.character_dispatch)
     OR (OLD.character_answer IS NOT NULL AND NEW.character_answer IS DISTINCT FROM OLD.character_answer) THEN
    RAISE EXCEPTION 'character evidence is immutable' USING ERRCODE = 'CG006';
  END IF;
  IF OLD.status <> 'pending' THEN
    RAISE EXCEPTION 'command receipt is terminal' USING ERRCODE = 'CG006';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION clockgrove.guard_dispatch_consumption() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'INSERT' AND NEW.consumed_at IS NOT NULL THEN
    RAISE EXCEPTION 'consumption requires canonical verification' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.consumed_at IS NOT NULL AND
     (NEW.consumed_at IS DISTINCT FROM OLD.consumed_at OR
      NEW.consumed_principal_id IS DISTINCT FROM OLD.consumed_principal_id) THEN
    -- Only an undo sends again, and only what another place's answer was taken back to. PostgreSQL asks for
    -- every function a condition names, so these stand apart: roles that only send may not call them.
    IF NOT (NEW.consumed_at IS NULL AND clockgrove.taking_back()
         AND clockgrove.lost_its_answer(OLD.tenant_id, OLD.event_id)) THEN
      RAISE EXCEPTION 'consumption disposition is immutable' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION clockgrove.guard_rule_firing() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.world_id IS DISTINCT FROM OLD.world_id
    OR NEW.timeline_id IS DISTINCT FROM OLD.timeline_id
    OR NEW.partition_id IS DISTINCT FROM OLD.partition_id
    OR NEW.firing_id IS DISTINCT FROM OLD.firing_id
    OR NEW.rule_id IS DISTINCT FROM OLD.rule_id
    OR NEW.rule_version IS DISTINCT FROM OLD.rule_version
    OR NEW.trigger_command_id IS DISTINCT FROM OLD.trigger_command_id
    OR NEW.simulation_time IS DISTINCT FROM OLD.simulation_time
    OR NEW.depth IS DISTINCT FROM OLD.depth
    OR NEW.trigger IS DISTINCT FROM OLD.trigger
    OR NEW.evidence IS DISTINCT FROM OLD.evidence
    OR NEW.intent IS DISTINCT FROM OLD.intent
    OR NEW.command_id IS DISTINCT FROM OLD.command_id
    OR NEW.principal_id IS DISTINCT FROM OLD.principal_id
    OR NEW.recorded_at IS DISTINCT FROM OLD.recorded_at THEN
    RAISE EXCEPTION 'rule firing identity is immutable' USING ERRCODE = 'CG006';
  END IF;
  IF OLD.disposition <> 'pending' THEN
    RAISE EXCEPTION 'rule firing is settled' USING ERRCODE = 'CG006';
  END IF;
  IF NEW.disposition NOT IN ('committed', 'refused') THEN
    RAISE EXCEPTION 'a pending rule firing settles only as committed or refused' USING ERRCODE = 'CG006';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION clockgrove.guard_rule_pass_cursor() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.world_id IS DISTINCT FROM OLD.world_id
    OR NEW.timeline_id IS DISTINCT FROM OLD.timeline_id
    OR NEW.partition_id IS DISTINCT FROM OLD.partition_id THEN
    RAISE EXCEPTION 'rule pass cursor identity is immutable' USING ERRCODE = 'CG006';
  END IF;
  IF NEW.covered_sequence < OLD.covered_sequence THEN
    RAISE EXCEPTION 'rule pass cursor does not move backward' USING ERRCODE = 'CG006';
  END IF;
  RETURN NEW;
END;
$$;

-- This predicate is true only inside the schema owner's authorized retention operation.
-- No runtime DELETE privileges are added on otherwise immutable records.
CREATE FUNCTION clockgrove.retiring_physical_branch(p_tenant text, p_timeline text) RETURNS boolean
    LANGUAGE sql STABLE SET search_path TO pg_catalog AS $$
  SELECT current_user = pg_get_userbyid((SELECT nspowner FROM pg_namespace WHERE nspname='clockgrove'))
    AND p_tenant = clockgrove.runtime_tenant_id() AND EXISTS (
      SELECT 1 FROM clockgrove.timelines b
      JOIN clockgrove.tenant_principals p ON p.tenant_id=b.tenant_id AND p.system_world_id=b.world_id
      WHERE b.tenant_id=p_tenant AND b.timeline_id=p_timeline AND b.kind='branch' AND b.state='archived'
        AND b.retired_at IS NULL AND b.archived_at <= statement_timestamp() - interval '7 days'
        AND p.principal_id=clockgrove.runtime_principal_id());
$$;

CREATE FUNCTION clockgrove.guard_timeline_fork() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.retired_at IS NOT NULL THEN
      RAISE EXCEPTION 'a new timeline cannot be retired' USING ERRCODE='CG006';
    END IF;
    IF NEW.kind='branch' AND NEW.state='archived' THEN
      NEW.archived_at := statement_timestamp();
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.kind='branch' AND ROW(NEW.tenant_id,NEW.world_id,NEW.timeline_id) IS DISTINCT FROM ROW(OLD.tenant_id,OLD.world_id,OLD.timeline_id) THEN
    RAISE EXCEPTION 'branch identity is immutable' USING ERRCODE='CG006';
  END IF;
  IF NEW.retired_at IS DISTINCT FROM OLD.retired_at AND
     (OLD.retired_at IS NOT NULL OR NEW.retired_at IS DISTINCT FROM statement_timestamp()
      OR NOT clockgrove.retiring_physical_branch(OLD.tenant_id,OLD.timeline_id)) THEN
    RAISE EXCEPTION 'retirement requires the due world-system operation' USING ERRCODE='CG006';
  END IF;
  IF NEW.archived_at IS DISTINCT FROM OLD.archived_at OR
     (OLD.kind='branch' AND OLD.state='archived' AND NEW.state <> OLD.state) THEN
    RAISE EXCEPTION 'branch archive time and terminal state are immutable' USING ERRCODE='CG006';
  END IF;
  IF NEW.kind='branch' AND NEW.state='archived' AND OLD.state='active' THEN
    IF NOT pg_has_role(current_user, (SELECT nspowner FROM pg_namespace WHERE nspname='clockgrove'), 'USAGE') THEN
      RAISE EXCEPTION 'use the live-authorized archive operation' USING ERRCODE='42501';
    END IF;
    NEW.archived_at := statement_timestamp();
  END IF;
  IF NEW.parent_timeline_id IS DISTINCT FROM OLD.parent_timeline_id
    OR (OLD.parent_timeline_id IS NOT NULL AND NEW.kind IS DISTINCT FROM OLD.kind) THEN
    RAISE EXCEPTION 'timeline parent and fork kind are immutable' USING ERRCODE = 'CG006';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION clockgrove.limit_branches() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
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

CREATE FUNCTION clockgrove.preserve_command_request() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.command_sealed IS DISTINCT FROM OLD.command_sealed
     OR NEW.sealed_undo IS DISTINCT FROM OLD.sealed_undo
     OR NEW.request_hash IS DISTINCT FROM OLD.request_hash
     OR NEW.command_bytes IS DISTINCT FROM OLD.command_bytes
     OR NEW.target_address IS DISTINCT FROM OLD.target_address THEN
    RAISE EXCEPTION 'command request identity is immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION clockgrove.reject_journal_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    IF clockgrove.expiring_worlds(to_jsonb(OLD)->>'tenant_id') THEN RETURN OLD; END IF;
    IF TG_TABLE_NAME='fork_manifests' THEN
      IF clockgrove.retiring_physical_branch(OLD.tenant_id, OLD.branch_timeline_id) THEN RETURN OLD; END IF;
    ELSIF TG_TABLE_NAME IN ('authority_decisions','rule_firings','rule_pass_cursors','clock_admissions','world_modes',
                             'graph_evidence','graph_edges','graph_nodes') THEN
      IF clockgrove.retiring_physical_branch(OLD.tenant_id, OLD.timeline_id) THEN RETURN OLD; END IF;
    END IF;
  END IF;
  RAISE EXCEPTION '% rows are immutable', TG_TABLE_NAME USING ERRCODE = 'CG006';
END;
$$;

CREATE FUNCTION clockgrove.require_fork_manifest() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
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

CREATE FUNCTION clockgrove.settle_dispatch(settle_dispatch_id text, settle_attempt integer, settle_outcome text, settle_error_class text, retry_after_ms integer) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  settled integer;
BEGIN
  IF settle_outcome IS NULL OR settle_outcome NOT IN ('delivered', 'retry', 'failed')
     OR (settle_outcome = 'delivered') <> (settle_error_class IS NULL)
     OR settle_error_class NOT IN ('retryable', 'permanent')
     OR (settle_outcome = 'retry') <> (retry_after_ms IS NOT NULL)
     OR retry_after_ms < 0 THEN
    RAISE EXCEPTION 'invalid dispatch settlement' USING ERRCODE = '22023';
  END IF;
  UPDATE clockgrove.event_dispatches AS dispatch
     SET status = CASE settle_outcome WHEN 'retry' THEN 'pending' ELSE settle_outcome END,
         lease_owner = CASE settle_outcome WHEN 'retry' THEN NULL ELSE dispatch.lease_owner END,
         last_error_class = coalesce(settle_error_class, dispatch.last_error_class),
         next_attempt_at = CASE settle_outcome
           WHEN 'retry' THEN statement_timestamp() + make_interval(secs => retry_after_ms / 1000.0)
           ELSE dispatch.next_attempt_at
         END,
         settled_at = CASE settle_outcome WHEN 'retry' THEN NULL ELSE statement_timestamp() END
   WHERE dispatch.tenant_id = clockgrove.runtime_tenant_id()
     AND dispatch.dispatch_id = settle_dispatch_id
     AND dispatch.status = 'leased'
     AND dispatch.attempts = settle_attempt
     AND clockgrove.runtime_can_access(dispatch.tenant_id, dispatch.privacy_class)
      AND NOT EXISTS (
        SELECT 1 FROM clockgrove.tenant_principals AS principal
         WHERE principal.tenant_id = dispatch.tenant_id
           AND principal.principal_id = clockgrove.runtime_principal_id()
           AND principal.system_world_id IS NOT NULL
           AND principal.system_world_id <> dispatch.world_id
      );
  GET DIAGNOSTICS settled = ROW_COUNT;
  RETURN settled = 1;
END;
$$;

CREATE FUNCTION clockgrove.stamp_event_transaction() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.transaction_id := pg_current_xact_id();
  RETURN NEW;
END;
$$;

CREATE TABLE clockgrove.command_receipts (
    tenant_id text NOT NULL,
    command_id text NOT NULL,
    request_hash text NOT NULL,
    command_bytes bytea NOT NULL,
    utility_dispatch jsonb,
    utility_answer jsonb,
    referee_dispatch jsonb,
    referee_answer jsonb,
    target_address jsonb NOT NULL,
    status text NOT NULL,
    canonical_event_ids text[] DEFAULT '{}'::text[] NOT NULL,
    result jsonb,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    committed_at timestamp with time zone,
    provenance text NOT NULL,
    attribution jsonb NOT NULL,
    action_id text NOT NULL,
    correlation_id text NOT NULL,
    trace_id text DEFAULT coalesce(nullif(current_setting('app.trace_id', true), ''), replace(gen_random_uuid()::text, '-', '')) NOT NULL,
    CONSTRAINT command_receipts_trace_id_check CHECK (trace_id ~ '^[0-9a-f]{32}$' AND trace_id <> repeat('0', 32)),
    causation_id text,
    expected jsonb NOT NULL,
    authority_decision_id text,
    failed_at timestamp with time zone,
    routed_space_id text,
    character_dispatch jsonb,
    character_answer jsonb,
    command_sealed boolean DEFAULT false NOT NULL,
    sealed_undo text CHECK (command_sealed OR sealed_undo IS NULL),
    CONSTRAINT command_receipts_committed_at_shape CHECK (((status = ANY (ARRAY['committed'::text, 'rejected'::text])) = (committed_at IS NOT NULL))),
    CONSTRAINT command_receipts_failed_at_shape CHECK (((status = 'failed'::text) = (failed_at IS NOT NULL))),
    CONSTRAINT command_receipts_provenance_check CHECK (provenance = 'attributed'),
    CONSTRAINT command_receipts_provenance_shape CHECK (
        jsonb_typeof(attribution) = 'object'
        AND action_id IS NOT DISTINCT FROM (attribution->>'causalRootActionId')
        AND jsonb_typeof(expected) = 'object'
        AND (status = 'pending') = (authority_decision_id IS NULL)
    ),
    CONSTRAINT command_receipts_routed_space_id_check CHECK (((octet_length(routed_space_id) >= 1) AND (octet_length(routed_space_id) <= 1024))),
    CONSTRAINT command_receipts_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'committed'::text, 'rejected'::text, 'failed'::text])))
);

ALTER TABLE ONLY clockgrove.command_receipts FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.event_dispatches (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    partition_id text NOT NULL,
    space_id text NOT NULL,
    dispatch_id text NOT NULL,
    event_id text NOT NULL,
    channel text NOT NULL,
    status text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    privacy_class text NOT NULL,
    payload jsonb NOT NULL,
    lease_owner text,
    last_error_class text,
    settled_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    consumed_at timestamp with time zone,
    consumed_principal_id text,
    dead_letter_class text,
    dead_lettered_at timestamp with time zone,
    CONSTRAINT event_dispatches_attempts_check CHECK ((attempts >= 0)),
    CONSTRAINT event_dispatches_channel_check CHECK ((channel = ANY (ARRAY['world-reactions'::text, 'cognitive-indexing'::text, 'external-effects'::text]))),
    CONSTRAINT event_dispatches_consumption_complete CHECK (((consumed_at IS NULL) = (consumed_principal_id IS NULL))),
    CONSTRAINT event_dispatches_dead_letter_class_check CHECK ((dead_letter_class = ANY (ARRAY['malformed'::text, 'inconsistent'::text, 'transient'::text, 'internal'::text]))),
    CONSTRAINT event_dispatches_dead_letter_complete CHECK (((dead_letter_class IS NULL) = (dead_lettered_at IS NULL))),
    CONSTRAINT event_dispatches_last_error_class_check CHECK ((last_error_class = ANY (ARRAY['retryable'::text, 'permanent'::text]))),
    CONSTRAINT event_dispatches_lease_owner_check CHECK ((lease_owner <> ''::text)),
    CONSTRAINT event_dispatches_leased_owner_check CHECK (((status <> 'leased'::text) OR (lease_owner IS NOT NULL))),
    CONSTRAINT event_dispatches_privacy_class_check CHECK ((privacy_class = ANY (ARRAY['public_scene'::text, 'private_cognition'::text, 'conversation'::text, 'credential'::text, 'operator_evidence'::text]))),
    CONSTRAINT event_dispatches_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'leased'::text, 'delivered'::text, 'failed'::text]))),
    CONSTRAINT event_dispatches_terminal_settled_check CHECK (((status = ANY (ARRAY['delivered'::text, 'failed'::text])) = (settled_at IS NOT NULL)))
);

ALTER TABLE ONLY clockgrove.event_dispatches FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.journal_events (
    event_id text NOT NULL,
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    partition_id text NOT NULL,
    space_id text NOT NULL,
    stream_id text NOT NULL,
    stream_sequence bigint NOT NULL,
    partition_sequence bigint NOT NULL,
    journal_position bigint NOT NULL,
    event_type text NOT NULL,
    schema_version integer NOT NULL,
    simulation_time bigint NOT NULL,
    recorded_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    command_id text NOT NULL,
    correlation_id text NOT NULL,
    causation_id text,
    principal_id text,
    actor_id text,
    object_id text,
    privacy_class text NOT NULL,
    payload_hash text NOT NULL,
    attribution jsonb NOT NULL,
    actor_address jsonb,
    policy_versions jsonb NOT NULL,
    payload jsonb NOT NULL,
    event_bytes bytea NOT NULL,
    transaction_id xid8 DEFAULT '0'::xid8 NOT NULL,
    CONSTRAINT events_partition_sequence_check CHECK ((partition_sequence > 0)),
    CONSTRAINT events_privacy_class_check CHECK ((privacy_class = ANY (ARRAY['public_scene'::text, 'private_cognition'::text, 'conversation'::text, 'credential'::text, 'operator_evidence'::text]))),
    CONSTRAINT events_schema_version_check CHECK ((schema_version = 2)),
    CONSTRAINT events_stream_sequence_check CHECK ((stream_sequence > 0)),
    CONSTRAINT events_transaction_not_ahead CHECK ((transaction_id <= pg_current_xact_id()))
);

ALTER TABLE ONLY clockgrove.journal_events FORCE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.journal_events ALTER COLUMN journal_position ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME clockgrove.events_journal_position_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE clockgrove.fork_manifests (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    parent_timeline_id text NOT NULL,
    branch_timeline_id text NOT NULL,
    fork_request_id text NOT NULL,
    command_id text NOT NULL,
    schema_version integer NOT NULL,
    manifest jsonb NOT NULL,
    manifest_hash text NOT NULL,
    barrier_pause_ms integer NOT NULL,
    barrier_snapshot pg_snapshot NOT NULL,
    physical_members jsonb NOT NULL,
    privacy_class text DEFAULT 'private_cognition'::text NOT NULL,
    principal_id text NOT NULL,
    authority_decision_id text NOT NULL,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT fork_manifests_barrier_pause_ms_check CHECK ((barrier_pause_ms >= 0)),
    CONSTRAINT fork_manifests_check CHECK ((command_id = ('trusted:fork:'::text || fork_request_id))),
    CONSTRAINT fork_manifests_fork_request_id_check CHECK (((octet_length(fork_request_id) >= 1) AND (octet_length(fork_request_id) <= 1024))),
    CONSTRAINT fork_manifests_manifest_check CHECK ((jsonb_typeof(manifest) = 'object'::text)),
    CONSTRAINT fork_manifests_manifest_hash_check CHECK ((manifest_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT fork_manifests_principal_id_check CHECK (((octet_length(principal_id) >= 1) AND (octet_length(principal_id) <= 1024))),
    CONSTRAINT fork_manifests_privacy_class_check CHECK ((privacy_class = 'private_cognition'::text)),
    CONSTRAINT fork_manifests_schema_version_check CHECK ((schema_version = 1))
);

ALTER TABLE ONLY clockgrove.fork_manifests FORCE ROW LEVEL SECURITY;

-- The physical command endpoint alone consumes these facts. Never use them for
-- actor turns, effect execution, purchases, management, or session admission.
CREATE FUNCTION clockgrove.physical_fork_members(t text, w text, tl text) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT COALESCE(jsonb_object_agg(space_id, members), '{}')
  FROM (
    SELECT m.space_id, jsonb_object_agg(m.principal_id, jsonb_build_object(
      'membership', m.membership_id, 'persona', m.persona_id, 'roles', m.roles,
      'categories', ARRAY(SELECT category FROM jsonb_array_elements_text(
        m.privacy_ceiling->'allowedCategories') AS category
        WHERE category IN ('public_scene','operator_evidence') ORDER BY category),
      'grants', ARRAY(SELECT grant_ref FROM unnest(m.grants) AS grant_ref
          WHERE grant_ref IN ('runtime:world-command','runtime:world-clock',
                              'runtime:world-repair','runtime:world-operate',
                              'runtime:world-observe','runtime:world-inspect') ORDER BY grant_ref)
    )) AS members
    FROM clockgrove.world_memberships AS m
    WHERE m.tenant_id = t AND m.world_id = w AND m.timeline_id = tl
      AND clockgrove.membership_in_force(m)
      AND m.privacy_ceiling->'allowedCategories' ? 'public_scene'
      AND NOT ('actor' = ANY(m.roles)) AND m.principal_id NOT LIKE 'system:%'
      AND m.grants && ARRAY['runtime:world-command','runtime:world-clock',
                            'runtime:world-repair','runtime:world-operate',
                              'runtime:world-observe','runtime:world-inspect']
    GROUP BY m.space_id
  ) AS spaces
$$;
REVOKE ALL ON FUNCTION clockgrove.physical_fork_members(text,text,text) FROM PUBLIC;

CREATE FUNCTION clockgrove.fork_member_hash(t text, w text, tl text) RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT encode(sha256(convert_to(clockgrove.physical_fork_members(t,w,tl)::text,'UTF8')),'hex')
  WHERE clockgrove.runtime_can_access(t,'private_cognition')
$$;
REVOKE ALL ON FUNCTION clockgrove.fork_member_hash(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.fork_member_hash(text,text,text) TO clockgrove_runtime;

-- Re-read the authoritative rows at publication. An intervening membership change
-- invalidates this cut. A manifest never supplies identities, grants, or roles.
CREATE FUNCTION clockgrove.pin_fork_members() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  NEW.physical_members := clockgrove.physical_fork_members(
    NEW.tenant_id, NEW.world_id, NEW.parent_timeline_id);
  IF NEW.manifest->>'physicalMembershipHash' IS NULL THEN
    NEW.physical_members := '{}'::jsonb;
  ELSIF NEW.manifest->>'physicalMembershipHash' <>
        encode(sha256(convert_to(NEW.physical_members::text,'UTF8')),'hex') THEN
    RAISE EXCEPTION 'fork membership changed during capture' USING ERRCODE = 'CG034';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.pin_fork_members() FROM PUBLIC;
CREATE TRIGGER fork_manifest_pin_members BEFORE INSERT ON clockgrove.fork_manifests
  FOR EACH ROW EXECUTE FUNCTION clockgrove.pin_fork_members();

-- A branch-local revocation withdraws inherited access for both commands and gifts.
CREATE FUNCTION clockgrove.branch_membership_revoked(t text,w text,tl text,s text,p text) RETURNS boolean
    LANGUAGE sql STABLE SET search_path TO pg_catalog AS $$
  SELECT EXISTS (SELECT 1 FROM clockgrove.world_memberships local_member
      WHERE local_member.tenant_id=t AND local_member.world_id=w AND local_member.timeline_id=tl
        AND local_member.space_id=s AND local_member.principal_id=p AND local_member.revoked_at IS NOT NULL)
$$;
REVOKE ALL ON FUNCTION clockgrove.branch_membership_revoked(text,text,text,text,text) FROM PUBLIC;

-- A linked credential and current, unbanned participation are still necessary.
-- A later addition cannot confer an earlier membership or widen the captured grant list.
CREATE FUNCTION clockgrove.physical_branch_member(t text,w text,tl text,s text,p text) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT jsonb_set(jsonb_set(member.facts, '{categories}', to_jsonb(ARRAY(
    SELECT c FROM jsonb_array_elements_text(member.facts->'categories') AS c
     WHERE live.privacy_ceiling->'allowedCategories' ? c))), '{grants}', to_jsonb(ARRAY(
    SELECT g FROM jsonb_array_elements_text(member.facts->'grants') AS g
     WHERE g = ANY(live.grants))))
  FROM clockgrove.fork_manifests cut
  JOIN clockgrove.timelines branch ON branch.tenant_id=t AND branch.world_id=w
    AND branch.timeline_id=tl AND branch.kind='branch' AND branch.retired_at IS NULL
  JOIN clockgrove.world_memberships live ON live.tenant_id=t AND live.world_id=w
    AND live.timeline_id=cut.parent_timeline_id AND live.space_id=s AND live.principal_id=p
    AND clockgrove.membership_in_force(live)
    AND live.membership_id=cut.physical_members #>> ARRAY[s,p,'membership']
  CROSS JOIN LATERAL (SELECT cut.physical_members #> ARRAY[s,p] AS facts,
    clockgrove.branch_membership_revoked(t,w,tl,s,p) AS revoked) member
  WHERE cut.tenant_id=t AND cut.world_id=w AND cut.branch_timeline_id=tl
    AND live.privacy_ceiling->'allowedCategories' ? 'public_scene'
    AND NOT ('actor'=ANY(live.roles))
    AND NOT member.revoked
    AND t=clockgrove.runtime_tenant_id() AND p=clockgrove.runtime_principal_id()
    AND clockgrove.world_is_ready(t,w)
$$;
REVOKE ALL ON FUNCTION clockgrove.physical_branch_member(text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.physical_branch_member(text,text,text,text,text)
  TO clockgrove_runtime;

-- What a world act's remembered caller rests on (issue 1970), for the caller's own tenant and
-- principal only: the scope's own membership row (on a branch, the live row its fork manifest
-- inherits), the timeline, readiness, the identity link and principal, and the workspace membership.
-- Each row enters with its xmin, so an update between a stamp and a later read never brings the
-- stamp back. NULL, nothing is remembered: for anyone else, for a revoked link or principal, or
-- with no addressable membership.
CREATE FUNCTION clockgrove.caller_membership_stamp(t text, w text, tl text, s text, p text, e text) RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT encode(sha256(convert_to(jsonb_build_array(facts.own, facts.inherited, facts.timeline,
      clockgrove.branch_membership_revoked(t, w, tl, s, p), clockgrove.world_is_ready(t, w),
      facts.links, facts.principal, facts.workspace)::text, 'UTF8')), 'hex')
  FROM (SELECT
      (SELECT jsonb_agg(jsonb_build_array(m.xmin::text, to_jsonb(m))) FROM clockgrove.world_memberships m
        WHERE m.tenant_id = t AND m.world_id = w AND m.timeline_id = tl AND m.space_id = s
          AND m.principal_id = p AND clockgrove.membership_in_force(m, true)) AS own,
      (SELECT jsonb_agg(jsonb_build_array(live.xmin::text, to_jsonb(live), cut.fork_request_id,
                cut.physical_members #> ARRAY[s, p]))
         FROM clockgrove.fork_manifests cut
         JOIN clockgrove.world_memberships live ON live.tenant_id = t AND live.world_id = w
          AND live.timeline_id = cut.parent_timeline_id AND live.space_id = s AND live.principal_id = p
          AND clockgrove.membership_in_force(live)
        WHERE cut.tenant_id = t AND cut.world_id = w AND cut.branch_timeline_id = tl) AS inherited,
      (SELECT jsonb_build_array(x.kind, x.retired_at IS NOT NULL) FROM clockgrove.timelines x
        WHERE x.tenant_id = t AND x.world_id = w AND x.timeline_id = tl) AS timeline,
      (SELECT jsonb_agg(jsonb_build_array(k.xmin::text, to_jsonb(k)) ORDER BY k.issuer, k.subject)
         FROM clockgrove_management.identity_links k
        WHERE k.principal_id = p OR k.external_identity_id = e) AS links,
      (SELECT jsonb_agg(jsonb_build_array(x.xmin::text, to_jsonb(x)))
         FROM clockgrove_management.principals x WHERE x.principal_id = p) AS principal,
      (SELECT jsonb_agg(jsonb_build_array(x.xmin::text, to_jsonb(x)) ORDER BY x.membership_id)
         FROM clockgrove_management.workspace_memberships x
        WHERE x.tenant_id = t AND x.principal_id = p) AS workspace) facts
  WHERE t = clockgrove.runtime_tenant_id() AND p = clockgrove.runtime_principal_id()
    AND EXISTS (SELECT 1 FROM clockgrove_management.identity_links k
                  JOIN clockgrove_management.principals x ON x.principal_id = k.principal_id
                 WHERE k.external_identity_id = e AND k.principal_id = p
                   AND k.revoked_at IS NULL AND x.revoked_at IS NULL)
    -- A claimed player's rights rest on two memberships. Resolve both on every act.
    AND NOT EXISTS (SELECT FROM clockgrove_management.guest_claims c
      WHERE c.tenant_id=t AND c.world_id=w AND p IN (c.account_id,c.guest_id))
    AND CASE facts.timeline ->> 0 WHEN 'live' THEN facts.own IS NOT NULL
          WHEN 'branch' THEN facts.inherited IS NOT NULL ELSE false END
$$;
REVOKE ALL ON FUNCTION clockgrove.caller_membership_stamp(t text, w text, tl text, s text, p text, e text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.caller_membership_stamp(t text, w text, tl text, s text, p text, e text) TO clockgrove_runtime;

-- One row per rule firing of the post-commit rule pass (issue 526). trigger_command_id is the committed
-- command whose transition fired the rule; command_id is the rule command's request ID, recorded before
-- that command is submitted, so it has no foreign key.
CREATE TABLE clockgrove.rule_firings (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    partition_id text NOT NULL,
    firing_id text NOT NULL,
    rule_id text NOT NULL,
    rule_version integer NOT NULL,
    trigger_command_id text NOT NULL,
    simulation_time bigint NOT NULL,
    depth integer NOT NULL,
    trigger jsonb NOT NULL,
    evidence jsonb NOT NULL,
    intent jsonb,
    command_id text,
    disposition text NOT NULL,
    reason text,
    principal_id text NOT NULL,
    recorded_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    settled_at timestamp with time zone,
    CONSTRAINT rule_firings_command_id_check CHECK (((octet_length(command_id) >= 1) AND (octet_length(command_id) <= 1024))),
    CONSTRAINT rule_firings_command_shape CHECK (((disposition = 'suppressed'::text) = (command_id IS NULL))),
    CONSTRAINT rule_firings_depth_check CHECK ((depth >= 0)),
    CONSTRAINT rule_firings_disposition_check CHECK ((disposition = ANY (ARRAY['pending'::text, 'committed'::text, 'refused'::text, 'suppressed'::text]))),
    CONSTRAINT rule_firings_evidence_check CHECK ((
      jsonb_typeof(evidence) = 'object'::text
      AND jsonb_typeof(evidence -> 'evaluation') = 'string'::text
      AND (evidence ->> 'evaluation') IS JSON OBJECT
    ) IS TRUE),
    CONSTRAINT rule_firings_firing_id_check CHECK (((firing_id ~ '^rule-firing:.'::text) AND (octet_length(firing_id) <= 1024))),
    CONSTRAINT rule_firings_intent_check CHECK (((intent IS NULL) OR (jsonb_typeof(intent) = 'object'::text))),
    CONSTRAINT rule_firings_partition_id_check CHECK (((octet_length(partition_id) >= 1) AND (octet_length(partition_id) <= 1024))),
    CONSTRAINT rule_firings_principal_id_check CHECK (((octet_length(principal_id) >= 1) AND (octet_length(principal_id) <= 1024))),
    CONSTRAINT rule_firings_reason_check CHECK (((octet_length(reason) >= 1) AND (octet_length(reason) <= 1024))),
    CONSTRAINT rule_firings_reason_shape CHECK (((disposition = ANY (ARRAY['suppressed'::text, 'refused'::text])) = (reason IS NOT NULL))),
    CONSTRAINT rule_firings_rule_id_check CHECK (((octet_length(rule_id) >= 1) AND (octet_length(rule_id) <= 1024))),
    CONSTRAINT rule_firings_rule_version_check CHECK ((rule_version > 0)),
    CONSTRAINT rule_firings_settled_at_shape CHECK (((disposition <> 'pending'::text) = (settled_at IS NOT NULL))),
    CONSTRAINT rule_firings_trigger_check CHECK ((jsonb_typeof(trigger) = 'object'::text)),
    CONSTRAINT rule_firings_trigger_command_id_check CHECK (((octet_length(trigger_command_id) >= 1) AND (octet_length(trigger_command_id) <= 1024)))
);

ALTER TABLE ONLY clockgrove.rule_firings FORCE ROW LEVEL SECURITY;

-- The post-commit rule pass's cursor of one partition (issue 526): the partition sequence its
-- committed transitions have been evaluated through, and the carry the rule pass resumes from.
CREATE TABLE clockgrove.rule_pass_cursors (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    partition_id text NOT NULL,
    covered_sequence bigint DEFAULT 0 NOT NULL,
    carry jsonb DEFAULT '{}'::jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT rule_pass_cursors_carry_check CHECK ((jsonb_typeof(carry) = 'object'::text)),
    CONSTRAINT rule_pass_cursors_covered_sequence_check CHECK ((covered_sequence >= 0)),
    CONSTRAINT rule_pass_cursors_partition_id_check CHECK (((octet_length(partition_id) >= 1) AND (octet_length(partition_id) <= 1024)))
);

ALTER TABLE ONLY clockgrove.rule_pass_cursors FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.streams (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    partition_id text NOT NULL,
    space_id text NOT NULL,
    stream_id text NOT NULL,
    current_sequence bigint DEFAULT 0 NOT NULL,
    snapshot_sequence bigint DEFAULT 0 NOT NULL,
    CONSTRAINT streams_check CHECK (((snapshot_sequence >= 0) AND (snapshot_sequence <= current_sequence))),
    CONSTRAINT streams_current_sequence_check CHECK ((current_sequence >= 0))
);

ALTER TABLE ONLY clockgrove.streams FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY clockgrove.command_receipts
    ADD CONSTRAINT command_receipts_pkey PRIMARY KEY (tenant_id, command_id);

ALTER TABLE ONLY clockgrove.event_dispatches
    ADD CONSTRAINT event_dispatches_pkey PRIMARY KEY (tenant_id, dispatch_id);

ALTER TABLE ONLY clockgrove.event_dispatches
    ADD CONSTRAINT event_dispatches_tenant_id_event_id_channel_key UNIQUE (tenant_id, event_id, channel);

ALTER TABLE ONLY clockgrove.journal_events
    ADD CONSTRAINT events_journal_position_key UNIQUE (journal_position);

ALTER TABLE ONLY clockgrove.journal_events
    ADD CONSTRAINT events_pkey PRIMARY KEY (tenant_id, event_id);

ALTER TABLE ONLY clockgrove.journal_events
    ADD CONSTRAINT events_tenant_id_timeline_id_partition_id_partition_sequenc_key UNIQUE (tenant_id, timeline_id, partition_id, partition_sequence);

ALTER TABLE ONLY clockgrove.journal_events
    ADD CONSTRAINT events_tenant_id_timeline_id_stream_id_stream_sequence_key UNIQUE (tenant_id, timeline_id, stream_id, stream_sequence);

ALTER TABLE ONLY clockgrove.fork_manifests
    ADD CONSTRAINT fork_manifests_pkey PRIMARY KEY (tenant_id, branch_timeline_id);

ALTER TABLE ONLY clockgrove.fork_manifests
    ADD CONSTRAINT fork_manifests_tenant_id_command_id_key UNIQUE (tenant_id, command_id);

ALTER TABLE ONLY clockgrove.fork_manifests
    ADD CONSTRAINT fork_manifests_tenant_id_fork_request_id_key UNIQUE (tenant_id, fork_request_id);

ALTER TABLE ONLY clockgrove.rule_firings
    ADD CONSTRAINT rule_firings_pkey PRIMARY KEY (tenant_id, firing_id);

ALTER TABLE ONLY clockgrove.rule_pass_cursors
    ADD CONSTRAINT rule_pass_cursors_pkey PRIMARY KEY (tenant_id, timeline_id, partition_id);

ALTER TABLE ONLY clockgrove.streams
    ADD CONSTRAINT streams_pkey PRIMARY KEY (tenant_id, timeline_id, stream_id);

ALTER TABLE ONLY clockgrove.streams
    ADD CONSTRAINT streams_tenant_id_world_id_timeline_id_partition_id_space_i_key UNIQUE (tenant_id, world_id, timeline_id, partition_id, space_id, stream_id);

CREATE INDEX command_receipts_fatal_idx ON clockgrove.command_receipts
  (tenant_id, (result #>> '{value,refusal,fatalScene}'), committed_at DESC, command_id)
  WHERE result #>> '{value,refusal,fatalScene}' IS NOT NULL;
CREATE INDEX command_receipts_answered_idx ON clockgrove.command_receipts USING btree (tenant_id, committed_at) WHERE ((status = 'rejected'::text) AND ((result -> 'projectionDelta'::text) ? 'answered'::text));

CREATE INDEX event_dispatches_pending_idx ON clockgrove.event_dispatches USING btree (channel, status, next_attempt_at);

CREATE INDEX event_dispatches_unconsumed_world_reactions ON clockgrove.event_dispatches USING btree (tenant_id, world_id, timeline_id, space_id, created_at) WHERE ((channel = 'world-reactions'::text) AND (consumed_at IS NULL));

CREATE INDEX events_actor_simulation_time_idx ON clockgrove.journal_events USING btree (tenant_id, timeline_id, actor_id, simulation_time) WHERE (actor_id IS NOT NULL);

CREATE INDEX events_append_lookup_idx ON clockgrove.journal_events USING btree (tenant_id, timeline_id, partition_id, journal_position);

CREATE INDEX events_birth_receipt_lookup ON clockgrove.journal_events USING btree (tenant_id, world_id, command_id) WHERE (event_type = ANY (ARRAY['WorldGenesisCreated'::text, 'WorldSeedCommandApplied'::text, 'WorldProjectionVerified'::text, 'WorldReady'::text]));

CREATE INDEX events_causation_idx ON clockgrove.journal_events USING btree (tenant_id, causation_id) WHERE (causation_id IS NOT NULL);

CREATE INDEX events_presence_idx ON clockgrove.journal_events (tenant_id,timeline_id,partition_id,(attribution->>'personaId'),partition_sequence DESC) WHERE event_type='VisitorTransition';

CREATE INDEX events_sources_said_idx ON clockgrove.journal_events USING btree (tenant_id, timeline_id, partition_id, principal_id, partition_sequence) WHERE ((event_type = 'VisitorSpeech'::text) AND (payload ? 'sources'::text));

CREATE INDEX events_mobility_idx ON clockgrove.journal_events (tenant_id,timeline_id,partition_id,(payload#>>'{action,objectId}'),partition_sequence DESC) WHERE event_type='visitor.mobility';

-- Each visitor command reads the partition's brought things (issue 1930).
CREATE INDEX events_brought_idx ON clockgrove.journal_events (tenant_id,timeline_id,partition_id,partition_sequence) WHERE event_type='visitor.brought';

-- The score several games between the same players carry, by its key, once the state no longer keeps it.
CREATE INDEX events_sealed_edits_idx ON clockgrove.journal_events
  (tenant_id, timeline_id, partition_id, partition_sequence)
  WHERE event_type = 'visitor.commons' AND
    (payload #>> '{fact,action}' = 'game-orders' OR
     (payload #>> '{fact,action}' = 'game-turn' AND payload #>> '{fact,turn,closed}' = 'everyone'));

CREATE INDEX events_game_table_idx ON clockgrove.journal_events (tenant_id, timeline_id, partition_id, (payload #>> '{fact,table,key}'), partition_sequence DESC)
  WHERE event_type = 'visitor.commons' AND payload #>> '{fact,table,key}' IS NOT NULL;

CREATE INDEX events_visitor_idx ON clockgrove.journal_events USING btree (tenant_id, timeline_id, partition_id, principal_id, partition_sequence) WHERE (event_type = 'VisitorTransition'::text);

-- When a player last arrived in a room, which every look asks. Their moves since then aren't read.
CREATE INDEX events_arrival_idx ON clockgrove.journal_events (tenant_id, timeline_id, partition_id, principal_id, partition_sequence)
  WHERE event_type = 'VisitorTransition' AND (payload->>'kind' = 'joined' OR payload->>'crossing' = 'arrives');

-- What a player asked to hear, or not to, which every look and act reads.
CREATE INDEX events_hearing_idx ON clockgrove.journal_events (tenant_id, timeline_id, partition_id, partition_sequence)
  WHERE event_type = 'visitor.hearing';

CREATE INDEX events_clock_policy_idx ON clockgrove.journal_events USING btree (tenant_id, timeline_id, partition_id, partition_sequence) WHERE (event_type = 'ClockPolicyChanged'::text);

-- What a world of many places takes from outside, which its first place hands to the others in order.
CREATE INDEX events_world_inputs_idx ON clockgrove.journal_events (tenant_id, timeline_id, partition_id, partition_sequence)
  WHERE event_type IN ('ClockPolicyChanged', 'weather.changed');

CREATE INDEX events_command_idx ON clockgrove.journal_events USING btree (tenant_id, command_id);

CREATE INDEX events_commit_order_idx ON clockgrove.journal_events USING btree (tenant_id, world_id, timeline_id, transaction_id, journal_position);

CREATE INDEX events_correlation_idx ON clockgrove.journal_events USING btree (tenant_id, correlation_id);

CREATE INDEX events_object_simulation_time_idx ON clockgrove.journal_events USING btree (tenant_id, timeline_id, object_id, simulation_time) WHERE (object_id IS NOT NULL);

CREATE INDEX events_partition_simulation_time_idx ON clockgrove.journal_events USING btree (tenant_id, timeline_id, partition_id, simulation_time, partition_sequence) WHERE (privacy_class = 'public_scene'::text);

CREATE INDEX events_privacy_idx ON clockgrove.journal_events USING btree (tenant_id, privacy_class, recorded_at);

CREATE INDEX events_recorded_at_idx ON clockgrove.journal_events USING btree (tenant_id, recorded_at);

CREATE INDEX events_rule_control_idx ON clockgrove.journal_events USING btree (tenant_id, world_id, timeline_id, (coalesce(payload->>'ruleId', '')), journal_position DESC) WHERE (event_type = 'RuleControlChanged'::text);

CREATE INDEX rule_firings_trigger_command_idx ON clockgrove.rule_firings USING btree (tenant_id, trigger_command_id, firing_id);

CREATE TRIGGER authority_decisions_immutable_rows BEFORE DELETE OR UPDATE ON clockgrove.authority_decisions FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER authority_decisions_immutable_truncate BEFORE TRUNCATE ON clockgrove.authority_decisions FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER command_receipts_guard_transition BEFORE DELETE OR UPDATE ON clockgrove.command_receipts FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_command_receipt();

CREATE TRIGGER command_receipts_immutable_request BEFORE UPDATE ON clockgrove.command_receipts FOR EACH ROW EXECUTE FUNCTION clockgrove.preserve_command_request();

CREATE TRIGGER command_receipts_immutable_truncate BEFORE TRUNCATE ON clockgrove.command_receipts FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER event_dispatches_consumption_guard BEFORE INSERT OR UPDATE ON clockgrove.event_dispatches FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_dispatch_consumption();

CREATE TRIGGER events_transaction_stamp BEFORE INSERT ON clockgrove.journal_events FOR EACH ROW EXECUTE FUNCTION clockgrove.stamp_event_transaction();

CREATE TRIGGER events_count_branches AFTER INSERT ON clockgrove.journal_events REFERENCING NEW TABLE AS inserted_events FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.count_branch_events();

CREATE TRIGGER fork_manifests_immutable_rows BEFORE DELETE OR UPDATE ON clockgrove.fork_manifests FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER fork_manifests_no_truncate BEFORE TRUNCATE ON clockgrove.fork_manifests FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

-- Branch retirement redacts selectors without starting the world deadline.
-- The following redaction trigger replaces command and entry after this guard.
CREATE TRIGGER inspector_accesses_immutable_rows BEFORE UPDATE ON clockgrove.inspector_accesses
FOR EACH ROW WHEN (OLD.expires_at IS NOT NULL
  OR NEW.space_id IS DISTINCT FROM '[redacted]'
  OR (NEW.expires_at IS NOT NULL AND NEW.expires_at <> statement_timestamp() + interval '90 days')
  OR (to_jsonb(OLD) - 'expires_at' - 'space_id') IS DISTINCT FROM (to_jsonb(NEW) - 'expires_at' - 'space_id'))
EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER inspector_accesses_immutable_truncate BEFORE TRUNCATE ON clockgrove.inspector_accesses FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER rule_firings_guard BEFORE UPDATE ON clockgrove.rule_firings FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.guard_rule_firing();

CREATE TRIGGER rule_firings_no_delete BEFORE DELETE ON clockgrove.rule_firings FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER rule_firings_no_truncate BEFORE TRUNCATE ON clockgrove.rule_firings FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER rule_pass_cursors_guard BEFORE UPDATE ON clockgrove.rule_pass_cursors FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.guard_rule_pass_cursor();

CREATE TRIGGER rule_pass_cursors_no_delete BEFORE DELETE ON clockgrove.rule_pass_cursors FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER rule_pass_cursors_no_truncate BEFORE TRUNCATE ON clockgrove.rule_pass_cursors FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER runtime_operator_actions_immutable_rows BEFORE UPDATE ON clockgrove.runtime_operator_actions FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER runtime_operator_actions_immutable_truncate BEFORE TRUNCATE ON clockgrove.runtime_operator_actions FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER timelines_branch_limit BEFORE INSERT OR UPDATE OF kind, state ON clockgrove.timelines FOR EACH ROW WHEN (((new.kind = 'branch'::text) AND (new.state <> 'archived'::text))) EXECUTE FUNCTION clockgrove.limit_branches();

CREATE CONSTRAINT TRIGGER timelines_fork_manifest_required AFTER INSERT ON clockgrove.timelines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (((new.kind = 'branch'::text) AND (new.parent_timeline_id IS NOT NULL))) EXECUTE FUNCTION clockgrove.require_fork_manifest();

CREATE TRIGGER timelines_guard_fork BEFORE INSERT OR UPDATE ON clockgrove.timelines FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_timeline_fork();

CREATE TRIGGER world_modes_no_delete BEFORE DELETE ON clockgrove.world_modes FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER world_modes_no_truncate BEFORE TRUNCATE ON clockgrove.world_modes FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

ALTER TABLE ONLY clockgrove.authority_decisions
    ADD CONSTRAINT authority_decisions_tenant_id_command_id_fkey FOREIGN KEY (tenant_id, command_id) REFERENCES clockgrove.command_receipts(tenant_id, command_id);

ALTER TABLE ONLY clockgrove.command_receipts
    ADD CONSTRAINT command_receipts_authority_decision_fkey FOREIGN KEY (tenant_id, authority_decision_id, command_id) REFERENCES clockgrove.authority_decisions(tenant_id, authority_decision_id, command_id);

ALTER TABLE ONLY clockgrove.command_receipts
    ADD CONSTRAINT command_receipts_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES clockgrove.tenants(tenant_id);

ALTER TABLE ONLY clockgrove.event_dispatches
    ADD CONSTRAINT event_dispatches_consumption_principal FOREIGN KEY (tenant_id, consumed_principal_id) REFERENCES clockgrove.tenant_principals(tenant_id, principal_id);

ALTER TABLE ONLY clockgrove.event_dispatches
    ADD CONSTRAINT event_dispatches_tenant_id_event_id_fkey FOREIGN KEY (tenant_id, event_id) REFERENCES clockgrove.journal_events(tenant_id, event_id);

ALTER TABLE ONLY clockgrove.event_dispatches
    ADD CONSTRAINT event_dispatches_tenant_id_world_id_timeline_id_partition__fkey FOREIGN KEY (tenant_id, world_id, timeline_id, partition_id, space_id) REFERENCES clockgrove.timeline_partitions(tenant_id, world_id, timeline_id, partition_id, space_id);

ALTER TABLE ONLY clockgrove.journal_events
    ADD CONSTRAINT events_tenant_id_world_id_timeline_id_partition_id_space_i_fkey FOREIGN KEY (tenant_id, world_id, timeline_id, partition_id, space_id, stream_id) REFERENCES clockgrove.streams(tenant_id, world_id, timeline_id, partition_id, space_id, stream_id);

ALTER TABLE ONLY clockgrove.fork_manifests
    ADD CONSTRAINT fork_manifests_tenant_id_authority_decision_id_command_id_fkey FOREIGN KEY (tenant_id, authority_decision_id, command_id) REFERENCES clockgrove.authority_decisions(tenant_id, authority_decision_id, command_id);

ALTER TABLE ONLY clockgrove.fork_manifests
    ADD CONSTRAINT fork_manifests_tenant_id_world_id_branch_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, branch_timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

ALTER TABLE ONLY clockgrove.fork_manifests
    ADD CONSTRAINT fork_manifests_tenant_id_world_id_parent_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, parent_timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

ALTER TABLE ONLY clockgrove.rule_firings
    ADD CONSTRAINT rule_firings_tenant_id_trigger_command_id_fkey FOREIGN KEY (tenant_id, trigger_command_id) REFERENCES clockgrove.command_receipts(tenant_id, command_id);

ALTER TABLE ONLY clockgrove.rule_firings
    ADD CONSTRAINT rule_firings_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

ALTER TABLE ONLY clockgrove.rule_pass_cursors
    ADD CONSTRAINT rule_pass_cursors_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

ALTER TABLE ONLY clockgrove.streams
    ADD CONSTRAINT streams_tenant_id_world_id_timeline_id_partition_id_space__fkey FOREIGN KEY (tenant_id, world_id, timeline_id, partition_id, space_id) REFERENCES clockgrove.timeline_partitions(tenant_id, world_id, timeline_id, partition_id, space_id);

ALTER TABLE clockgrove.command_receipts ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.event_dispatches ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.journal_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY fork_manifest_reader ON clockgrove.fork_manifests FOR SELECT USING (clockgrove.runtime_can_access(tenant_id, privacy_class));

CREATE POLICY fork_manifest_writer ON clockgrove.fork_manifests FOR INSERT WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (EXISTS ( SELECT 1
   FROM clockgrove.authority_decisions decision
  WHERE ((decision.tenant_id = fork_manifests.tenant_id) AND (decision.authority_decision_id = fork_manifests.authority_decision_id) AND (decision.command_id = fork_manifests.command_id) AND (decision.outcome = 'allow'::text) AND (decision.world_id = fork_manifests.world_id) AND (decision.timeline_id = fork_manifests.parent_timeline_id) AND clockgrove.fork_decision_allowed(decision.tenant_id,decision.world_id,decision.timeline_id,decision.inputs) AND (((decision.xmin)::text)::bigint = (((pg_current_xact_id())::text)::bigint % '4294967296'::bigint))))) AND (EXISTS ( SELECT 1
   FROM clockgrove.timelines branch
  WHERE ((branch.tenant_id = fork_manifests.tenant_id) AND (branch.world_id = fork_manifests.world_id) AND (branch.timeline_id = fork_manifests.branch_timeline_id) AND (branch.kind = 'branch'::text) AND (branch.state = 'active'::text) AND (branch.parent_timeline_id = fork_manifests.parent_timeline_id) AND (((branch.xmin)::text)::bigint = (((pg_current_xact_id())::text)::bigint % '4294967296'::bigint))))) AND (EXISTS ( SELECT 1
   FROM clockgrove.timelines parent
  WHERE ((parent.tenant_id = fork_manifests.tenant_id) AND (parent.world_id = fork_manifests.world_id) AND (parent.timeline_id = fork_manifests.parent_timeline_id) AND (parent.kind = 'live'::text))))));

ALTER TABLE clockgrove.fork_manifests ENABLE ROW LEVEL SECURITY;

CREATE POLICY rule_firing_reader ON clockgrove.rule_firings FOR SELECT USING (clockgrove.has_runtime_context(tenant_id));

CREATE POLICY rule_firing_settler ON clockgrove.rule_firings FOR UPDATE USING (clockgrove.has_runtime_context(tenant_id) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id))) WITH CHECK (clockgrove.has_runtime_context(tenant_id) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND ((disposition = ANY (ARRAY['pending'::text, 'suppressed'::text])) OR (EXISTS ( SELECT 1
   FROM clockgrove.command_receipts receipt
  WHERE ((receipt.tenant_id = rule_firings.tenant_id) AND (receipt.command_id = rule_firings.command_id) AND (receipt.status = CASE rule_firings.disposition WHEN 'committed'::text THEN 'committed'::text WHEN 'refused'::text THEN 'rejected'::text ELSE NULL::text END) AND ((receipt.target_address ->> 'worldId'::text) = rule_firings.world_id) AND ((receipt.target_address ->> 'timelineId'::text) = rule_firings.timeline_id))))));

CREATE POLICY rule_firing_writer ON clockgrove.rule_firings FOR INSERT WITH CHECK (clockgrove.has_runtime_context(tenant_id) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND (EXISTS ( SELECT 1
   FROM clockgrove.command_receipts receipt
  WHERE ((receipt.tenant_id = rule_firings.tenant_id) AND (receipt.command_id = rule_firings.trigger_command_id) AND (receipt.status = 'committed'::text) AND ((receipt.target_address ->> 'worldId'::text) = rule_firings.world_id) AND ((receipt.target_address ->> 'timelineId'::text) = rule_firings.timeline_id)))) AND ((disposition = ANY (ARRAY['pending'::text, 'suppressed'::text])) OR (EXISTS ( SELECT 1
   FROM clockgrove.command_receipts receipt
  WHERE ((receipt.tenant_id = rule_firings.tenant_id) AND (receipt.command_id = rule_firings.command_id) AND (receipt.status = CASE rule_firings.disposition WHEN 'committed'::text THEN 'committed'::text WHEN 'refused'::text THEN 'rejected'::text ELSE NULL::text END) AND ((receipt.target_address ->> 'worldId'::text) = rule_firings.world_id) AND ((receipt.target_address ->> 'timelineId'::text) = rule_firings.timeline_id))))));

ALTER TABLE clockgrove.rule_firings ENABLE ROW LEVEL SECURITY;

CREATE POLICY rule_pass_cursor_mover ON clockgrove.rule_pass_cursors FOR UPDATE USING ((clockgrove.has_runtime_context(tenant_id) AND (clockgrove.runtime_principal_id() = ('system:world:'::text || world_id)))) WITH CHECK ((clockgrove.has_runtime_context(tenant_id) AND (clockgrove.runtime_principal_id() = ('system:world:'::text || world_id))));

CREATE POLICY rule_pass_cursor_reader ON clockgrove.rule_pass_cursors FOR SELECT USING (clockgrove.has_runtime_context(tenant_id));

CREATE POLICY rule_pass_cursor_writer ON clockgrove.rule_pass_cursors FOR INSERT WITH CHECK ((clockgrove.has_runtime_context(tenant_id) AND (clockgrove.runtime_principal_id() = ('system:world:'::text || world_id))));

ALTER TABLE clockgrove.rule_pass_cursors ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.streams ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON clockgrove.command_receipts USING (clockgrove.has_runtime_context(tenant_id)) WITH CHECK (tenant_id = clockgrove.runtime_tenant_id() AND (SELECT clockgrove.has_runtime_context(clockgrove.runtime_tenant_id())));

-- Resolve the authorized tenant once per statement, including reads of a whole batch.
CREATE POLICY tenant_isolation ON clockgrove.streams
  USING (tenant_id = (SELECT CASE WHEN clockgrove.has_runtime_context(clockgrove.runtime_tenant_id())
    THEN clockgrove.runtime_tenant_id() END)) WITH CHECK (clockgrove.has_runtime_context(tenant_id));

CREATE POLICY tenant_privacy_isolation ON clockgrove.event_dispatches USING (clockgrove.runtime_can_access(tenant_id, privacy_class)) WITH CHECK (tenant_id = clockgrove.runtime_tenant_id() AND (SELECT clockgrove.has_runtime_context(clockgrove.runtime_tenant_id())) AND privacy_class = ANY ((SELECT clockgrove.runtime_privacy_classes())::text[]));

CREATE POLICY tenant_privacy_isolation ON clockgrove.journal_events USING (clockgrove.runtime_can_access(tenant_id, privacy_class)) WITH CHECK (tenant_id = clockgrove.runtime_tenant_id() AND (SELECT clockgrove.has_runtime_context(clockgrove.runtime_tenant_id())) AND privacy_class = ANY ((SELECT clockgrove.runtime_privacy_classes())::text[]));

REVOKE ALL ON FUNCTION clockgrove.append_command(p_request jsonb, p_failure_stage text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.append_command(p_request jsonb, p_failure_stage text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.save_ask(jsonb, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.save_ask(jsonb, jsonb) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.begin_command(p_command_bytes bytea, p_request jsonb, p_failure_stage text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.begin_command(p_command_bytes bytea, p_request jsonb, p_failure_stage text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.commit_place_batch(p_place jsonb, p_acts jsonb, p_writes jsonb, p_captures json, p_failure_stage text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.commit_place_batch(p_place jsonb, p_acts jsonb, p_writes jsonb, p_captures json, p_failure_stage text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.install_place_caller(p_caller jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.install_place_caller(p_caller jsonb) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.visitor_denial_known(p_denial text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.visitor_denial_known(p_denial text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.claim_dispatches(claim_channel text, claim_limit integer, claim_owner text, lease_ms integer) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.claim_dispatches(claim_channel text, claim_limit integer, claim_owner text, lease_ms integer) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.execute_journal(p_command_bytes bytea, p_request jsonb, p_failure_stage text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.execute_journal(p_command_bytes bytea, p_request jsonb, p_failure_stage text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.guard_command_receipt() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.count_branch_events() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_dispatch_consumption() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_rule_firing() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_rule_pass_cursor() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_timeline_fork() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.limit_branches() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.preserve_command_request() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.reject_journal_mutation() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.require_fork_manifest() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.settle_dispatch(settle_dispatch_id text, settle_attempt integer, settle_outcome text, settle_error_class text, retry_after_ms integer) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.settle_dispatch(settle_dispatch_id text, settle_attempt integer, settle_outcome text, settle_error_class text, retry_after_ms integer) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.stamp_event_transaction() FROM PUBLIC;

GRANT SELECT,INSERT,UPDATE ON TABLE clockgrove.command_receipts TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.event_dispatches TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.journal_events TO clockgrove_runtime;

GRANT SELECT,USAGE ON SEQUENCE clockgrove.events_journal_position_seq TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.fork_manifests TO clockgrove_runtime;

GRANT SELECT,INSERT,UPDATE ON TABLE clockgrove.rule_firings TO clockgrove_runtime;

GRANT SELECT,INSERT,UPDATE ON TABLE clockgrove.rule_pass_cursors TO clockgrove_runtime;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE clockgrove.streams TO clockgrove_runtime;

-- The space whose partition runs the place `s` is in, as the installed pack divides the world: the first
-- of its place, or `s` itself in a world of one place. NULL where no pack is installed.
CREATE FUNCTION clockgrove.home_of_space(t text, w text, s text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT coalesce((
      SELECT place.value #>> '{spaces,0}'
        FROM clockgrove_birth.pack_artifact_resources AS resource
        CROSS JOIN LATERAL (SELECT convert_from(resource.content, 'UTF8')::jsonb AS value) AS policy
        CROSS JOIN LATERAL jsonb_array_elements(CASE
          WHEN policy.value->>'type' = 'clockgrove.world-behavior-policy'
            THEN coalesce(policy.value #> '{policy,places}', '[]') ELSE '[]' END) AS place
       WHERE (resource.tenant_id, resource.pack_id, resource.pack_version) =
             (installed.tenant_id, installed.pack_id, installed.pack_version)
         AND resource.resource_kind = 'policies' AND place.value->'spaces' ? s), s)
    FROM clockgrove_birth.pack_installations AS installed
   WHERE t = clockgrove.runtime_tenant_id() AND installed.tenant_id = t AND installed.world_id = w
$$;
REVOKE ALL ON FUNCTION clockgrove.home_of_space(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.home_of_space(text,text,text) TO clockgrove_runtime;

-- Whether a membership of `room` admits to the partition named by `s`: `s` itself, or a room of the place it runs.
CREATE FUNCTION clockgrove.membership_reaches(t text, w text, room text, s text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT room = s OR clockgrove.home_of_space(t, w, room) = s
$$;
REVOKE ALL ON FUNCTION clockgrove.membership_reaches(text,text,text,text) FROM PUBLIC;

-- Lock the live membership even on a preview. The pinned facts cap both participants. With no sender,
-- a recipient is judged for an open physical command, or for the world's owner reading its listeners.
-- `s` is the space the partition is named by; a membership of any room of its place admits.
CREATE FUNCTION clockgrove.visitor_authorized(t text,w text,tl text,p text,s text,membership text,persona text, expected_roles text[] DEFAULT NULL, recipient_event text DEFAULT NULL, sender_grant text DEFAULT 'runtime:world-command')
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH route AS MATERIALIZED (
    SELECT coalesce(l.parent_timeline_id,tl) AS live_id, f.physical_members AS members,
      (head->>'headSequence')::bigint AS cut
    FROM clockgrove.timeline_partitions h
    JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
    LEFT JOIN clockgrove.fork_manifests f ON f.tenant_id=t AND f.world_id=w
      AND f.branch_timeline_id=tl AND f.parent_timeline_id=l.parent_timeline_id
    LEFT JOIN LATERAL jsonb_array_elements(f.manifest->'partitionHeads') head
      ON head->>'partitionId'=p AND head->>'spaceId'=s
    WHERE t=clockgrove.runtime_tenant_id() AND h.tenant_id=t AND h.world_id=w AND h.timeline_id=tl
      AND h.partition_id=p AND h.space_id=s AND l.state='active' AND clockgrove.world_is_ready(t,w)
      AND (l.kind='live' OR (l.kind='branch' AND l.retired_at IS NULL AND head IS NOT NULL))
  ), participants AS MATERIALIZED (
    SELECT clockgrove.runtime_principal_id() AS principal_id, membership AS membership_id,
      persona AS persona_id,true AS is_sender
    UNION ALL
    SELECT e.principal_id,e.attribution->>'worldMembershipId',e.attribution->>'personaId',false
      FROM route JOIN clockgrove.events e ON e.tenant_id=t AND e.world_id=w
       AND (e.timeline_id=tl OR (e.timeline_id=route.live_id AND e.partition_sequence<=route.cut))
       AND e.partition_id=p AND e.space_id=s AND e.event_id=recipient_event
       AND e.event_type='VisitorTransition' AND e.privacy_class='public_scene'
  ), candidates AS MATERIALIZED (
    SELECT a.is_sender,rights.privacy_ceiling
    FROM route CROSS JOIN participants a JOIN clockgrove.world_memberships m
      USING (principal_id,membership_id,persona_id)
    LEFT JOIN clockgrove_management.guest_claims c
      ON (c.tenant_id,c.world_id,c.guest_id)=(t,w,m.principal_id)
    JOIN clockgrove.world_memberships rights
      ON (rights.tenant_id,rights.world_id,rights.timeline_id,rights.space_id,rights.principal_id)
       = (t,w,route.live_id,m.space_id,coalesce(c.account_id,m.principal_id))
      AND clockgrove.membership_in_force(rights)
    CROSS JOIN LATERAL (SELECT route.members->m.space_id->m.principal_id AS facts, to_jsonb(expected_roles) AS roles_json,
      clockgrove.branch_membership_revoked(t,w,tl,m.space_id,m.principal_id) AS revoked,
      -- Taking one's own deleted thing out needs only the right to observe.
      CASE WHEN a.is_sender AND sender_grant='runtime:world-observe' THEN sender_grant
        ELSE 'runtime:world-command' END AS needed) pinned
    WHERE m.tenant_id=t AND m.world_id=w AND m.timeline_id=route.live_id
      AND clockgrove.membership_reaches(m.tenant_id,m.world_id,m.space_id,s)
      AND m.principal_id NOT LIKE 'system:%' AND clockgrove.membership_in_force(m)
      AND NOT ('actor'=ANY(m.roles)) AND pinned.needed=ANY(m.grants)
      AND NOT ('actor'=ANY(rights.roles)) AND pinned.needed=ANY(rights.grants)
      AND NOT EXISTS (SELECT FROM clockgrove_management.guest_claims claimed
        WHERE (claimed.tenant_id,claimed.world_id,claimed.account_id)=(t,w,m.principal_id))
      AND (NOT a.is_sender OR expected_roles IS NULL OR (rights.roles @> expected_roles AND rights.roles <@ expected_roles))
      AND (tl=route.live_id OR (
        facts->>'membership'=m.membership_id AND facts->>'persona'=m.persona_id
        AND facts->'grants' ? pinned.needed AND facts->'categories' ? 'public_scene'
        AND (NOT a.is_sender OR expected_roles IS NULL OR
          (facts->'roles' @> roles_json AND facts->'roles' <@ roles_json))
        AND NOT pinned.revoked))
    FOR SHARE OF m,rights
  ), valid AS (
    SELECT is_sender FROM candidates
    WHERE privacy_ceiling = jsonb_build_object(
        'version', 1, 'allowedCategories', privacy_ceiling->'allowedCategories')
      AND CASE WHEN jsonb_typeof(privacy_ceiling->'allowedCategories') = 'array' THEN (
        SELECT count(*) = count(DISTINCT value) FILTER (WHERE value IN (
          'public_scene', 'private_cognition', 'conversation', 'credential', 'operator_evidence'))
        FROM jsonb_array_elements_text(privacy_ceiling->'allowedCategories')
      ) ELSE false END
      AND privacy_ceiling->'allowedCategories' ? 'public_scene'
  )
  SELECT (EXISTS (SELECT 1 FROM valid WHERE is_sender)
    OR (membership IS NULL AND persona IS NULL AND recipient_event IS NOT NULL
      AND current_setting('app.world_step', true)=w
      AND current_setting('app.world_step_timeline', true)=tl)
    OR (membership IS NULL AND persona IS NULL AND recipient_event IS NOT NULL AND EXISTS (
      SELECT 1 FROM (SELECT nullif(current_setting('app.journal_command', true), '')::jsonb AS cmd) opened
      JOIN clockgrove.authority_decisions d ON d.tenant_id=t AND d.world_id=w AND d.timeline_id=tl
        AND d.command_id=cmd->>'commandId' AND d.authority_decision_id=cmd->>'authorityDecisionId'
      WHERE d.outcome='allow' AND cmd#>>'{route,partitionId}'=p AND cmd#>>'{route,spaceId}'=s
        AND d.inputs->>'principalId'=clockgrove.runtime_principal_id()
        AND cmd->>'basisRevision' IS NOT NULL
    )))
    AND (recipient_event IS NULL OR EXISTS (SELECT 1 FROM valid WHERE NOT is_sender))
$$;
REVOKE ALL ON FUNCTION clockgrove.visitor_authorized(text,text,text,text,text,text,text,text[],text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.visitor_authorized(text,text,text,text,text,text,text,text[],text,text) TO clockgrove_runtime;

-- The membership roles of the visitor whom `placed` last placed, while they may still visit: a thing may
-- be kept from a role, and whoever bears it with others is judged by their own (issue 2183). On a branch
-- they are those its cut captured. Answers only a world's step or a command's own check, and locks the
-- membership, as `visitor_authorized` does.
CREATE FUNCTION clockgrove.placed_visitor_roles(t text, w text, tl text, p text, s text, placed text) RETURNS text[]
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH visit AS MATERIALIZED (
    SELECT e.principal_id, e.attribution ->> 'worldMembershipId' AS membership_id, e.attribution ->> 'personaId' AS persona_id,
           coalesce(l.parent_timeline_id, tl) AS live_id, l.kind, f.physical_members AS members
      FROM clockgrove.timelines AS l
      JOIN clockgrove.events AS e ON e.tenant_id = t AND e.world_id = w AND e.partition_id = p AND e.space_id = s
       AND e.event_id = placed AND e.event_type = 'VisitorTransition'
       AND e.timeline_id IN (tl, l.parent_timeline_id)
      LEFT JOIN clockgrove.fork_manifests AS f ON f.tenant_id = t AND f.world_id = w
       AND f.branch_timeline_id = tl AND f.parent_timeline_id = l.parent_timeline_id
     WHERE t = clockgrove.runtime_tenant_id() AND (l.tenant_id, l.world_id, l.timeline_id) = (t, w, tl)
       AND clockgrove.visitor_authorized(t, w, tl, p, s, NULL, NULL, NULL, placed))
  SELECT CASE WHEN visit.kind = 'branch' THEN ARRAY(SELECT jsonb_array_elements_text(
      visit.members #> ARRAY[m.space_id, m.principal_id, 'roles'])) ELSE rights.roles END
    FROM visit
    JOIN clockgrove.world_memberships AS m
      ON (m.tenant_id, m.world_id, m.timeline_id, m.principal_id, m.membership_id, m.persona_id)
       = (t, w, visit.live_id, visit.principal_id, visit.membership_id, visit.persona_id)
     AND clockgrove.membership_reaches(m.tenant_id, m.world_id, m.space_id, s)
    LEFT JOIN clockgrove_management.guest_claims c
      ON (c.tenant_id,c.world_id,c.guest_id)=(t,w,m.principal_id)
    JOIN clockgrove.world_memberships rights
      ON (rights.tenant_id,rights.world_id,rights.timeline_id,rights.space_id,rights.principal_id)
       = (t,w,visit.live_id,m.space_id,coalesce(c.account_id,m.principal_id))
      AND clockgrove.membership_in_force(rights)
   WHERE clockgrove.membership_in_force(m)
   ORDER BY m.space_id COLLATE "C" LIMIT 1
$$;
REVOKE ALL ON FUNCTION clockgrove.placed_visitor_roles(text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.placed_visitor_roles(text,text,text,text,text,text) TO clockgrove_runtime;

-- The author acts from a current live membership. Preview membership grants no lifecycle authority.
CREATE FUNCTION clockgrove.archive_physical_branch(p_tenant text, p_world text, p_live_timeline text, p_branch text, p_space text, p_membership text)
RETURNS timestamptz LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  UPDATE clockgrove.timelines b SET state='archived'
   WHERE p_tenant=clockgrove.runtime_tenant_id() AND b.tenant_id=p_tenant AND b.world_id=p_world AND b.timeline_id=p_branch
     AND b.kind='branch' AND b.retired_at IS NULL AND b.parent_timeline_id=p_live_timeline AND EXISTS (
       SELECT 1 FROM clockgrove.world_memberships m WHERE m.tenant_id=p_tenant AND m.world_id=p_world
       AND m.timeline_id=p_live_timeline AND m.space_id=p_space AND m.principal_id=clockgrove.runtime_principal_id()
       AND m.membership_id=p_membership AND clockgrove.membership_in_force(m)
       AND 'runtime:world-author'=ANY(m.grants))
   RETURNING b.archived_at
$$;
REVOKE ALL ON FUNCTION clockgrove.archive_physical_branch(text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.archive_physical_branch(text,text,text,text,text,text) TO clockgrove_runtime;
REVOKE ALL ON FUNCTION clockgrove.retiring_physical_branch(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.retiring_physical_branch(text,text) TO clockgrove_runtime;

-- Rotate the bounded maintenance queue even if the subsequent world-authorized deletion fails.
CREATE FUNCTION clockgrove.due_physical_branch_retirement()
RETURNS TABLE(tenant_id text, world_id text, timeline_id text, principal_id text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH due AS (
    SELECT b.tenant_id,b.world_id,b.timeline_id,p.principal_id
      FROM clockgrove.timelines b
      JOIN clockgrove.tenant_principals p ON p.tenant_id=b.tenant_id AND p.system_world_id=b.world_id
     WHERE b.kind='branch' AND b.state='archived' AND b.retired_at IS NULL AND b.archived_at <= statement_timestamp() - interval '7 days'
     ORDER BY coalesce(b.retirement_attempted_at,b.archived_at),b.tenant_id,b.world_id,b.timeline_id
     LIMIT 1 FOR UPDATE OF b SKIP LOCKED
  )
  UPDATE clockgrove.timelines b SET retirement_attempted_at=statement_timestamp()
    FROM due WHERE (b.tenant_id,b.world_id,b.timeline_id)=(due.tenant_id,due.world_id,due.timeline_id)
    RETURNING due.tenant_id,due.world_id,due.timeline_id,due.principal_id
$$;
REVOKE ALL ON FUNCTION clockgrove.due_physical_branch_retirement() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.due_physical_branch_retirement() TO clockgrove_runtime;

-- Operator stop/resume commands are administered through live, without changing live physical history.
CREATE TABLE clockgrove.preview_activity_receipts (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  command_id text NOT NULL CHECK (octet_length(command_id) BETWEEN 1 AND 1024),
  live_timeline_id text NOT NULL,
  space_id text NOT NULL,
  principal_id text NOT NULL,
  branch_timeline_id text,
  stopped boolean NOT NULL,
  ordinal bigint GENERATED ALWAYS AS IDENTITY,
  PRIMARY KEY (tenant_id,world_id,command_id),
  FOREIGN KEY (tenant_id,world_id) REFERENCES clockgrove.worlds(tenant_id,world_id)
);
ALTER TABLE clockgrove.preview_activity_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.preview_activity_receipts FORCE ROW LEVEL SECURITY;
CREATE INDEX preview_activity_scope_order ON clockgrove.preview_activity_receipts
  (tenant_id,world_id,branch_timeline_id,ordinal DESC);

-- After any active submit transactions release the shared lock, the stop is recorded before the next submit.
CREATE FUNCTION clockgrove.set_preview_activity(t text,w text,tl text,s text,k text,b text,stop boolean)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE receipt clockgrove.preview_activity_receipts;
BEGIN
  IF NOT clockgrove.runtime_usage_reader(t,w,tl,s) OR NOT EXISTS (
    SELECT 1 FROM clockgrove.world_memberships m JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
     WHERE m.tenant_id=t AND m.world_id=w AND m.timeline_id=tl AND m.space_id=s
       AND m.principal_id=clockgrove.runtime_principal_id() AND clockgrove.membership_in_force(m)
       AND 'runtime:world-operate'=ANY(m.grants)
       AND m.privacy_ceiling->'allowedCategories' ? 'operator_evidence'
       AND l.kind='live' AND l.state='active'
  ) THEN RAISE EXCEPTION 'preview activity refused' USING ERRCODE='42501'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array('preview-activity',t,w)::text,0));
  SELECT * INTO receipt FROM clockgrove.preview_activity_receipts r
   WHERE r.tenant_id=t AND r.world_id=w AND r.command_id=k;
  IF FOUND THEN
    IF ROW(receipt.principal_id,receipt.live_timeline_id,receipt.space_id,receipt.branch_timeline_id,receipt.stopped)
       IS DISTINCT FROM ROW(clockgrove.runtime_principal_id(),tl,s,b,stop) THEN RETURN 'conflict'; END IF;
    RETURN 'replayed';
  END IF;
  IF b IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM clockgrove.timelines l WHERE l.tenant_id=t AND l.world_id=w AND l.timeline_id=b
       AND l.parent_timeline_id=tl AND l.kind='branch' AND l.state='active'
  ) THEN RETURN 'missing'; END IF;
  INSERT INTO clockgrove.preview_activity_receipts(tenant_id,world_id,command_id,live_timeline_id,space_id,principal_id,branch_timeline_id,stopped)
    VALUES(t,w,k,tl,s,clockgrove.runtime_principal_id(),b,stop);
  RETURN 'recorded';
END $$;
REVOKE ALL ON FUNCTION clockgrove.set_preview_activity(text,text,text,text,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.set_preview_activity(text,text,text,text,text,text,boolean) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.admit_preview_activity(t text,w text,b text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE timeline_kind text; parent_timeline text;
BEGIN
  IF clockgrove.has_runtime_context(t) IS DISTINCT FROM true THEN RETURN false; END IF;
  SELECT l.kind,l.parent_timeline_id INTO timeline_kind,parent_timeline FROM clockgrove.timelines l WHERE l.tenant_id=t AND l.world_id=w AND l.timeline_id=b;
  IF timeline_kind='live' THEN RETURN true; END IF;
  IF timeline_kind IS DISTINCT FROM 'branch' THEN RETURN false; END IF;
  -- Parentless journal branches predate physical fork membership. Their admitted tenant principal
  -- retains the existing journal authority; the world-wide stop still applies to them.
  IF parent_timeline IS NOT NULL AND clockgrove.runtime_principal_id() <> ('system:world:' || w) AND NOT EXISTS (
    SELECT 1 FROM clockgrove.world_memberships m WHERE m.tenant_id=t AND m.world_id=w
      AND m.principal_id=clockgrove.runtime_principal_id() AND clockgrove.membership_in_force(m)
  ) THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(jsonb_build_array('preview-activity',t,w)::text,0));
  RETURN NOT (coalesce((SELECT r.stopped FROM clockgrove.preview_activity_receipts r
    WHERE r.tenant_id=t AND r.world_id=w AND r.branch_timeline_id IS NULL ORDER BY r.ordinal DESC LIMIT 1),false)
   OR coalesce((SELECT r.stopped FROM clockgrove.preview_activity_receipts r
    WHERE r.tenant_id=t AND r.world_id=w AND r.branch_timeline_id=b ORDER BY r.ordinal DESC LIMIT 1),false));
END $$;
REVOKE ALL ON FUNCTION clockgrove.admit_preview_activity(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.admit_preview_activity(text,text,text) TO clockgrove_runtime;

-- What the database does with an event's content besides keeping it, by event type. `replayed`: rule replay
-- gives it. `perceived`: perception replay gives it too, for the rules that answer what a character perceives.
-- `recalled`: an actor's recall may quote it. The rows of each type are in a file of its own,
-- 03_journal_event_<type>.sql, so that two features that each add one touch no common file;
-- scripts/check-feature-lists.mjs holds them to the code's event types.
CREATE TABLE clockgrove.event_type_uses (
  event_type text NOT NULL,
  use text NOT NULL CHECK (use IN ('replayed', 'perceived', 'recalled')),
  PRIMARY KEY (use, event_type)
);
-- No policy: only the functions their owner runs read it.
ALTER TABLE clockgrove.event_type_uses ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.event_type_uses FORCE ROW LEVEL SECURITY;

-- Rule replay crosses private positions, never private content (issue 965 owner decision). Lighting a
-- thing or putting it out is a fact of the thing (issue 2170), so that crosses whole; what a visitor
-- found is theirs alone and stays a position.
CREATE FUNCTION clockgrove.rule_replay_positions(t text, w text, tl text, p text, first_sequence bigint, last_sequence bigint)
RETURNS TABLE(head text, entry jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF NOT clockgrove.has_runtime_context(t)
     OR clockgrove.runtime_principal_id() IS DISTINCT FROM ('system:world:' || w)
     OR NOT clockgrove.privacy_allows('public_scene')
     OR NOT EXISTS (SELECT FROM clockgrove.timeline_partitions x
       WHERE (x.tenant_id,x.world_id,x.timeline_id,x.partition_id)=(t,w,tl,p)) THEN
    RAISE EXCEPTION 'rule replay requires the scoped world system principal' USING ERRCODE = '42501';
  END IF;
  IF first_sequence < 1 OR last_sequence < first_sequence THEN
    RAISE EXCEPTION 'invalid rule replay range' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  SELECT x.head_sequence::text,
    CASE WHEN e.event_id IS NULL THEN NULL ELSE
      jsonb_build_object('partitionSequence',e.partition_sequence::text,'eventId',e.event_id,'type',e.event_type)
      || CASE WHEN (e.event_type = 'visitor.sense' AND e.payload->>'kind' = 'light-changed')
        OR e.privacy_class = 'public_scene' AND e.event_type IN (
          SELECT u.event_type FROM clockgrove.event_type_uses AS u WHERE u.use = 'replayed') THEN jsonb_build_object('physical',jsonb_build_object(
        'commandId',e.command_id,'payload',e.payload,'payloadHash',e.payload_hash,'schemaVersion',e.schema_version,
        'eventBytes',CASE WHEN convert_from(e.event_bytes,'UTF8')::jsonb->>'privacyClass' = e.privacy_class
          THEN convert_from(e.event_bytes,'UTF8') ELSE NULL END)) ELSE '{}'::jsonb END END
  FROM clockgrove.timeline_partitions x
  LEFT JOIN clockgrove.events e ON (e.tenant_id,e.world_id,e.timeline_id,e.partition_id)=(t,w,tl,p)
    AND e.partition_sequence >= first_sequence
    AND (last_sequence IS NULL OR e.partition_sequence <= last_sequence)
  WHERE (x.tenant_id,x.world_id,x.timeline_id,x.partition_id)=(t,w,tl,p)
  ORDER BY e.partition_sequence;
END
$$;
REVOKE ALL ON FUNCTION clockgrove.rule_replay_positions(text,text,text,text,bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.rule_replay_positions(text,text,text,text,bigint,bigint) TO clockgrove_runtime;

-- Rule replay's positions plus the public_scene words characters perceive: visitor media, a visitor's sounds
-- and close looks, and room speech (say, emote, a whisper to a character). A whisper to a persona stays a position (#1894), and
-- so does what a visitor found. Rules that answer a perception read this.
CREATE FUNCTION clockgrove.perception_replay_positions(t text, w text, tl text, p text, first_sequence bigint, last_sequence bigint)
RETURNS TABLE(head text, entry jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT r.position_head, CASE WHEN e.event_id IS NULL THEN r.position_entry
    ELSE r.position_entry || jsonb_build_object('physical',jsonb_build_object(
      'commandId',e.command_id,'payload',e.payload,'payloadHash',e.payload_hash,'schemaVersion',e.schema_version,
      'eventBytes',CASE WHEN convert_from(e.event_bytes,'UTF8')::jsonb->>'privacyClass' = 'public_scene'
        THEN convert_from(e.event_bytes,'UTF8') ELSE NULL END)) END
  FROM clockgrove.rule_replay_positions(t, w, tl, p, first_sequence, last_sequence)
    WITH ORDINALITY AS r(position_head, position_entry, position_order)
  LEFT JOIN clockgrove.events e ON (e.tenant_id,e.world_id,e.timeline_id,e.partition_id)=(t,w,tl,p)
    AND e.event_id = r.position_entry->>'eventId' AND e.privacy_class = 'public_scene'
    AND e.event_type IN (SELECT u.event_type FROM clockgrove.event_type_uses AS u WHERE u.use = 'perceived')
    AND (e.event_type <> 'VisitorSpeech' OR e.payload->>'recipientPersonaId' IS NULL)
  ORDER BY r.position_order
$$;
REVOKE ALL ON FUNCTION clockgrove.perception_replay_positions(text,text,text,text,bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.perception_replay_positions(text,text,text,text,bigint,bigint) TO clockgrove_runtime;

-- Recovery alone also reads what a visitor found (issue 2170) and holds unseen (issue 2184): parts of
-- the state it compares by hash.
CREATE FUNCTION clockgrove.recovery_replay_positions(t text, w text, tl text, p text, first_sequence bigint, last_sequence bigint)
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
      OR e.event_type = 'visitor.hearing' AND e.payload ? 'observers'
      OR e.event_type = 'visitor.sense' AND e.payload->>'kind' IN ('discovered','light-seen'))
  ORDER BY r.position_order
$$;
REVOKE ALL ON FUNCTION clockgrove.recovery_replay_positions(text,text,text,text,bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.recovery_replay_positions(text,text,text,text,bigint,bigint) TO clockgrove_runtime;
