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
    jsonb_build_object('snapshot', format('%-256s', pg_current_snapshot()))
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
  store text NOT NULL DEFAULT 'partition_state_rows',
  PRIMARY KEY (tenant_id,timeline_id,xid,change_id),
  FOREIGN KEY (tenant_id,timeline_id) REFERENCES clockgrove.timelines ON DELETE CASCADE
);
ALTER TABLE clockgrove.fork_row_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.fork_row_changes FORCE ROW LEVEL SECURITY;

-- Statement transition tables amortize the live check and insert across a batch.
CREATE FUNCTION clockgrove.keep_fork_row() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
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
  REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.keep_fork_row();
CREATE TRIGGER keep_fork_row_update AFTER UPDATE ON clockgrove.partition_state_rows
  REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.keep_fork_row();
CREATE TRIGGER keep_fork_row_delete AFTER DELETE ON clockgrove.partition_state_rows
  REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.keep_fork_row();

CREATE TRIGGER keep_fork_schedule_insert AFTER INSERT ON clockgrove.partition_schedules
  REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.keep_fork_row();
CREATE TRIGGER keep_fork_schedule_update AFTER UPDATE ON clockgrove.partition_schedules
  REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.keep_fork_row();
CREATE TRIGGER keep_fork_schedule_delete AFTER DELETE ON clockgrove.partition_schedules
  REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.keep_fork_row();

-- Keep only fields read by the cut. In particular never retain cognitive event payloads,
-- document bodies, belief contents, or policy evidence. Keys are immutable within a row.
CREATE FUNCTION clockgrove.keep_fork_input() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  r record := coalesce(OLD,NEW);
  prior jsonb;
  identity_key text;
BEGIN
  IF TG_OP='DELETE' AND clockgrove.expiring_worlds(r.tenant_id) THEN RETURN NULL; END IF;
  IF NOT EXISTS (SELECT FROM clockgrove.timelines l WHERE (l.tenant_id,l.timeline_id)=(r.tenant_id,r.timeline_id)
        AND l.kind='live') THEN RETURN NULL; END IF;
  IF TG_TABLE_NAME = 'timeline_partitions' THEN
    identity_key := jsonb_build_array(r.partition_id)::text;
    IF TG_OP <> 'INSERT' THEN
      prior := jsonb_build_object(
        'partition_id',r.partition_id, 'space_id',r.space_id,
        'routing_epoch',r.routing_epoch, 'head_sequence',r.head_sequence);
    END IF;
  ELSIF TG_TABLE_NAME = 'partition_states' THEN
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
  ELSIF TG_TABLE_NAME = 'partition_cognition' THEN
    identity_key := jsonb_build_array(r.partition_id)::text;
    IF TG_OP <> 'INSERT' THEN
      prior := jsonb_build_object(
        'partition_id',r.partition_id, 'document_version',r.document_version,
        'document',r.document, 'cognition_hash',r.cognition_hash);
    END IF;
  ELSIF TG_TABLE_NAME = 'rule_pass_cursors' THEN
    identity_key := jsonb_build_array(r.partition_id)::text;
    IF TG_OP <> 'INSERT' THEN
      prior := jsonb_build_object(
        'partition_id',r.partition_id, 'covered_sequence',r.covered_sequence,
        'carry',r.carry);
    END IF;
  ELSIF TG_TABLE_NAME = 'rule_firings' THEN
    identity_key := jsonb_build_array(r.firing_id)::text;
    IF TG_OP <> 'INSERT' THEN
      prior := jsonb_build_object(
        'firing_id',r.firing_id, 'partition_id',r.partition_id,
        'disposition',r.disposition);
    END IF;
  ELSIF TG_TABLE_NAME = 'perception_cursors' THEN
    identity_key := jsonb_build_array(r.partition_id)::text;
    IF TG_OP <> 'INSERT' THEN
      prior := jsonb_build_object(
        'partition_id',r.partition_id, 'covered_sequence',r.covered_sequence);
    END IF;
  ELSIF TG_TABLE_NAME = 'cognitive_events' THEN
    identity_key := jsonb_build_array(r.event_id)::text;
    IF TG_OP <> 'INSERT' THEN
      prior := jsonb_build_object(
        'event_id',r.event_id, 'actor_id',r.actor_id,
        'actor_sequence',r.actor_sequence, 'command_id',r.command_id);
    END IF;
  ELSIF TG_TABLE_NAME = 'actor_beliefs' THEN
    identity_key := jsonb_build_array(r.actor_id,r.belief_id)::text;
    IF TG_OP <> 'INSERT' THEN
      prior := jsonb_build_object(
        'actor_id',r.actor_id, 'belief_id',r.belief_id,
        'revision',r.revision);
    END IF;
  ELSIF TG_TABLE_NAME = 'actor_documents' THEN
    identity_key := jsonb_build_array(r.document_id)::text;
    IF TG_OP <> 'INSERT' THEN
      prior := jsonb_build_object(
        'document_id',r.document_id, 'current_version',r.current_version,
        'kind',r.kind, 'session_id',CASE WHEN r.session_id IS NOT NULL THEN 'excluded' END);
    END IF;
  ELSIF TG_TABLE_NAME = 'actor_policy_bindings' THEN
    identity_key := jsonb_build_array(r.binding_id)::text;
    IF TG_OP <> 'INSERT' THEN
      prior := jsonb_build_object(
        'binding_id',r.binding_id);
    END IF;
  ELSIF TG_TABLE_NAME = 'actor_policy_retirements' THEN
    identity_key := jsonb_build_array(r.binding_id)::text;
    IF TG_OP <> 'INSERT' THEN
      prior := jsonb_build_object(
        'binding_id',r.binding_id);
    END IF;
  ELSE
    RAISE EXCEPTION 'unexpected fork input table %', TG_TABLE_NAME;
  END IF;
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
CREATE FUNCTION clockgrove.fork_rows_at(t text,tl text,point xid8,seen pg_snapshot) RETURNS jsonb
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
CREATE FUNCTION clockgrove.fork_cut_at(p_tenant text,p_world text,p_timeline text,point xid8,seen pg_snapshot)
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

