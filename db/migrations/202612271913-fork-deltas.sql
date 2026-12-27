-- A single MVCC snapshot covers every place. Include this transaction's changes, even those
-- following its first event. The rule baseline is the last committed carry at this boundary:
-- later rule commands, like later perceptions, belong only to later points.
CREATE OR REPLACE FUNCTION clockgrove.save_fork_point() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  UPDATE clockgrove.fork_points SET barrier =
    -- The snapshot includes active transactions even in unrelated databases. Reserve
    -- 256 characters for two bounds and ten full-width xid8s with separators so normal
    -- concurrency doesn't vary the write size. format's minimum width never truncates.
    jsonb_build_object('snapshot', format('%-256s', pg_current_snapshot()))
    WHERE (tenant_id,timeline_id,xid) = (NEW.tenant_id,NEW.timeline_id,NEW.xid);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.save_fork_point() FROM PUBLIC;

ALTER TABLE clockgrove.fork_row_changes ADD COLUMN store text NOT NULL DEFAULT 'partition_state_rows';
DROP TRIGGER keep_fork_row ON clockgrove.partition_state_rows;
-- Statement transition tables amortize the live check and insert across a batch.
CREATE OR REPLACE FUNCTION clockgrove.keep_fork_row() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  IF clockgrove.taking_back() THEN RETURN NULL; END IF;
  IF TG_TABLE_NAME='partition_schedules' THEN
    -- Only pending occurrences enter a cut. A completed occurrence becoming pending
    -- again needs an absence marker, but retiring a completed one changes nothing.
    INSERT INTO clockgrove.fork_row_changes(tenant_id,timeline_id,partition_id,collection,row_key,was,store)
      SELECT tenant_id,timeline_id,'','',jsonb_build_array(r.partition_id,r.schedule_id,r.idempotency_key)::text,
        CASE WHEN TG_OP <> 'INSERT' AND r.status='pending' THEN jsonb_build_object(
          'partition_id',r.partition_id, 'schedule_id',r.schedule_id,
          'idempotency_key',r.idempotency_key, 'owner_partition_id',r.owner_partition_id,
          'due_at',r.due_at, 'priority',r.priority,
          'tie_break_key',r.tie_break_key, 'kind',r.kind,
          'payload_version',r.payload_version, 'catch_up_class',r.catch_up_class,
          'supersedes',r.supersedes, 'item',r.item,
          'item_hash',r.item_hash, 'status',r.status,
          'scheduled_by_command_id',r.scheduled_by_command_id) END, TG_TABLE_NAME
        FROM changed r JOIN clockgrove.timelines l USING (tenant_id,timeline_id)
       WHERE l.kind='live' AND (TG_OP='UPDATE' OR r.status='pending')
         AND (TG_OP <> 'DELETE' OR NOT clockgrove.expiring_worlds(r.tenant_id));
  ELSE
    INSERT INTO clockgrove.fork_row_changes(tenant_id,timeline_id,partition_id,collection,row_key,was)
      SELECT tenant_id,timeline_id,partition_id,collection,row_key,
             CASE WHEN TG_OP <> 'INSERT' THEN r.value END
        FROM changed r JOIN clockgrove.timelines l USING (tenant_id,timeline_id)
       WHERE l.kind='live' AND (TG_OP <> 'DELETE' OR NOT clockgrove.expiring_worlds(r.tenant_id));
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.keep_fork_row() FROM PUBLIC;
CREATE TRIGGER keep_fork_row_insert AFTER INSERT ON clockgrove.partition_state_rows
  REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.keep_fork_row();
CREATE TRIGGER keep_fork_row_update AFTER UPDATE ON clockgrove.partition_state_rows
  REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.keep_fork_row();
CREATE TRIGGER keep_fork_row_delete AFTER DELETE ON clockgrove.partition_state_rows
  REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.keep_fork_row();

CREATE TRIGGER keep_fork_schedule_insert AFTER INSERT ON clockgrove.partition_schedules
  REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.keep_fork_row();
CREATE TRIGGER keep_fork_schedule_update AFTER UPDATE ON clockgrove.partition_schedules
  REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.keep_fork_row();
