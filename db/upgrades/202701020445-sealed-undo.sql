ALTER TABLE clockgrove.command_receipts ADD COLUMN sealed_undo text CHECK (command_sealed OR sealed_undo IS NULL);

CREATE OR REPLACE FUNCTION clockgrove.begin_command(p_command_bytes bytea, p_request jsonb, p_failure_stage text DEFAULT NULL::text) RETURNS jsonb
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

CREATE OR REPLACE FUNCTION clockgrove.preserve_command_request() RETURNS trigger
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

CREATE OR REPLACE FUNCTION clockgrove.act_of_turn(turn clockgrove.conversation_turn_fibers) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT coalesce((SELECT said.command_id FROM clockgrove.command_receipts said
      JOIN clockgrove.authority_decisions d ON (d.tenant_id, d.authority_decision_id) = (said.tenant_id, said.authority_decision_id)
      CROSS JOIN LATERAL (SELECT CASE WHEN NOT said.command_sealed THEN convert_from(said.command_bytes, 'UTF8') END AS words) AS sent
     WHERE turn.message_id LIKE 'guest-talk:%'
       AND (said.tenant_id, said.command_id, said.status) = (turn.tenant_id, turn.message_id || ':said', 'committed')
       AND (d.world_id, d.timeline_id, d.inputs ->> 'principalId', d.attribution ->> 'personaId')
         = (turn.world_id, turn.timeline_id, turn.principal_id, turn.persona_id)
       -- The bytes are canonical JSON, where a quotation mark of anyone's own words is escaped.
       AND (said.sealed_undo = 'talk:' || encode(sha256(convert_to(said.command_id || to_jsonb(turn.actor_id)::text, 'UTF8')), 'hex')
         OR strpos(sent.words, '["type",["string","visitor.say"]]') > 0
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

CREATE OR REPLACE FUNCTION clockgrove.mark_undo_point() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  line clockgrove.undo_lines;
  said text;
  category text;
  who text;
  persona text;
  acted text;
  begun text;
  acts integer;
  sealed boolean;
BEGIN
  SELECT * INTO line FROM clockgrove.undo_lines l WHERE (l.tenant_id, l.timeline_id) = (NEW.tenant_id, NEW.timeline_id);
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF TG_TABLE_NAME = 'authority_decisions' THEN
    -- The bytes are canonical JSON, where a quotation mark of anyone's own words is escaped.
    SELECT CASE WHEN NOT r.command_sealed THEN convert_from(r.command_bytes, 'UTF8') END, r.sealed_undo
      INTO said, category FROM clockgrove.command_receipts r
     WHERE (r.tenant_id, r.command_id) = (NEW.tenant_id, NEW.command_id) AND r.status <> 'rejected';
    who := NEW.inputs ->> 'principalId';
    persona := NEW.attribution ->> 'personaId';
    acted := NEW.command_id;
    -- Only the runtime sends a `visitor.answer`: the character's words back to those the Talk began with.
    IF category = 'answer' OR said ~ '\["type",\["string","visitor\.answer"\]\]' THEN
      -- `guest-talk:` and a SHA-256 name the Talk.
      begun := CASE WHEN acted ~ '^guest-talk:[0-9a-f]{64}:answer-[0-9]+$' THEN left(acted, 75) || ':said' END;
    END IF;
    IF NEW.outcome <> 'allow' OR (said IS NULL AND category IS NULL) OR category = 'skip' OR NEW.command_id LIKE 'trusted:%'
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
  sealed := coalesce(category = 'secret', said ~ '\["kind",\["string","game-(orders|choose|withdraw)"\]\]', false);
  INSERT INTO clockgrove.undo_points (tenant_id, world_id, timeline_id, principal_id, persona_id, command_id, entry, secret, xid, seen)
    VALUES (line.tenant_id, line.world_id, line.timeline_id, who, persona, acted,
      coalesce(category = 'entry', said ~ '\["type",\["string","visitor\.(join|leave)"\]\]', false),
      sealed, pg_current_xact_id(), pg_current_snapshot());
  -- A secret submission must never trigger trimming, even before its event exists.
  IF sealed THEN RETURN NULL; END IF;
  -- While pinned, another act cannot advance the trim boundary. Avoid scanning the pinned history.
  IF EXISTS (SELECT FROM clockgrove.undo_points p WHERE (p.tenant_id, p.timeline_id) = (line.tenant_id, line.timeline_id) AND p.saved)
    THEN RETURN NULL; END IF;
  SELECT count(*) INTO acts FROM clockgrove.undo_points p WHERE (p.tenant_id, p.timeline_id) = (line.tenant_id, line.timeline_id) AND NOT p.entry AND NOT p.saved AND p.pending_round IS NULL;
  -- A hundred acts back, twice what issue 2172 asks for; trimmed a few at a time.
  IF acts = 1 OR acts > 110 THEN PERFORM clockgrove.trim_undo(line.tenant_id, line.timeline_id, 100); END IF;
  RETURN NULL;
END $$;