-- Lock the exact membership through publication. Author alone can fork the present only.
CREATE FUNCTION clockgrove.fork_point_owner(t text,w text,tl text,s text,member text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT clockgrove.runtime_can_access(t,'public_scene')
    AND EXISTS (SELECT FROM clockgrove.world_memberships m
      JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
      LEFT JOIN clockgrove_birth.kept_worlds k USING (tenant_id,world_id)
      WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.membership_id) = (t,w,tl,s,member)
        AND l.kind='live' AND l.state='active'
        AND m.principal_id = clockgrove.runtime_principal_id() AND m.principal_id NOT LIKE 'system:%'
        AND NOT (m.roles && ARRAY['actor','player-left']) AND clockgrove.membership_in_force(m)
        AND CASE WHEN k.world_id IS NULL THEN 'owner'=ANY(m.roles) ELSE k.person_id=m.principal_id END
        AND m.grants && ARRAY['runtime:world-command','runtime:world-author']
        AND m.privacy_ceiling->'allowedCategories' ? 'public_scene'
      FOR SHARE OF m)
$$;
REVOKE ALL ON FUNCTION clockgrove.fork_point_owner(text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.fork_point_owner(text,text,text,text,text) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.inspect_fork_point(t text,w text,tl text,s text,member text,pos bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  saved jsonb;
  point_xid xid8;
  snapshot_at_point pg_snapshot;
BEGIN
  IF clockgrove.privacy_allows('private_cognition') IS NOT TRUE
      OR clockgrove.fork_point_owner(t,w,tl,s,member) IS NOT TRUE THEN
    RAISE EXCEPTION 'owner inspection refused' USING ERRCODE='42501';
  END IF;
  -- Points saved before input tracking already hold the cut except for physical rows.
  SELECT CASE WHEN p.barrier ? 'cut' THEN
    jsonb_set(jsonb_set(p.barrier,'{cut,snapshot}',to_jsonb(point.seen::text)),'{states}',(
      SELECT jsonb_object_agg(place.key, place.value || jsonb_build_object('rows',coalesce(held.items->place.key,'[]')))
      FROM jsonb_each(p.barrier->'states') place
      CROSS JOIN (SELECT clockgrove.fork_rows_at(t,tl,p.xid,point.seen) AS items) held
    ))
    ELSE clockgrove.fork_cut_at(t,w,tl,p.xid,point.seen) END, p.xid, point.seen
    INTO saved, point_xid, snapshot_at_point
    FROM clockgrove.events e
    JOIN clockgrove.fork_points p ON (p.tenant_id,p.timeline_id,p.xid)=(e.tenant_id,e.timeline_id,e.transaction_id)
    CROSS JOIN LATERAL (SELECT btrim(coalesce(p.barrier->>'snapshot',p.barrier #>> '{cut,snapshot}'))::pg_snapshot AS seen) point
    WHERE point.seen IS NOT NULL AND (e.tenant_id,e.world_id,e.timeline_id,e.journal_position)=(t,w,tl,pos)
      AND clockgrove.privacy_allows(e.privacy_class)
      AND (e.privacy_class='public_scene' OR ((w,tl) IN (SELECT * FROM clockgrove.runtime_private_timelines()) AND EXISTS (
        SELECT FROM clockgrove.world_memberships m
         WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.membership_id)=(t,w,tl,s,member)
           AND m.privacy_ceiling->'allowedCategories' ? e.privacy_class
           AND 'runtime:world-inspect'=ANY(m.grants)
           AND clockgrove.membership_in_force(m))));
  IF jsonb_array_length(saved->'cut'->'heads') = 0 THEN saved := NULL; END IF;
  -- Rule evaluation follows commit. Only finish the carry of the original heads,
  -- never advance physical state, perceptions or controls to the time of settlement.
  IF jsonb_array_length(saved #> '{cut,ruleBaseline,incomplete}') > 0 THEN
    WITH waiting AS (
      SELECT h."partitionId" AS partition_id, h."headSequence"::bigint AS head
      FROM jsonb_to_recordset(saved #> '{cut,heads}') h("partitionId" text, "headSequence" text)
      WHERE (saved #> '{cut,ruleBaseline,incomplete}') ? h."partitionId"
    ), versions AS (
      SELECT partition_id, covered_sequence, carry, NULL::bigint AS change_id
      FROM clockgrove.rule_pass_cursors WHERE tenant_id=t AND timeline_id=tl
      UNION ALL
      SELECT was->>'partition_id', (was->>'covered_sequence')::bigint, was->'carry', change_id
      FROM clockgrove.fork_row_changes
      WHERE tenant_id=t AND timeline_id=tl AND store='rule_pass_cursors' AND was IS NOT NULL
        AND xid<>point_xid AND NOT pg_visible_in_snapshot(xid,snapshot_at_point)
    ), latest AS (
      SELECT DISTINCT ON (partition_id) partition_id, head, covered_sequence, carry
      FROM waiting JOIN versions USING (partition_id)
      WHERE covered_sequence <= head
      ORDER BY partition_id, covered_sequence DESC, change_id DESC NULLS FIRST
    ), settled AS (
      SELECT partition_id, jsonb_strip_nulls(jsonb_build_object(
        'cooldowns', carry->'cooldowns', 'depth', carry->'depth')) AS carry
      FROM latest l
      WHERE NOT (carry ? 'held')
        AND NOT EXISTS (SELECT FROM clockgrove.events e
          WHERE (e.tenant_id,e.timeline_id,e.partition_id)=(t,tl,l.partition_id)
            AND e.partition_sequence > l.covered_sequence AND e.partition_sequence <= l.head
            AND e.event_type IN (SELECT event_type FROM clockgrove.event_type_uses WHERE use='replayed'))
        AND NOT EXISTS (SELECT FROM clockgrove.rule_firings f
          WHERE (f.tenant_id,f.timeline_id,f.partition_id)=(t,tl,l.partition_id)
            AND f.disposition='pending' AND NOT EXISTS (SELECT FROM clockgrove.events e
              WHERE (e.tenant_id,e.timeline_id,e.partition_id,e.command_id)=(t,tl,l.partition_id,f.trigger_command_id)
                AND e.partition_sequence > l.head))
    )
    SELECT jsonb_set(jsonb_set(saved,'{cut,ruleBaseline,incomplete}','[]'),
      '{cut,ruleBaseline,carry}', (saved #> '{cut,ruleBaseline,carry}') || jsonb_object_agg(partition_id,carry))
    INTO saved FROM settled
    HAVING count(*) = jsonb_array_length(saved #> '{cut,ruleBaseline,incomplete}');
  END IF;
  PERFORM clockgrove.record_inspector_access(w,tl,s,NULL,'allow',
    CASE WHEN saved IS NULL THEN 'not-found' ELSE 'served' END,'journal');
  -- Membership is an access decision at opening. Never restore a departed player's access.
  RETURN jsonb_set(saved,'{cut,physicalMembershipHash}',to_jsonb(clockgrove.fork_member_hash(t,w,tl)));
END $$;
REVOKE ALL ON FUNCTION clockgrove.inspect_fork_point(text,text,text,text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.inspect_fork_point(text,text,text,text,text,bigint) TO clockgrove_runtime;