CREATE TRIGGER keep_fork_schedule_delete AFTER DELETE ON clockgrove.partition_schedules
  REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.keep_fork_row();

-- Keep only fields read by the cut. In particular never retain cognitive event payloads,
-- document bodies, belief contents, or policy evidence. Keys are immutable within a row.
CREATE OR REPLACE FUNCTION clockgrove.keep_fork_input() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  r record := coalesce(OLD,NEW);
  prior jsonb;
  identity_key text;
BEGIN
  IF TG_OP='DELETE' AND clockgrove.expiring_worlds(r.tenant_id) THEN RETURN NULL; END IF;
  IF NOT EXISTS (SELECT FROM clockgrove.timelines l WHERE (l.tenant_id,l.timeline_id)=(r.tenant_id,r.timeline_id)
        AND l.kind='live') THEN RETURN NULL; END IF;
  CASE TG_TABLE_NAME
    WHEN 'timeline_partitions' THEN
      identity_key := jsonb_build_array(r.partition_id)::text;
      IF TG_OP <> 'INSERT' THEN
        prior := jsonb_build_object(
          'partition_id',r.partition_id, 'space_id',r.space_id,
          'routing_epoch',r.routing_epoch, 'head_sequence',r.head_sequence);
      END IF;
    WHEN 'partition_states' THEN
      identity_key := jsonb_build_array(r.partition_id)::text;
      IF TG_OP <> 'INSERT' THEN
        prior := jsonb_build_object(
          'partition_id',r.partition_id, 'space_id',r.space_id,
          'revision',r.revision, 'covered_head_sequence',r.covered_head_sequence,
          'simulation_time',r.simulation_time, 'document_version',r.document_version,
          'document',r.document, 'document_hash',r.document_hash,
          'state_hash',r.state_hash, 'continuation',CASE WHEN r.continuation IS NOT NULL THEN true END,
          'clock_policy',r.clock_policy, 'fork_clock_policy',r.fork_clock_policy);
      END IF;
    WHEN 'partition_cognition' THEN
      identity_key := jsonb_build_array(r.partition_id)::text;
      IF TG_OP <> 'INSERT' THEN
        prior := jsonb_build_object(
          'partition_id',r.partition_id, 'document_version',r.document_version,
          'document',r.document, 'cognition_hash',r.cognition_hash);
      END IF;
    WHEN 'rule_pass_cursors' THEN
      identity_key := jsonb_build_array(r.partition_id)::text;
      IF TG_OP <> 'INSERT' THEN
        prior := jsonb_build_object(
          'partition_id',r.partition_id, 'covered_sequence',r.covered_sequence,
          'carry',r.carry);
      END IF;
    WHEN 'rule_firings' THEN
      identity_key := jsonb_build_array(r.firing_id)::text;
      IF TG_OP <> 'INSERT' THEN
        prior := jsonb_build_object(
          'firing_id',r.firing_id, 'partition_id',r.partition_id,
          'disposition',r.disposition);
      END IF;
    WHEN 'perception_cursors' THEN
      identity_key := jsonb_build_array(r.partition_id)::text;
      IF TG_OP <> 'INSERT' THEN
        prior := jsonb_build_object(
          'partition_id',r.partition_id, 'covered_sequence',r.covered_sequence);
      END IF;
    WHEN 'cognitive_events' THEN
      identity_key := jsonb_build_array(r.event_id)::text;
      IF TG_OP <> 'INSERT' THEN
        prior := jsonb_build_object(
          'event_id',r.event_id, 'actor_id',r.actor_id,
          'actor_sequence',r.actor_sequence, 'command_id',r.command_id);
      END IF;
    WHEN 'actor_beliefs' THEN
      identity_key := jsonb_build_array(r.actor_id,r.belief_id)::text;
      IF TG_OP <> 'INSERT' THEN
        prior := jsonb_build_object(
          'actor_id',r.actor_id, 'belief_id',r.belief_id,
          'revision',r.revision);
      END IF;
    WHEN 'actor_documents' THEN
      identity_key := jsonb_build_array(r.document_id)::text;
      IF TG_OP <> 'INSERT' THEN
        prior := jsonb_build_object(
          'document_id',r.document_id, 'current_version',r.current_version,
          'kind',r.kind, 'session_id',CASE WHEN r.session_id IS NOT NULL THEN 'excluded' END);
      END IF;
    WHEN 'actor_policy_bindings' THEN
      identity_key := jsonb_build_array(r.binding_id)::text;
      IF TG_OP <> 'INSERT' THEN
        prior := jsonb_build_object(
          'binding_id',r.binding_id);
      END IF;
    WHEN 'actor_policy_retirements' THEN
      identity_key := jsonb_build_array(r.binding_id)::text;
      IF TG_OP <> 'INSERT' THEN
        prior := jsonb_build_object(
          'binding_id',r.binding_id);
      END IF;
  END CASE;
  INSERT INTO clockgrove.fork_row_changes(tenant_id,timeline_id,partition_id,collection,row_key,was,store)
    VALUES (r.tenant_id,r.timeline_id,'','',identity_key,prior,TG_TABLE_NAME);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.keep_fork_input() FROM PUBLIC;
