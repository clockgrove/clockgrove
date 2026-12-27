CREATE FUNCTION clockgrove.read_fork_cut(p_tenant text, p_world text, p_timeline text, p_kernel_events text[])
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path TO 'pg_catalog', 'clockgrove' AS $$
DECLARE
  v_cut jsonb;
  v_partitions jsonb;
BEGIN
  -- Heads are the partitions holding state; a route-only partition has nothing to fork.
  SELECT jsonb_build_object(
    'heads', (SELECT coalesce(jsonb_agg(jsonb_build_object('partitionId', head.partition_id,
        'spaceId', head.space_id, 'headSequence', head.head_sequence::text,
        'routingEpoch', head.routing_epoch::text, 'stateRevision', state.revision::text,
        'simulationTime', state.simulation_time::text, 'stateHash', state.state_hash)
        ORDER BY head.partition_id), '[]')
       FROM clockgrove.timeline_partitions AS head
       JOIN clockgrove.partition_states AS state USING (tenant_id, world_id, timeline_id, partition_id)
      WHERE head.tenant_id = p_tenant AND head.world_id = p_world AND head.timeline_id = p_timeline),
    'cognitiveHeads', (SELECT coalesce(jsonb_agg(jsonb_build_object('actorId', actor_id,
        'actorSequence', actor_sequence::text, 'eventId', event_id, 'commandId', command_id)), '[]')
       FROM (SELECT DISTINCT ON (actor_id) actor_id, actor_sequence, event_id, command_id
               FROM clockgrove.cognitive_events
              WHERE tenant_id = p_tenant AND world_id = p_world AND timeline_id = p_timeline
              ORDER BY actor_id, actor_sequence DESC) AS head),
    'beliefs', (SELECT coalesce(jsonb_agg(jsonb_build_object('actorId', actor_id, 'beliefId', belief_id,
        'revision', revision::text)), '[]')
       FROM clockgrove.actor_beliefs WHERE tenant_id = p_tenant AND world_id = p_world AND timeline_id = p_timeline),
    'documentHeads', (SELECT coalesce(jsonb_agg(jsonb_build_object(
        'documentId', doc.document_id, 'version', doc.current_version)), '[]')
       FROM clockgrove.actor_documents doc
       JOIN clockgrove.actor_document_versions ver
         ON (ver.tenant_id,ver.document_id,ver.version)=(doc.tenant_id,doc.document_id,doc.current_version)
      WHERE doc.tenant_id=p_tenant AND doc.world_id=p_world AND doc.timeline_id=p_timeline
        AND doc.session_id IS NULL AND doc.kind <> 'field-guide'),
    'policyAdoptions', (SELECT coalesce(jsonb_agg(jsonb_build_object(
        'bindingId', binding.binding_id, 'retired', retirement.binding_id IS NOT NULL)), '[]')
       FROM clockgrove.actor_policy_bindings binding
       LEFT JOIN clockgrove.actor_policy_retirements retirement USING (tenant_id,binding_id)
      WHERE binding.tenant_id=p_tenant AND binding.world_id=p_world AND binding.timeline_id=p_timeline),
    'cursors', (SELECT coalesce(jsonb_agg(jsonb_build_object('partitionId', partition_id,
        'coveredSequence', covered_sequence::text)), '[]')
       FROM clockgrove.perception_cursors WHERE tenant_id = p_tenant AND world_id = p_world AND timeline_id = p_timeline),
    'ruleBaseline', jsonb_build_object(
      'controls', (SELECT coalesce(jsonb_agg(jsonb_build_object('ruleId', setting.rule_id,
            'enabled', setting.enabled) ORDER BY setting.rule_id), '[]')
        FROM (SELECT DISTINCT ON (coalesce(payload->>'ruleId','')) payload->>'ruleId' AS rule_id,
                (payload->>'enabled')::boolean AS enabled
              FROM clockgrove.events WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_timeline
                AND event_type='RuleControlChanged'
              ORDER BY coalesce(payload->>'ruleId',''), journal_position DESC) AS setting),
      'incomplete', (SELECT coalesce(jsonb_agg(head.partition_id ORDER BY head.partition_id),'[]')
        FROM clockgrove.timeline_partitions head
        LEFT JOIN clockgrove.rule_pass_cursors cursor USING (tenant_id, world_id, timeline_id, partition_id)
        WHERE head.tenant_id=p_tenant AND head.world_id=p_world AND head.timeline_id=p_timeline AND (
          cursor.carry ? 'held' OR EXISTS (SELECT 1 FROM clockgrove.rule_firings firing
            WHERE firing.tenant_id=p_tenant AND firing.world_id=p_world AND firing.timeline_id=p_timeline
              AND firing.partition_id=head.partition_id AND firing.disposition='pending')
          OR (EXISTS (SELECT 1 FROM clockgrove_birth.pack_installations install
              JOIN clockgrove_birth.pack_artifact_resources resource USING (tenant_id,pack_id,pack_version)
              WHERE install.tenant_id=p_tenant AND install.world_id=p_world AND resource.resource_kind='rules')
            AND EXISTS (SELECT 1 FROM clockgrove.events event
              WHERE event.tenant_id=p_tenant AND event.world_id=p_world AND event.timeline_id=p_timeline
                AND event.partition_id=head.partition_id AND event.partition_sequence > coalesce(cursor.covered_sequence,0)
                AND event.event_type=ANY(p_kernel_events))))),
      'carry', (SELECT coalesce(jsonb_object_agg(partition_id,
            jsonb_strip_nulls(jsonb_build_object('cooldowns', carry->'cooldowns','depth',carry->'depth'))), '{}')
        FROM clockgrove.rule_pass_cursors WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_timeline)),
    'scheduleOrigins', (SELECT coalesce(jsonb_object_agg(origin.partition_id, origin.items), '{}')
       FROM (SELECT partition_id, jsonb_agg(jsonb_build_object('scheduleId', schedule_id,
                    'idempotencyKey', idempotency_key, 'commandId', scheduled_by_command_id)) AS items
               FROM clockgrove.partition_schedules
              WHERE tenant_id = p_tenant AND world_id = p_world AND timeline_id = p_timeline AND status = 'pending'
              GROUP BY partition_id) AS origin),
    'pack', (SELECT jsonb_build_object('packId', pack_id, 'packVersion', pack_version,
        'contentHash', content_hash)
       FROM clockgrove_birth.pack_installations WHERE tenant_id = p_tenant AND world_id = p_world),
    'physicalMembershipHash', clockgrove.fork_member_hash(p_tenant,p_world,p_timeline),
    'snapshot', pg_current_snapshot()::text)
    INTO v_cut;
  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'cognition', (SELECT coalesce(jsonb_agg(to_jsonb(saved)), '[]') FROM (
        SELECT document_version, document, cognition_hash FROM clockgrove.partition_cognition
         WHERE tenant_id = p_tenant AND timeline_id = p_timeline
           AND partition_id = head.value->>'partitionId') AS saved),
      'schedules', (SELECT coalesce(jsonb_agg(to_jsonb(due) - ARRAY['sort_due', 'sort_priority', 'sort_tie']
                     ORDER BY due.sort_due, due.sort_priority, due.sort_tie), '[]') FROM (
        SELECT schedule_id, idempotency_key, owner_partition_id, due_at::text AS due_at,
               priority::text AS priority, tie_break_key, kind, payload_version, catch_up_class,
               supersedes, item, item_hash, schedule.due_at AS sort_due,
               schedule.priority AS sort_priority, schedule.tie_break_key AS sort_tie
          FROM clockgrove.partition_schedules AS schedule
         WHERE tenant_id = p_tenant AND timeline_id = p_timeline
           AND partition_id = head.value->>'partitionId' AND status = 'pending') AS due),
      'policy', (SELECT coalesce(jsonb_agg(to_jsonb(policy)), '[]') FROM (
        SELECT state.clock_policy, state.fork_clock_policy, birth.clock_policy AS genesis_clock_policy,
               state.simulation_time::text AS simulation_time,
               (SELECT event.payload FROM clockgrove.events AS event
                 WHERE event.tenant_id = state.tenant_id AND event.timeline_id = state.timeline_id
                   AND event.partition_id = state.partition_id AND event.event_type = 'ClockPolicyChanged'
                 ORDER BY event.partition_sequence DESC LIMIT 1) AS journal_clock_event
          FROM clockgrove.partition_states AS state
          LEFT JOIN clockgrove_birth.world_birth_states AS birth USING (tenant_id, world_id, timeline_id)
         WHERE state.tenant_id = p_tenant AND state.timeline_id = p_timeline
           AND state.partition_id = head.value->>'partitionId') AS policy))
      ORDER BY head.ord), '[]')
    INTO v_partitions
    FROM jsonb_array_elements(v_cut->'heads') WITH ORDINALITY AS head(value, ord);
  RETURN jsonb_build_object('cut', v_cut, 'partitions', v_partitions);
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.read_fork_cut(text,text,text,text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.read_fork_cut(text,text,text,text[]) TO clockgrove_runtime;

CREATE OR REPLACE FUNCTION clockgrove.fork_barrier(p_tenant text, p_world text, p_timeline text, p_kernel_events text[])
RETURNS jsonb LANGUAGE plpgsql SET search_path TO 'pg_catalog', 'clockgrove' AS $$
BEGIN
  PERFORM 1 FROM clockgrove.timeline_partitions
   WHERE tenant_id = p_tenant AND timeline_id = p_timeline
   ORDER BY tenant_id, timeline_id, partition_id FOR UPDATE;
  -- Through the owner: 0091 lets only the world's system principal lock (or move) a cursor.
  PERFORM clockgrove.lock_perception_cursors(p_tenant, p_timeline);
  RETURN clockgrove.read_fork_cut(p_tenant,p_world,p_timeline,p_kernel_events);
END;
$$;
-- One point per live transaction, including a transaction spanning more than one place.
-- The queue row and its contents commit together. No journal payloads, participants' sessions,
-- provider requests or deliveries are copied into it.
CREATE TABLE clockgrove.fork_points (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  xid xid8 NOT NULL,
  barrier jsonb,
  PRIMARY KEY (tenant_id, timeline_id, xid),
  FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines (tenant_id,world_id,timeline_id) ON DELETE CASCADE
);
ALTER TABLE clockgrove.fork_points ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.fork_points FORCE ROW LEVEL SECURITY;

CREATE FUNCTION clockgrove.queue_fork_point() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO clockgrove.fork_points(tenant_id, world_id, timeline_id, xid)
    SELECT tenant_id, world_id, timeline_id, transaction_id
      FROM appended JOIN clockgrove.timelines USING (tenant_id, world_id, timeline_id)
     WHERE kind = 'live'
     GROUP BY tenant_id, world_id, timeline_id, transaction_id
    ON CONFLICT (tenant_id, timeline_id, xid) DO NOTHING;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.queue_fork_point() FROM PUBLIC;
CREATE TRIGGER queue_fork_point AFTER INSERT ON clockgrove.journal_events
  REFERENCING NEW TABLE AS appended FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.queue_fork_point();

-- A single MVCC snapshot covers every place. Include this transaction's changes, even those
-- following its first event. The rule baseline is the last committed carry at this boundary:
-- later rule commands, like later perceptions, belong only to later points.
CREATE FUNCTION clockgrove.save_fork_point() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  UPDATE clockgrove.fork_points SET barrier =
    -- The snapshot includes active transactions even in unrelated databases. Reserve
    -- 256 characters for two bounds and ten full-width xid8s with separators so normal
    -- concurrency doesn't vary the write size. format's minimum width never truncates.
    jsonb_set(clockgrove.read_fork_cut(NEW.tenant_id, NEW.world_id, NEW.timeline_id,
      ARRAY(SELECT event_type FROM clockgrove.event_type_uses WHERE use = 'replayed')),
      '{cut,snapshot}', to_jsonb(format('%-256s', pg_current_snapshot())))
    || jsonb_build_object('states', (
      SELECT jsonb_object_agg(saved.partition_id, to_jsonb(saved)) FROM (
        SELECT s.tenant_id, s.world_id, s.timeline_id, s.partition_id, s.space_id, stream.stream_id,
          s.covered_head_sequence::text AS covered_partition_sequence,
          coalesce((SELECT e.stream_sequence FROM clockgrove.events e
            WHERE (e.tenant_id,e.timeline_id,e.partition_id,e.stream_id) =
              (s.tenant_id,s.timeline_id,s.partition_id,stream.stream_id)
              AND e.partition_sequence <= s.covered_head_sequence
            ORDER BY e.partition_sequence DESC LIMIT 1),0)::text AS covered_sequence,
          installation.content_hash, s.revision::text AS revision, s.simulation_time::text AS simulation_time,
          s.document_version, s.document,
          s.document_hash, s.state_hash, s.continuation IS NOT NULL AS continuation_open
        FROM clockgrove.partition_states s
        JOIN clockgrove.streams stream USING (tenant_id,world_id,timeline_id,partition_id,space_id)
        JOIN clockgrove_birth.pack_installations installation USING (tenant_id,world_id)
        WHERE (s.tenant_id,s.timeline_id) = (NEW.tenant_id,NEW.timeline_id)
      ) saved))
    WHERE (tenant_id,timeline_id,xid) = (NEW.tenant_id,NEW.timeline_id,NEW.xid);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.save_fork_point() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER save_fork_point AFTER INSERT ON clockgrove.fork_points
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION clockgrove.save_fork_point();

-- Physical collections dwarf the rest of a cut. Keep only the value before each write,
-- as for undo. An insertion masks everything that follows it with an absent value.
CREATE TABLE clockgrove.fork_row_changes (
  tenant_id text NOT NULL,
  timeline_id text NOT NULL,
  partition_id text NOT NULL,
  change_id bigint GENERATED ALWAYS AS IDENTITY,
  xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  collection text NOT NULL COLLATE pg_catalog."C",
  row_key text NOT NULL COLLATE pg_catalog."C",
  was jsonb,
  PRIMARY KEY (tenant_id,timeline_id,xid,change_id),
  FOREIGN KEY (tenant_id,timeline_id) REFERENCES clockgrove.timelines ON DELETE CASCADE
);
ALTER TABLE clockgrove.fork_row_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.fork_row_changes FORCE ROW LEVEL SECURITY;

CREATE FUNCTION clockgrove.keep_fork_row() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  r clockgrove.partition_state_rows := coalesce(OLD,NEW);
BEGIN
  IF TG_OP='DELETE' AND clockgrove.expiring_worlds(r.tenant_id) THEN RETURN NULL; END IF;
  IF EXISTS (SELECT FROM clockgrove.timelines l WHERE (l.tenant_id,l.timeline_id)=(r.tenant_id,r.timeline_id)
        AND l.kind='live') THEN
    INSERT INTO clockgrove.fork_row_changes(tenant_id,timeline_id,partition_id,collection,row_key,was)
      VALUES (r.tenant_id,r.timeline_id,r.partition_id,r.collection,r.row_key,OLD.value);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.keep_fork_row() FROM PUBLIC;
CREATE TRIGGER keep_fork_row AFTER INSERT OR UPDATE OR DELETE ON clockgrove.partition_state_rows
  FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.keep_fork_row();

-- For each key changed after the point its first before-image wins. All other keys still
-- hold their original value. The point transaction sees itself, unlike pg_visible_in_snapshot.
CREATE FUNCTION clockgrove.fork_rows_at(t text,tl text,point xid8,seen pg_snapshot) RETURNS jsonb
LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
  WITH changed AS (
    SELECT DISTINCT ON (partition_id,collection,row_key) partition_id,collection,row_key,was
      FROM clockgrove.fork_row_changes
      WHERE tenant_id=t AND timeline_id=tl
        AND xid<>point AND NOT pg_visible_in_snapshot(xid,seen)
      ORDER BY partition_id,collection,row_key,change_id
  ), held AS (
    SELECT partition_id,collection,row_key,was AS value FROM changed WHERE was IS NOT NULL
    UNION ALL
    SELECT r.partition_id,r.collection,r.row_key,r.value FROM clockgrove.partition_state_rows r
      LEFT JOIN changed c USING (partition_id,collection,row_key)
      WHERE r.tenant_id=t AND r.timeline_id=tl AND c.partition_id IS NULL
  )
  SELECT jsonb_object_agg(partition_id,items) FROM (
    SELECT partition_id,jsonb_agg(jsonb_build_array(collection,row_key,value) ORDER BY collection,row_key) items
      FROM held GROUP BY partition_id
  ) places
$$;
REVOKE ALL ON FUNCTION clockgrove.fork_rows_at(text,text,xid8,pg_snapshot) FROM PUBLIC;

-- Lock the exact membership through publication. Author alone can fork the present only.
CREATE FUNCTION clockgrove.fork_point_owner(t text,w text,tl text,s text,member text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT clockgrove.has_runtime_context(t) AND clockgrove.privacy_allows('private_cognition')
    AND clockgrove.privacy_allows('public_scene')
    AND (w,tl) IN (SELECT * FROM clockgrove.runtime_private_timelines())
    AND EXISTS (SELECT FROM clockgrove.world_memberships m
      WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.membership_id) = (t,w,tl,s,member)
        AND m.principal_id = clockgrove.runtime_principal_id() AND m.principal_id NOT LIKE 'system:%'
        AND 'owner'=ANY(m.roles) AND NOT ('actor'=ANY(m.roles)) AND clockgrove.membership_in_force(m)
        AND m.grants @> ARRAY['runtime:world-author','runtime:world-inspect']
        AND m.privacy_ceiling->'allowedCategories' ?& ARRAY['private_cognition','public_scene']
      FOR SHARE)
$$;
REVOKE ALL ON FUNCTION clockgrove.fork_point_owner(text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.fork_point_owner(text,text,text,text,text) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.inspect_fork_point(t text,w text,tl text,s text,member text,pos bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  saved jsonb;
BEGIN
  IF clockgrove.fork_point_owner(t,w,tl,s,member) IS NOT TRUE THEN
    RAISE EXCEPTION 'owner inspection refused' USING ERRCODE='42501';
  END IF;
  SELECT jsonb_set(jsonb_set(p.barrier,'{cut,snapshot}',to_jsonb(point.seen::text)),'{states}',(
      SELECT jsonb_object_agg(place.key, place.value || jsonb_build_object('rows',coalesce(held.items->place.key,'[]')))
      FROM jsonb_each(p.barrier->'states') place
      CROSS JOIN (SELECT clockgrove.fork_rows_at(t,tl,p.xid,point.seen) AS items) held
    )) INTO saved FROM clockgrove.events e
    JOIN clockgrove.fork_points p ON (p.tenant_id,p.timeline_id,p.xid)=(e.tenant_id,e.timeline_id,e.transaction_id)
    CROSS JOIN LATERAL (SELECT btrim(p.barrier #>> '{cut,snapshot}')::pg_snapshot AS seen) point
    WHERE (e.tenant_id,e.world_id,e.timeline_id,e.journal_position)=(t,w,tl,pos)
      AND clockgrove.privacy_allows(e.privacy_class)
      AND jsonb_array_length(p.barrier->'cut'->'heads') > 0;
  PERFORM clockgrove.record_inspector_access(w,tl,s,NULL,'allow',
    CASE WHEN saved IS NULL THEN 'not-found' ELSE 'served' END,'journal');
  -- Membership is an access decision at opening. Never restore a departed player's access.
  RETURN jsonb_set(saved,'{cut,physicalMembershipHash}',to_jsonb(clockgrove.fork_member_hash(t,w,tl)));
END $$;
REVOKE ALL ON FUNCTION clockgrove.inspect_fork_point(text,text,text,text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.inspect_fork_point(text,text,text,text,text,bigint) TO clockgrove_runtime;

CREATE OR REPLACE FUNCTION clockgrove.delete_kept_worlds(t text, doomed text[]) RETURNS void
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  -- Wait for in-flight foreign key references before taking the deletion snapshot.
  PERFORM 1 FROM clockgrove.worlds WHERE tenant_id = t AND world_id = ANY (doomed) FOR UPDATE;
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
  d_fork_points AS (DELETE FROM clockgrove.fork_points WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_fork_rows AS (DELETE FROM clockgrove.fork_row_changes WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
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
  d70_words AS (DELETE FROM clockgrove.living_report_words WHERE tenant_id = t AND world_id = ANY (doomed)),
  d70_reports AS (DELETE FROM clockgrove.living_reports WHERE tenant_id = t AND world_id = ANY (doomed)),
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
  -- Sibling deletes share this statement's snapshot, so both source tables are still visible.
  expired_media AS (
    INSERT INTO clockgrove_birth.expired_media (tenant_id,digest,sender,upload,subject)
      SELECT t, clockgrove.media_world_digest(t,world_id), principal_id, false, item_id
        FROM clockgrove.media_desk_items WHERE tenant_id = t AND world_id = ANY (doomed) AND state <> 'erased'
      UNION ALL
      SELECT t, clockgrove.media_world_digest(t,world_id), principal_id, item_id IS NULL, coalesce(item_id,ticket_id)
        FROM clockgrove.media_desk_tickets WHERE tenant_id = t AND world_id = ANY (doomed)
      ON CONFLICT DO NOTHING
  ),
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
  guest_places AS (DELETE FROM clockgrove_management.guest_places WHERE tenant_id = t AND world_id = ANY (doomed)),
  d147 AS (DELETE FROM clockgrove_mcp.credentials WHERE tenant_id = t AND world_id = ANY (doomed)),
  d148 AS (DELETE FROM clockgrove_birth.world_invitations WHERE tenant_id = t AND world_id = ANY (doomed))
  DELETE FROM clockgrove.worlds WHERE tenant_id = t AND world_id = ANY (doomed);
END $$;
