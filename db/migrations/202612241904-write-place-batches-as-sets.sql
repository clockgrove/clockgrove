-- One batch of a place owner's acts is written as sets, and its state once (issue 1968).
-- The batch takes its acts in a new form, so an owner that still sends the old one finds no function
-- and runs each act alone until its new code is out.
DROP FUNCTION clockgrove.commit_place_batch(jsonb, jsonb, text);

CREATE FUNCTION clockgrove.visitor_denial_known(p_denial text) RETURNS boolean
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
  SELECT p_denial = ANY (ARRAY['entry-denied','not-joined','policy-denied','unavailable','anchored','space-only',
    'invalid-input','invalid-crossing','wrong-placement','not-held','inaccessible','full','gift-refused','absent','group','unknown-target',
    'unknown-use','same-object','tool-unreachable','target-unreachable','tool-unsupported','target-unsupported',
    'missing-physics','unusable','already-opened','too-dark','not-light','state-condition',
    'not-media','unplayable','no-player',
    'too-much','does-not-fit','too-laden','too-wide','no-footing','too-heavy-for-way','out-of-reach','unsteady'])
$$;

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

CREATE FUNCTION clockgrove.commit_place_batch(p_place jsonb, p_acts jsonb, p_writes jsonb, p_captures json, p_failure_stage text DEFAULT NULL::text) RETURNS jsonb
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
    -- What a visitor sensed or heard is private evidence, appended under that ceiling alone.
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
             FILTER (WHERE draft->>'type' NOT IN ('visitor.sense', 'visitor.hearing')) AS visible,
           array_agg(draft->>'eventId' ORDER BY k) AS ids
      FROM built GROUP BY n
  ), decided AS MATERIALIZED (
    SELECT act.*, coalesce(gathered.ids, '{}') AS ids,
      jsonb_build_object('receiptVersion', 2, 'value', item->'stableResult',
        'events', coalesce(CASE WHEN visits THEN gathered.visible ELSE gathered.events END, '[]'::jsonb),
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
    INSERT INTO clockgrove.decision_utility_inputs
      (tenant_id, timeline_id, partition_id, command_id, draft_index, principal_id,
       authority_decision_id, document, input_hash)
    SELECT v_tenant, v_timeline, v_partition, item.command_id, item.draft_index,
           clockgrove.runtime_principal_id(), item.decision_id, item.document, item.hash
      FROM json_to_recordset(p_captures) AS item(by integer, command_id text,
           decision_id text, draft_index integer, document json, hash text)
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

REVOKE ALL ON FUNCTION clockgrove.commit_place_batch(p_place jsonb, p_acts jsonb, p_writes jsonb, p_captures json, p_failure_stage text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.commit_place_batch(p_place jsonb, p_acts jsonb, p_writes jsonb, p_captures json, p_failure_stage text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.install_place_caller(p_caller jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.install_place_caller(p_caller jsonb) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.visitor_denial_known(p_denial text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.visitor_denial_known(p_denial text) TO clockgrove_runtime;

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
    CASE WHEN v_visitor_decision IS NULL THEN committed_events ELSE (
      SELECT coalesce(jsonb_agg(event ORDER BY ordinal), '[]'::jsonb)
        FROM jsonb_array_elements(committed_events) WITH ORDINALITY AS visible(event, ordinal)
       WHERE event->>'type' NOT IN ('visitor.sense','visitor.hearing')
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

CREATE OR REPLACE FUNCTION clockgrove.begin_command(p_command_bytes bytea, p_request jsonb, p_failure_stage text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_tenant text := clockgrove.runtime_tenant_id();
  v_command_id text := p_request->>'commandId';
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

  -- Create/wait for and lock the receipt; compare exact bytes. A decided command returns its stored
  -- outcome without recording another decision.
  INSERT INTO clockgrove.command_receipts (
    tenant_id, command_id, request_hash, command_bytes, target_address, status, provenance,
    attribution, action_id, correlation_id, causation_id, expected, routed_space_id
  ) VALUES (
    v_tenant, v_command_id, v_request_hash, p_command_bytes, p_request->'target', 'pending',
    'attributed', v_attribution, v_attribution->>'causalRootActionId',
    p_request->>'correlationId', p_request->>'causationId', p_request->'expected', v_primary_space
  ) ON CONFLICT ON CONSTRAINT command_receipts_pkey DO NOTHING;
  SELECT * INTO STRICT stored_receipt
    FROM clockgrove.command_receipts AS receipt
   WHERE receipt.tenant_id = v_tenant AND receipt.command_id = v_command_id
   FOR UPDATE;
  IF stored_receipt.command_bytes IS DISTINCT FROM p_command_bytes
     OR stored_receipt.request_hash IS DISTINCT FROM v_request_hash THEN
    RAISE EXCEPTION 'command ID reused with different bytes' USING ERRCODE = 'CG001';
  END IF;
  IF stored_receipt.status IN ('committed', 'rejected') THEN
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
    IF stored_receipt.utility_answer IS NULL THEN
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
    IF stored_receipt.referee_answer IS NULL THEN
      RAISE EXCEPTION 'referee dispatch pending' USING ERRCODE = '55P03';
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

  -- The destination policy depends on the visitor anchor read under the partition lock.
  -- A utility claim committed the original authority decision before inference.
  IF stored_receipt.utility_dispatch IS NULL AND (NOT v_visitor OR v_outcome = 'deny') THEN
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
    rejected_result := jsonb_build_object(
      'receiptVersion', 2, 'value', p_request->'stableResult', 'events', '[]'::jsonb,
      'projectionDelta', p_request->'projectionDelta', 'outcome', 'rejected'
    );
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
  IF stored_receipt.referee_dispatch IS NULL AND p_request#>'{expected,partitionRevision}' IS NOT NULL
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
    'referee', CASE WHEN stored_receipt.referee_dispatch IS NOT NULL THEN
      jsonb_build_object('prepared', stored_receipt.referee_dispatch->'prepared', 'answer', stored_receipt.referee_answer)
    END);
END;
$$;

-- The privacy classes `privacy_allows` allows, for a check that asks once a statement.
CREATE FUNCTION clockgrove.runtime_privacy_classes() RETURNS text[]
    LANGUAGE sql STABLE PARALLEL SAFE
    AS $$
  SELECT array_agg(category) FROM unnest(ARRAY['public_scene', 'private_cognition', 'conversation',
    'credential', 'operator_evidence']) AS category WHERE clockgrove.privacy_allows(category)
$$;
GRANT ALL ON FUNCTION clockgrove.runtime_privacy_classes() TO clockgrove_runtime;

-- What an insert must satisfy is the same for every row of a statement but for the row's own tenant and
-- class, so these checks ask for it once a statement. What a caller may read or write does not change.
ALTER POLICY tenant_isolation ON clockgrove.authority_decisions
  WITH CHECK (tenant_id = clockgrove.runtime_tenant_id() AND (SELECT clockgrove.has_runtime_context(clockgrove.runtime_tenant_id())));
ALTER POLICY tenant_isolation ON clockgrove.command_receipts
  WITH CHECK (tenant_id = clockgrove.runtime_tenant_id() AND (SELECT clockgrove.has_runtime_context(clockgrove.runtime_tenant_id())));
ALTER POLICY tenant_privacy_isolation ON clockgrove.event_dispatches
  WITH CHECK (tenant_id = clockgrove.runtime_tenant_id() AND (SELECT clockgrove.has_runtime_context(clockgrove.runtime_tenant_id())) AND privacy_class = ANY ((SELECT clockgrove.runtime_privacy_classes())::text[]));
ALTER POLICY tenant_privacy_isolation ON clockgrove.events
  WITH CHECK (tenant_id = clockgrove.runtime_tenant_id() AND (SELECT clockgrove.has_runtime_context(clockgrove.runtime_tenant_id())) AND privacy_class = ANY ((SELECT clockgrove.runtime_privacy_classes())::text[]));
ALTER POLICY tenant_isolation ON clockgrove.partition_schedules
  WITH CHECK (tenant_id = clockgrove.runtime_tenant_id() AND (SELECT clockgrove.has_runtime_context(clockgrove.runtime_tenant_id())));
ALTER POLICY tenant_isolation ON clockgrove.partition_states
  WITH CHECK (tenant_id = clockgrove.runtime_tenant_id() AND (SELECT clockgrove.has_runtime_context(clockgrove.runtime_tenant_id())));
ALTER POLICY tenant_isolation ON clockgrove.partition_state_rows
  WITH CHECK (tenant_id = clockgrove.runtime_tenant_id() AND (SELECT clockgrove.has_runtime_context(clockgrove.runtime_tenant_id())));
ALTER POLICY decision_utility_inputs_writer ON clockgrove.decision_utility_inputs WITH CHECK
 (tenant_id = clockgrove.runtime_tenant_id() AND (SELECT clockgrove.runtime_can_access(clockgrove.runtime_tenant_id(),'private_cognition'))
  AND principal_id=clockgrove.runtime_principal_id()
  AND EXISTS (SELECT 1 FROM clockgrove.authority_decisions a
    WHERE (a.tenant_id,a.command_id,a.authority_decision_id,a.timeline_id) =
      (decision_utility_inputs.tenant_id,decision_utility_inputs.command_id,decision_utility_inputs.authority_decision_id,decision_utility_inputs.timeline_id)
    AND a.outcome='allow' AND a.xmin::text::bigint=pg_current_xact_id()::text::bigint % 4294967296));
ALTER POLICY decision_cognition_reads_writer ON clockgrove.decision_cognition_reads WITH CHECK ((tenant_id = clockgrove.runtime_tenant_id() AND (SELECT clockgrove.has_runtime_context(clockgrove.runtime_tenant_id())) AND privacy_class = ANY ((SELECT clockgrove.runtime_privacy_classes())::text[]) AND (principal_id = clockgrove.runtime_principal_id()) AND (EXISTS ( SELECT 1
   FROM clockgrove.authority_decisions decision
  WHERE ((decision.tenant_id = decision_cognition_reads.tenant_id) AND (decision.authority_decision_id = decision_cognition_reads.authority_decision_id) AND (decision.command_id = decision_cognition_reads.command_id) AND (decision.outcome = 'allow'::text) AND (decision.timeline_id = decision_cognition_reads.timeline_id) AND (((decision.xmin)::text)::bigint = (((pg_current_xact_id())::text)::bigint % '4294967296'::bigint)))))));

-- A batch retires expired schedule rows for each of its acts that completed one, as each would alone.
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

REVOKE ALL ON FUNCTION clockgrove.retire_expired_schedules(p_tenant text, p_timeline text, p_partition text, p_commands integer) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.retire_expired_schedules(p_tenant text, p_timeline text, p_partition text, p_commands integer) TO clockgrove_runtime;

CREATE OR REPLACE FUNCTION clockgrove.retire_done_schedules() RETURNS trigger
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