CREATE TRIGGER keep_fork_input AFTER INSERT OR UPDATE OR DELETE ON clockgrove.timeline_partitions
  FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.keep_fork_input();
CREATE TRIGGER keep_fork_input AFTER INSERT OR UPDATE OF revision, covered_head_sequence, simulation_time, document_version, document, document_hash, state_hash, continuation, clock_policy, fork_clock_policy OR DELETE ON clockgrove.partition_states
  FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.keep_fork_input();
CREATE TRIGGER keep_fork_input AFTER INSERT OR UPDATE OR DELETE ON clockgrove.partition_cognition
  FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.keep_fork_input();
CREATE TRIGGER keep_fork_input AFTER INSERT OR UPDATE OR DELETE ON clockgrove.rule_pass_cursors
  FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.keep_fork_input();
CREATE TRIGGER keep_fork_input AFTER INSERT OR UPDATE OR DELETE ON clockgrove.rule_firings
  FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.keep_fork_input();
CREATE TRIGGER keep_fork_input AFTER INSERT OR UPDATE OR DELETE ON clockgrove.perception_cursors
  FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.keep_fork_input();
CREATE TRIGGER keep_fork_input AFTER INSERT OR UPDATE OR DELETE ON clockgrove.cognitive_events
  FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.keep_fork_input();
CREATE TRIGGER keep_fork_input AFTER INSERT OR UPDATE OR DELETE ON clockgrove.actor_beliefs
  FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.keep_fork_input();
CREATE TRIGGER keep_fork_input AFTER INSERT OR UPDATE OR DELETE ON clockgrove.actor_documents
  FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.keep_fork_input();
CREATE TRIGGER keep_fork_input AFTER INSERT OR UPDATE OR DELETE ON clockgrove.actor_policy_bindings
  FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.keep_fork_input();
CREATE TRIGGER keep_fork_input AFTER INSERT OR UPDATE OR DELETE ON clockgrove.actor_policy_retirements
  FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.keep_fork_input();

