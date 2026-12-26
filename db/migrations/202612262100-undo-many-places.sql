-- An undo takes a whole world of many places back (issue 2451).
INSERT INTO clockgrove.event_type_uses (event_type, use) VALUES ('ClockPolicyChanged', 'replayed');

CREATE FUNCTION clockgrove.lost_its_answer(t text, event text) RETURNS boolean
LANGUAGE sql STABLE SET search_path TO pg_catalog AS $$
  SELECT EXISTS (SELECT FROM clockgrove.events one
      JOIN clockgrove.events sent ON (sent.tenant_id, sent.command_id) = (one.tenant_id, one.command_id)
       AND sent.event_type IN ('place.departed', 'place.refused', 'ClockPolicyChanged', 'weather.changed')
      JOIN clockgrove.journal_events answer ON (answer.tenant_id, answer.causation_id) = (sent.tenant_id, sent.event_id)
       AND answer.partition_id <> sent.partition_id
     WHERE (one.tenant_id, one.event_id) = (t, event)
       AND NOT EXISTS (SELECT FROM clockgrove.events given WHERE (given.tenant_id, given.causation_id, given.partition_id)
         = (sent.tenant_id, sent.event_id, answer.partition_id)))
$$;
REVOKE ALL ON FUNCTION clockgrove.lost_its_answer(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.lost_its_answer(text,text) TO clockgrove_runtime;

CREATE OR REPLACE FUNCTION clockgrove.lock_undo_line(t text, tl text, said bytea) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  key bigint := hashtextextended('undo/' || t || '/' || tl, 2172);
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE
    OR NOT EXISTS (SELECT FROM clockgrove.undo_lines l WHERE (l.tenant_id, l.timeline_id) = (t, tl)) THEN RETURN NULL; END IF;
  IF convert_from(said, 'UTF8') NOT LIKE '%["action",["record",[["kind",["string","undo%' THEN
    PERFORM pg_advisory_xact_lock_shared(key);
  ELSE
    PERFORM pg_advisory_xact_lock(key);
  END IF;
  RETURN (SELECT l.line FROM clockgrove.undo_lines l WHERE (l.tenant_id, l.timeline_id) = (t, tl));
END $$;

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
  v_line bigint;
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

CREATE OR REPLACE FUNCTION clockgrove.guard_dispatch_consumption() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'INSERT' AND NEW.consumed_at IS NOT NULL THEN
    RAISE EXCEPTION 'consumption requires canonical verification' USING ERRCODE = '42501';
  END IF;
  -- Only an undo sends again, and only what another place's answer was taken back to.
  IF TG_OP = 'UPDATE' AND OLD.consumed_at IS NOT NULL AND
     (NEW.consumed_at IS DISTINCT FROM OLD.consumed_at OR
      NEW.consumed_principal_id IS DISTINCT FROM OLD.consumed_principal_id) AND
     NOT (NEW.consumed_at IS NULL AND clockgrove.taking_back()
       AND clockgrove.lost_its_answer(OLD.tenant_id, OLD.event_id)) THEN
    RAISE EXCEPTION 'consumption disposition is immutable' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

-- Undo's functions are edited as they are, whatever they say besides.
DO $edit$
DECLARE
  one record;
  body text;
BEGIN
  FOR one IN SELECT * FROM (VALUES
      ('clockgrove.take_back(jsonb,boolean)'::regprocedure,
$was$  -- A turn still being answered has not touched its conversation yet, which is reached into all the same.
$was$,
$new$  -- What another place answered since, though it was sent before, is on its way again.
  UPDATE clockgrove.event_dispatches d SET status = 'pending', lease_owner = NULL, settled_at = NULL,
      next_attempt_at = statement_timestamp(), consumed_at = NULL, consumed_principal_id = NULL
   WHERE d.tenant_id = t AND d.dispatch_id IN (SELECT sent.command_id || ':dispatch:world-reactions'
       FROM clockgrove.journal_events e JOIN clockgrove.taken_back gone USING (tenant_id, timeline_id, partition_id)
       JOIN clockgrove.events sent ON (sent.tenant_id, sent.event_id) = (e.tenant_id, e.causation_id)
      WHERE e.tenant_id = t AND e.world_id = line.world_id AND e.timeline_id = tl AND sent.partition_id <> e.partition_id
        AND e.transaction_id >= pg_snapshot_xmin(point.seen)
        AND (e.transaction_id = point.xid OR NOT pg_visible_in_snapshot(e.transaction_id, point.seen))
        AND e.partition_sequence > gone.after_sequence AND e.partition_sequence <= gone.through_sequence)
     AND clockgrove.lost_its_answer(d.tenant_id, d.event_id);

  -- A turn still being answered has not touched its conversation yet, which is reached into all the same.
$new$),
      ('clockgrove.take_back(jsonb,boolean)'::regprocedure,
$was$    facts := facts || (SELECT coalesce(jsonb_agg(e.payload -> 'fact' ORDER BY e.partition_sequence), '[]') FROM clockgrove.events e
      WHERE (e.tenant_id, e.timeline_id, e.partition_id) = (t, tl, held.partition_id) AND e.partition_sequence > held.after
        AND e.event_type = 'visitor.commons' AND e.payload #>> '{fact,action}' IN ('game-start', 'game-points', 'undone'));
$was$,
$new$    -- Each place numbers its games by itself, and only the asker's has players' points.
    IF held.partition_id = part THEN
      facts := (SELECT coalesce(jsonb_agg(e.payload -> 'fact' ORDER BY e.partition_sequence), '[]') FROM clockgrove.events e
        WHERE (e.tenant_id, e.timeline_id, e.partition_id) = (t, tl, part) AND e.partition_sequence > held.after
          AND e.event_type = 'visitor.commons' AND e.payload #>> '{fact,action}' IN ('game-start', 'game-points', 'undone'));
    END IF;
$new$),
      ('clockgrove.take_back(jsonb,boolean)'::regprocedure,
$was$  -- A yes covers what had been done when it was said: whoever has acted since must say it again.
$was$,
$new$  -- What follows knows players in the asker's place alone: where they stand after, the points they keep, and
  -- the acts that wait in the memory of the place's owner. So it stops at a player of any other place.
  IF EXISTS (SELECT FROM clockgrove.undo_images i WHERE (i.tenant_id, i.timeline_id, i.store) = (t, tl, 'partition_state_rows')
        AND i.row_key ->> 'collection' = 'visitor' AND i.row_key ->> 'partition_id' <> part
        AND (i.xid = point.xid OR NOT pg_visible_in_snapshot(i.xid, point.seen)))
    OR EXISTS (SELECT FROM clockgrove.events e WHERE (e.tenant_id, e.timeline_id, e.event_type) = (t, tl, 'visitor.commons')
        AND e.partition_id <> part AND e.payload #>> '{fact,action}' IN ('game-points', 'undone') AND e.transaction_id >= pg_snapshot_xmin(point.seen)
        AND (e.transaction_id = point.xid OR NOT pg_visible_in_snapshot(e.transaction_id, point.seen)))
    OR EXISTS (SELECT FROM clockgrove.waiting_acts w JOIN clockgrove.partition_states s USING (tenant_id, timeline_id, space_id)
        WHERE (w.tenant_id, w.timeline_id) = (t, tl) AND s.partition_id <> part AND w.settled_at IS NULL AND w.asked_at >= point.acted_at) THEN
    RETURN '{"refused": "other-place"}';
  END IF;
  -- A yes covers what had been done when it was said: whoever has acted since must say it again.
$new$),
      ('clockgrove.take_back(jsonb,boolean)'::regprocedure,
$was$  -- Refused before the lock below, which waits for every place that is writing: no place waits for another.
  IF clockgrove.undo_is_divided(t, tl) THEN
    RETURN jsonb_build_object('refused', CASE WHEN EXISTS (SELECT FROM clockgrove.undo_lines l
      WHERE (l.tenant_id, l.timeline_id) = (t, tl)) THEN 'many-places' ELSE 'not-private' END);
  END IF;
$was$,
$new$$new$),
      ('clockgrove.may_undo(text,text,boolean)'::regprocedure,
$was$     AND NOT clockgrove.undo_is_divided(clockgrove.runtime_tenant_id(), tl)
$was$,
$new$$new$)) AS edit(made, was, becomes) LOOP
    body := pg_get_functiondef(one.made);
    IF length(body) - length(replace(body, one.was, '')) <> length(one.was) THEN
      RAISE EXCEPTION '% has no one place for the change', one.made;
    END IF;
    EXECUTE replace(body, one.was, one.becomes);
  END LOOP;
END $edit$;
DROP FUNCTION clockgrove.undo_is_divided(text,text);