-- For each key changed after the point its first before-image wins. All other keys still
-- hold their original value. The point transaction sees itself, unlike pg_visible_in_snapshot.
CREATE OR REPLACE FUNCTION clockgrove.fork_rows_at(t text,tl text,point xid8,seen pg_snapshot) RETURNS jsonb
LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
  WITH changed AS (
    SELECT DISTINCT ON (partition_id,collection,row_key) partition_id,collection,row_key,was
      FROM clockgrove.fork_row_changes
      WHERE store='partition_state_rows' AND tenant_id=t AND timeline_id=tl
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


-- A single statement sees both current rows and the history that supersedes them.
-- change_id orders writes to a key under its row lock. xid allocation order cannot.
CREATE OR REPLACE FUNCTION clockgrove.fork_cut_at(p_tenant text,p_world text,p_timeline text,point xid8,seen pg_snapshot)
RETURNS jsonb LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
  WITH scope AS (
    SELECT jsonb_build_object('tenant_id',p_tenant,'world_id',p_world,'timeline_id',p_timeline) AS ids
  ), changed AS MATERIALIZED (
    SELECT DISTINCT ON (store,row_key) store,row_key,was
      FROM clockgrove.fork_row_changes
      WHERE tenant_id=p_tenant AND timeline_id=p_timeline AND store<>'partition_state_rows'
        AND xid<>point AND NOT pg_visible_in_snapshot(xid,seen)
      ORDER BY store,row_key,change_id
  ), events AS NOT MATERIALIZED (
    SELECT * FROM clockgrove.events
      WHERE tenant_id=p_tenant AND timeline_id=p_timeline
        AND (transaction_id=point OR pg_visible_in_snapshot(transaction_id,seen))
  ), timeline_partitions AS (
    SELECT r.* FROM clockgrove.timeline_partitions r
      WHERE r.tenant_id=p_tenant AND r.timeline_id=p_timeline
        AND NOT EXISTS (SELECT FROM changed c WHERE c.store='timeline_partitions' AND c.row_key=jsonb_build_array(r.partition_id)::text)
    UNION ALL
    SELECT (jsonb_populate_record(NULL::clockgrove.timeline_partitions,was || scope.ids)).*
      FROM changed CROSS JOIN scope WHERE store='timeline_partitions' AND was IS NOT NULL
  ), partition_states AS (
    SELECT r.* FROM clockgrove.partition_states r
      WHERE r.tenant_id=p_tenant AND r.timeline_id=p_timeline
        AND NOT EXISTS (SELECT FROM changed c WHERE c.store='partition_states' AND c.row_key=jsonb_build_array(r.partition_id)::text)
    UNION ALL
    SELECT (jsonb_populate_record(NULL::clockgrove.partition_states,was || scope.ids)).*
      FROM changed CROSS JOIN scope WHERE store='partition_states' AND was IS NOT NULL
  ), partition_cognition AS (
    SELECT r.* FROM clockgrove.partition_cognition r
      WHERE r.tenant_id=p_tenant AND r.timeline_id=p_timeline
        AND NOT EXISTS (SELECT FROM changed c WHERE c.store='partition_cognition' AND c.row_key=jsonb_build_array(r.partition_id)::text)
    UNION ALL
    SELECT (jsonb_populate_record(NULL::clockgrove.partition_cognition,was || scope.ids)).*
      FROM changed CROSS JOIN scope WHERE store='partition_cognition' AND was IS NOT NULL
  ), partition_schedules AS (
    SELECT r.* FROM clockgrove.partition_schedules r
      WHERE r.tenant_id=p_tenant AND r.timeline_id=p_timeline
        AND NOT EXISTS (SELECT FROM changed c WHERE c.store='partition_schedules' AND c.row_key=jsonb_build_array(r.partition_id,r.schedule_id,r.idempotency_key)::text)
    UNION ALL
    SELECT (jsonb_populate_record(NULL::clockgrove.partition_schedules,was || scope.ids)).*
      FROM changed CROSS JOIN scope WHERE store='partition_schedules' AND was IS NOT NULL
  ), rule_pass_cursors AS (
    SELECT r.* FROM clockgrove.rule_pass_cursors r
      WHERE r.tenant_id=p_tenant AND r.timeline_id=p_timeline
        AND NOT EXISTS (SELECT FROM changed c WHERE c.store='rule_pass_cursors' AND c.row_key=jsonb_build_array(r.partition_id)::text)
    UNION ALL
    SELECT (jsonb_populate_record(NULL::clockgrove.rule_pass_cursors,was || scope.ids)).*
      FROM changed CROSS JOIN scope WHERE store='rule_pass_cursors' AND was IS NOT NULL
  ), rule_firings AS (
    SELECT r.* FROM clockgrove.rule_firings r
      WHERE r.tenant_id=p_tenant AND r.timeline_id=p_timeline
        AND NOT EXISTS (SELECT FROM changed c WHERE c.store='rule_firings' AND c.row_key=jsonb_build_array(r.firing_id)::text)
    UNION ALL
    SELECT (jsonb_populate_record(NULL::clockgrove.rule_firings,was || scope.ids)).*
      FROM changed CROSS JOIN scope WHERE store='rule_firings' AND was IS NOT NULL
  ), perception_cursors AS (
    SELECT r.* FROM clockgrove.perception_cursors r
      WHERE r.tenant_id=p_tenant AND r.timeline_id=p_timeline
        AND NOT EXISTS (SELECT FROM changed c WHERE c.store='perception_cursors' AND c.row_key=jsonb_build_array(r.partition_id)::text)
    UNION ALL
    SELECT (jsonb_populate_record(NULL::clockgrove.perception_cursors,was || scope.ids)).*
      FROM changed CROSS JOIN scope WHERE store='perception_cursors' AND was IS NOT NULL
  ), cognitive_events AS (
    SELECT r.* FROM clockgrove.cognitive_events r
      WHERE r.tenant_id=p_tenant AND r.timeline_id=p_timeline
        AND NOT EXISTS (SELECT FROM changed c WHERE c.store='cognitive_events' AND c.row_key=jsonb_build_array(r.event_id)::text)
    UNION ALL
    SELECT (jsonb_populate_record(NULL::clockgrove.cognitive_events,was || scope.ids)).*
      FROM changed CROSS JOIN scope WHERE store='cognitive_events' AND was IS NOT NULL
  ), actor_beliefs AS (
    SELECT r.* FROM clockgrove.actor_beliefs r
      WHERE r.tenant_id=p_tenant AND r.timeline_id=p_timeline
        AND NOT EXISTS (SELECT FROM changed c WHERE c.store='actor_beliefs' AND c.row_key=jsonb_build_array(r.actor_id,r.belief_id)::text)
    UNION ALL
    SELECT (jsonb_populate_record(NULL::clockgrove.actor_beliefs,was || scope.ids)).*
      FROM changed CROSS JOIN scope WHERE store='actor_beliefs' AND was IS NOT NULL
  ), actor_documents AS (
    SELECT r.* FROM clockgrove.actor_documents r
      WHERE r.tenant_id=p_tenant AND r.timeline_id=p_timeline
        AND NOT EXISTS (SELECT FROM changed c WHERE c.store='actor_documents' AND c.row_key=jsonb_build_array(r.document_id)::text)
    UNION ALL
    SELECT (jsonb_populate_record(NULL::clockgrove.actor_documents,was || scope.ids)).*
      FROM changed CROSS JOIN scope WHERE store='actor_documents' AND was IS NOT NULL
  ), actor_policy_bindings AS (
    SELECT r.* FROM clockgrove.actor_policy_bindings r
      WHERE r.tenant_id=p_tenant AND r.timeline_id=p_timeline
        AND NOT EXISTS (SELECT FROM changed c WHERE c.store='actor_policy_bindings' AND c.row_key=jsonb_build_array(r.binding_id)::text)
    UNION ALL
    SELECT (jsonb_populate_record(NULL::clockgrove.actor_policy_bindings,was || scope.ids)).*
      FROM changed CROSS JOIN scope WHERE store='actor_policy_bindings' AND was IS NOT NULL
  ), actor_policy_retirements AS (
    SELECT r.* FROM clockgrove.actor_policy_retirements r
      WHERE r.tenant_id=p_tenant AND r.timeline_id=p_timeline
        AND NOT EXISTS (SELECT FROM changed c WHERE c.store='actor_policy_retirements' AND c.row_key=jsonb_build_array(r.binding_id)::text)
    UNION ALL
    SELECT (jsonb_populate_record(NULL::clockgrove.actor_policy_retirements,was || scope.ids)).*
      FROM changed CROSS JOIN scope WHERE store='actor_policy_retirements' AND was IS NOT NULL
  ), cut AS (
  SELECT jsonb_build_object(
    'heads', (SELECT coalesce(jsonb_agg(jsonb_build_object('partitionId', head.partition_id,
        'spaceId', head.space_id, 'headSequence', head.head_sequence::text,
        'routingEpoch', head.routing_epoch::text, 'stateRevision', state.revision::text,
        'simulationTime', state.simulation_time::text, 'stateHash', state.state_hash)
        ORDER BY head.partition_id), '[]')
       FROM timeline_partitions AS head
       JOIN partition_states AS state USING (partition_id)
      WHERE head.tenant_id = p_tenant AND head.world_id = p_world AND head.timeline_id = p_timeline),
    'cognitiveHeads', (SELECT coalesce(jsonb_agg(jsonb_build_object('actorId', actor_id,
        'actorSequence', actor_sequence::text, 'eventId', event_id, 'commandId', command_id)), '[]')
       FROM (SELECT DISTINCT ON (actor_id) actor_id, actor_sequence, event_id, command_id
               FROM cognitive_events
              WHERE tenant_id = p_tenant AND world_id = p_world AND timeline_id = p_timeline
              ORDER BY actor_id, actor_sequence DESC) AS head),
    'beliefs', (SELECT coalesce(jsonb_agg(jsonb_build_object('actorId', actor_id, 'beliefId', belief_id,
        'revision', revision::text)), '[]')
       FROM actor_beliefs WHERE tenant_id = p_tenant AND world_id = p_world AND timeline_id = p_timeline),
    'documentHeads', (SELECT coalesce(jsonb_agg(jsonb_build_object(
        'documentId', doc.document_id, 'version', doc.current_version)), '[]')
       FROM actor_documents doc
       JOIN clockgrove.actor_document_versions ver
         ON (ver.tenant_id,ver.document_id,ver.version)=(doc.tenant_id,doc.document_id,doc.current_version)
      WHERE doc.tenant_id=p_tenant AND doc.world_id=p_world AND doc.timeline_id=p_timeline
        AND doc.session_id IS NULL AND doc.kind <> 'field-guide'),
    'policyAdoptions', (SELECT coalesce(jsonb_agg(jsonb_build_object(
        'bindingId', binding.binding_id, 'retired', retirement.binding_id IS NOT NULL)), '[]')
       FROM actor_policy_bindings binding
       LEFT JOIN actor_policy_retirements retirement USING (binding_id)
      WHERE binding.tenant_id=p_tenant AND binding.world_id=p_world AND binding.timeline_id=p_timeline),
    'cursors', (SELECT coalesce(jsonb_agg(jsonb_build_object('partitionId', partition_id,
        'coveredSequence', covered_sequence::text)), '[]')
       FROM perception_cursors WHERE tenant_id = p_tenant AND world_id = p_world AND timeline_id = p_timeline),
    'ruleBaseline', jsonb_build_object(
      'controls', (SELECT coalesce(jsonb_agg(jsonb_build_object('ruleId', setting.rule_id,
            'enabled', setting.enabled) ORDER BY setting.rule_id), '[]')
        FROM (SELECT DISTINCT ON (coalesce(payload->>'ruleId','')) payload->>'ruleId' AS rule_id,
                (payload->>'enabled')::boolean AS enabled
              FROM events WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_timeline
                AND event_type='RuleControlChanged'
              ORDER BY coalesce(payload->>'ruleId',''), journal_position DESC) AS setting),
      'incomplete', (SELECT coalesce(jsonb_agg(head.partition_id ORDER BY head.partition_id),'[]')
        FROM timeline_partitions head
        LEFT JOIN rule_pass_cursors cursor USING (partition_id)
        WHERE head.tenant_id=p_tenant AND head.world_id=p_world AND head.timeline_id=p_timeline AND (
          cursor.carry ? 'held' OR EXISTS (SELECT 1 FROM rule_firings firing
            WHERE firing.tenant_id=p_tenant AND firing.world_id=p_world AND firing.timeline_id=p_timeline
              AND firing.partition_id=head.partition_id AND firing.disposition='pending')
          OR (EXISTS (SELECT 1 FROM clockgrove_birth.pack_installations install
              JOIN clockgrove_birth.pack_artifact_resources resource USING (tenant_id,pack_id,pack_version)
              WHERE install.tenant_id=p_tenant AND install.world_id=p_world AND resource.resource_kind='rules')
            AND EXISTS (SELECT 1 FROM events event
              WHERE event.tenant_id=p_tenant AND event.world_id=p_world AND event.timeline_id=p_timeline
                AND event.partition_id=head.partition_id AND event.partition_sequence > coalesce(cursor.covered_sequence,0)
                AND event.event_type IN (SELECT event_type FROM clockgrove.event_type_uses WHERE use='replayed'))))),
      'carry', (SELECT coalesce(jsonb_object_agg(partition_id,
            jsonb_strip_nulls(jsonb_build_object('cooldowns', carry->'cooldowns','depth',carry->'depth'))), '{}')
        FROM rule_pass_cursors WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_timeline)),
    'scheduleOrigins', (SELECT coalesce(jsonb_object_agg(origin.partition_id, origin.items), '{}')
       FROM (SELECT partition_id, jsonb_agg(jsonb_build_object('scheduleId', schedule_id,
                    'idempotencyKey', idempotency_key, 'commandId', scheduled_by_command_id)) AS items
               FROM partition_schedules
              WHERE tenant_id = p_tenant AND world_id = p_world AND timeline_id = p_timeline AND status = 'pending'
              GROUP BY partition_id) AS origin),
    'pack', (SELECT jsonb_build_object('packId', pack_id, 'packVersion', pack_version,
        'contentHash', content_hash)
       FROM clockgrove_birth.pack_installations WHERE tenant_id = p_tenant AND world_id = p_world),
    'snapshot', seen::text)
    AS value
  ), parts AS (
  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'cognition', (SELECT coalesce(jsonb_agg(to_jsonb(saved)), '[]') FROM (
        SELECT document_version, document, cognition_hash FROM partition_cognition
         WHERE tenant_id = p_tenant AND timeline_id = p_timeline
           AND partition_id = head.value->>'partitionId') AS saved),
      'schedules', (SELECT coalesce(jsonb_agg(to_jsonb(due) - ARRAY['sort_due', 'sort_priority', 'sort_tie']
                     ORDER BY due.sort_due, due.sort_priority, due.sort_tie), '[]') FROM (
        SELECT schedule_id, idempotency_key, owner_partition_id, due_at::text AS due_at,
               priority::text AS priority, tie_break_key, kind, payload_version, catch_up_class,
               supersedes, item, item_hash, schedule.due_at AS sort_due,
               schedule.priority AS sort_priority, schedule.tie_break_key AS sort_tie
          FROM partition_schedules AS schedule
         WHERE tenant_id = p_tenant AND timeline_id = p_timeline
           AND partition_id = head.value->>'partitionId' AND status = 'pending') AS due),
      'policy', (SELECT coalesce(jsonb_agg(to_jsonb(policy)), '[]') FROM (
        SELECT state.clock_policy, state.fork_clock_policy, birth.clock_policy AS genesis_clock_policy,
               state.simulation_time::text AS simulation_time,
               (SELECT event.payload FROM events AS event
                 WHERE event.tenant_id = state.tenant_id AND event.timeline_id = state.timeline_id
                   AND event.partition_id = state.partition_id AND event.event_type = 'ClockPolicyChanged'
                 ORDER BY event.partition_sequence DESC LIMIT 1) AS journal_clock_event
          FROM partition_states AS state
          LEFT JOIN clockgrove_birth.world_birth_states AS birth USING (tenant_id, world_id, timeline_id)
         WHERE state.tenant_id = p_tenant AND state.timeline_id = p_timeline
           AND state.partition_id = head.value->>'partitionId') AS policy))
      ORDER BY head.ord), '[]')
    AS value
    FROM cut, jsonb_array_elements(cut.value->'heads') WITH ORDINALITY AS head(value, ord)
  ), held AS MATERIALIZED (
    SELECT clockgrove.fork_rows_at(p_tenant,p_timeline,point,seen) AS items
  )
  SELECT jsonb_build_object('cut',cut.value,'partitions',parts.value,'states',(
      SELECT jsonb_object_agg(saved.partition_id, to_jsonb(saved) || jsonb_build_object('rows',coalesce(held.items->saved.partition_id,'[]'))) FROM (
        SELECT s.tenant_id, s.world_id, s.timeline_id, s.partition_id, s.space_id, stream.stream_id,
          s.covered_head_sequence::text AS covered_partition_sequence,
          coalesce((SELECT e.stream_sequence FROM events e
            WHERE (e.tenant_id,e.timeline_id,e.partition_id,e.stream_id) =
              (s.tenant_id,s.timeline_id,s.partition_id,stream.stream_id)
              AND e.partition_sequence <= s.covered_head_sequence
            ORDER BY e.partition_sequence DESC LIMIT 1),0)::text AS covered_sequence,
          installation.content_hash, s.revision::text AS revision, s.simulation_time::text AS simulation_time,
          s.document_version, s.document,
          s.document_hash, s.state_hash, s.continuation IS NOT NULL AS continuation_open
        FROM partition_states s
        JOIN clockgrove.streams stream USING (tenant_id,world_id,timeline_id,partition_id,space_id)
        JOIN clockgrove_birth.pack_installations installation USING (tenant_id,world_id)
        WHERE (s.tenant_id,s.timeline_id) = (p_tenant,p_timeline)
      ) saved CROSS JOIN held
  )) FROM cut,parts
$$;
REVOKE ALL ON FUNCTION clockgrove.fork_cut_at(text,text,text,xid8,pg_snapshot) FROM PUBLIC;

CREATE OR REPLACE FUNCTION clockgrove.inspect_fork_point(t text,w text,tl text,s text,member text,pos bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  saved jsonb;
BEGIN
  IF clockgrove.fork_point_owner(t,w,tl,s,member) IS NOT TRUE THEN
    RAISE EXCEPTION 'owner inspection refused' USING ERRCODE='42501';
  END IF;
  SELECT clockgrove.fork_cut_at(t,w,tl,p.xid,btrim(p.barrier->>'snapshot')::pg_snapshot)
    INTO saved FROM clockgrove.events e
    JOIN clockgrove.fork_points p ON (p.tenant_id,p.timeline_id,p.xid)=(e.tenant_id,e.timeline_id,e.transaction_id)
    WHERE (e.tenant_id,e.world_id,e.timeline_id,e.journal_position)=(t,w,tl,pos)
      AND clockgrove.privacy_allows(e.privacy_class);
  IF jsonb_array_length(saved->'cut'->'heads') = 0 THEN saved := NULL; END IF;
  PERFORM clockgrove.record_inspector_access(w,tl,s,NULL,'allow',
    CASE WHEN saved IS NULL THEN 'not-found' ELSE 'served' END,'journal');
  -- Membership is an access decision at opening. Never restore a departed player's access.
  RETURN jsonb_set(saved,'{cut,physicalMembershipHash}',to_jsonb(clockgrove.fork_member_hash(t,w,tl)));
END $$;
REVOKE ALL ON FUNCTION clockgrove.inspect_fork_point(text,text,text,text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.inspect_fork_point(text,text,text,text,text,bigint) TO clockgrove_runtime;

-- The first place holds visitor records for the whole world (readSharedWorld).
CREATE INDEX partition_first_space ON clockgrove.partition_states
  (tenant_id,world_id,timeline_id,space_id COLLATE "C") INCLUDE (partition_id);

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
  v_operation text;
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
    -- The partition is locked. Look up each changed address by its primary key, then
    -- delete the batch together so undo and fork history see one transition table.
    -- Removals must all exist (including no duplicate keys). Puts may be new.
    FOREACH v_operation IN ARRAY ARRAY['removed','put'] LOOP
      IF jsonb_array_length(v_rows->v_operation) = 0 THEN CONTINUE; END IF;
      DELETE FROM clockgrove.partition_state_rows AS held
       WHERE held.tenant_id = v_tenant AND held.timeline_id = v_timeline
         AND held.partition_id = v_partition AND held.ctid = ANY (ARRAY(
           SELECT (SELECT candidate.ctid FROM clockgrove.partition_state_rows candidate
                    WHERE candidate.tenant_id = v_tenant AND candidate.timeline_id = v_timeline
                      AND candidate.partition_id = v_partition
                      AND candidate.collection = entry->>0 AND candidate.row_key = entry->>1)
             FROM jsonb_array_elements(v_rows->v_operation) AS entry));
      GET DIAGNOSTICS matched = ROW_COUNT;
      IF v_operation = 'removed' AND matched <> jsonb_array_length(v_rows->v_operation) THEN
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
