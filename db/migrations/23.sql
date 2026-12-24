-- A partition's world is stored one row per thing and per-thing record (issue 1964, part 6). A command
-- writes only the rows it changed; `partition_states.document` keeps the rest of the world, its
-- header. Every stored state is split here with nothing lost: its rows and header hold exactly the
-- values its document held, so the state hash it carries still verifies.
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
ALTER TABLE ONLY clockgrove.partition_state_rows
    ADD CONSTRAINT partition_state_rows_pkey PRIMARY KEY (tenant_id, timeline_id, partition_id, collection, row_key);
ALTER TABLE ONLY clockgrove.partition_state_rows
    ADD CONSTRAINT partition_state_rows_state_fkey FOREIGN KEY (tenant_id, timeline_id, partition_id) REFERENCES clockgrove.partition_states(tenant_id, timeline_id, partition_id);
ALTER TABLE clockgrove.partition_state_rows ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON clockgrove.partition_state_rows USING (clockgrove.has_runtime_context(tenant_id)) WITH CHECK (clockgrove.has_runtime_context(tenant_id));
GRANT SELECT,INSERT,DELETE ON TABLE clockgrove.partition_state_rows TO clockgrove_runtime;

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
REVOKE ALL ON FUNCTION clockgrove.read_partition_rows(p_tenant text, p_timeline text, p_partition text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.read_partition_rows(p_tenant text, p_timeline text, p_partition text) TO clockgrove_runtime;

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
REVOKE ALL ON FUNCTION clockgrove.partitions_holding(p_tenant text, p_world text, p_timeline text, p_thing text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.partitions_holding(p_tenant text, p_world text, p_timeline text, p_thing text) TO clockgrove_runtime;

DROP FUNCTION clockgrove.lock_partition_states(text, text, text, text[]);
CREATE FUNCTION clockgrove.lock_partition_states(t text, w text, tl text, partitions text[]) RETURNS SETOF text
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  PERFORM 1 FROM clockgrove.timeline_partitions AS head
   WHERE head.tenant_id = t AND head.world_id = w AND head.timeline_id = tl
     AND head.partition_id = ANY (partitions)
   ORDER BY head.tenant_id, head.timeline_id, head.partition_id FOR KEY SHARE;
  RETURN QUERY SELECT state.partition_id FROM clockgrove.partition_states AS state
   WHERE state.tenant_id = t AND state.world_id = w AND state.timeline_id = tl
     AND state.partition_id = ANY (partitions)
   ORDER BY state.partition_id FOR UPDATE;
END $$;
REVOKE ALL ON FUNCTION clockgrove.lock_partition_states(t text, w text, tl text, partitions text[]) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.lock_partition_states(t text, w text, tl text, partitions text[]) TO clockgrove_runtime;

CREATE OR REPLACE FUNCTION clockgrove.world_process_deadline(p_document jsonb) RETURNS bigint
    LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $_$
DECLARE
  v_header jsonb;
  v_state jsonb;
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
  FOREACH v_section IN ARRAY ARRAY['processes', 'promises'] LOOP
    v_field := CASE WHEN v_section = 'processes' THEN 'nextAt' ELSE 'deadline' END;
    SELECT entry->1 INTO v_processes
      FROM jsonb_array_elements(v_state->1) AS entry WHERE entry->>0 = v_section;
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
      IF v_section = 'processes' AND v_next = '["null"]'::jsonb THEN CONTINUE; END IF;
      IF v_next IS NULL OR v_next->>0 IS DISTINCT FROM 'bigint'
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

-- A canonical node as `canonicalSerialize` writes it: jsonb's own text, without its spaces
-- (docs/adr/clockgrove-adr-sql-canonical-encoder.md).
CREATE FUNCTION pg_temp.node_text(p_node jsonb) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF jsonb_typeof(p_node) <> 'array' THEN RETURN p_node::text; END IF;
  RETURN '[' || coalesce((SELECT string_agg(pg_temp.node_text(item), ',' ORDER BY n)
    FROM jsonb_array_elements(p_node) WITH ORDINALITY AS items(item, n)), '') || ']';
END $$;

-- The hash the application records for a document: SHA-256 of its `canonicalBytes`.
CREATE FUNCTION pg_temp.document_hash(p_document jsonb) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT encode(sha256(convert_to(
    '["clockgrove-canonical-v1",' || pg_temp.node_text(p_document) || ']', 'UTF8')), 'hex')
$$;

-- A string's UTF-16 code units, which order as JavaScript orders the string.
CREATE FUNCTION pg_temp.utf16(p_text text) RETURNS integer[] LANGUAGE sql IMMUTABLE AS $$
  SELECT array_agg(unit ORDER BY n, half)
    FROM (SELECT n, ascii(letter) AS code
            FROM string_to_table(p_text, NULL) WITH ORDINALITY AS letters(letter, n)) AS points
    CROSS JOIN LATERAL (VALUES
      (1, CASE WHEN code < 65536 THEN code ELSE 55296 + ((code - 65536) >> 10) END),
      (2, CASE WHEN code >= 65536 THEN 56320 + ((code - 65536) & 1023) END)
    ) AS units(half, unit)
   WHERE unit IS NOT NULL
$$;

CREATE FUNCTION pg_temp.member(p_record jsonb, p_name text) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT entry->1 FROM jsonb_array_elements(p_record->1) AS entry WHERE entry->>0 = p_name
$$;

-- A record's member when it is a string that isn't empty, as JSON; only such a member keys a row.
CREATE FUNCTION pg_temp.name_text(p_record jsonb, p_name text) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT node->1 FROM (SELECT pg_temp.member(p_record, p_name) AS node) AS found
   WHERE node->>0 = 'string' AND node->>1 <> ''
$$;

-- A record node with one member put in place, or taken out when `p_value` is null; members stay in
-- the order `canonicalSerialize` gives their ASCII names.
CREATE FUNCTION pg_temp.with_member(p_record jsonb, p_name text, p_value jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_build_array('record', coalesce(jsonb_agg(entry ORDER BY (entry->>0) COLLATE "C"), '[]'::jsonb))
    FROM (SELECT entry FROM jsonb_array_elements(p_record->1) AS entry WHERE entry->>0 <> p_name
          UNION ALL SELECT jsonb_build_array(p_name, p_value) WHERE p_value IS NOT NULL) AS entries
$$;

-- The split `worldRows` makes (packages/kernel/src/live-world/world-rows.ts).
DO $$
DECLARE
  v_stored record;
  v_state jsonb;
  v_parent jsonb;
  v_items jsonb;
  v_document jsonb;
  v_rowed jsonb;
  v_ordered jsonb;
  v_place record;
  v_ascending boolean;
BEGIN
  FOR v_stored IN SELECT tenant_id, timeline_id, partition_id, document, document_hash FROM clockgrove.partition_states
  LOOP
    -- Only a test fixture's state holds no document.
    CONTINUE WHEN v_stored.document = '[]';
    -- The new hash must not vouch for a document its recorded hash refuses: that one stops the upgrade.
    IF pg_temp.document_hash(v_stored.document) IS DISTINCT FROM v_stored.document_hash THEN
      RAISE EXCEPTION 'stored state of partition % on timeline % does not match its document hash',
        v_stored.partition_id, v_stored.timeline_id USING ERRCODE = 'data_corrupted';
    END IF;
    v_state := pg_temp.member(v_stored.document, 'state');
    IF v_state IS NULL OR v_state->>0 IS DISTINCT FROM 'record' THEN
      RAISE EXCEPTION 'stored document of partition % on timeline % holds no state',
        v_stored.partition_id, v_stored.timeline_id USING ERRCODE = 'data_corrupted';
    END IF;
    v_rowed := '[]';
    v_ordered := '[]';
    FOR v_place IN SELECT * FROM (VALUES
      ('thing', 'entities', NULL, 'objectId'),
      ('wellbeing', 'wellbeing', 'entries', 'objectId'),
      ('plant', 'ecology', 'plants', 'objectId'),
      ('perishable', 'ecology', 'perishables', 'objectId'),
      ('water', 'ecology', 'waterHolders', 'objectId'),
      ('lifecycle', 'lifecycle', 'entries', 'objectId'),
      ('lineage', 'lifecycle', 'lineage', 'objectId'),
      ('asset-binding', 'assetBindings', NULL, 'bindingId'),
      ('surface-carried', 'surfaces', 'carried', NULL)
    ) AS places (collection, member, field, key)
    LOOP
      v_parent := CASE WHEN v_place.field IS NULL THEN v_state ELSE pg_temp.member(v_state, v_place.member) END;
      CONTINUE WHEN v_parent IS NULL OR v_parent->>0 IS DISTINCT FROM 'record';
      v_items := pg_temp.member(v_parent, coalesce(v_place.field, v_place.member));
      CONTINUE WHEN v_items IS NULL OR v_items->>0 IS DISTINCT FROM 'array';
      DROP TABLE IF EXISTS pg_temp.keyed;
      CREATE TEMP TABLE keyed AS
        SELECT n - 1 AS position, item AS value,
               CASE WHEN v_place.key IS NOT NULL THEN pg_temp.name_text(item, v_place.key) #>> '{}'
                 -- `JSON.stringify([objectId, channel])`
                 ELSE '[' || pg_temp.name_text(item, 'objectId')::text || ','
                   || pg_temp.name_text(item, 'channel')::text || ']' END AS row_key
          FROM jsonb_array_elements(v_items->1) WITH ORDINALITY AS items(item, n);
      -- A collection whose items lack a unique key stays in the header.
      CONTINUE WHEN EXISTS (SELECT 1 FROM pg_temp.keyed WHERE row_key IS NULL)
        OR (SELECT count(*) <> count(DISTINCT row_key COLLATE "C") FROM pg_temp.keyed);
      SELECT coalesce(bool_and(rank = position + 1), true) INTO v_ascending FROM (
        SELECT position, row_number() OVER (ORDER BY pg_temp.utf16(row_key)) AS rank
          FROM pg_temp.keyed) AS ranked;
      INSERT INTO clockgrove.partition_state_rows
        SELECT v_stored.tenant_id, v_stored.timeline_id, v_stored.partition_id, v_place.collection,
               row_key, value FROM pg_temp.keyed;
      v_rowed := v_rowed || jsonb_build_array(jsonb_build_array('string', v_place.collection));
      IF NOT v_ascending THEN
        INSERT INTO clockgrove.partition_state_rows
          SELECT v_stored.tenant_id, v_stored.timeline_id, v_stored.partition_id,
                 v_place.collection || '-rank', row_key, jsonb_build_array('integer', position::text)
            FROM pg_temp.keyed;
        v_ordered := v_ordered || jsonb_build_array(jsonb_build_array('string', v_place.collection));
      END IF;
      v_state := CASE WHEN v_place.field IS NULL THEN pg_temp.with_member(v_state, v_place.member, NULL)
        ELSE pg_temp.with_member(v_state, v_place.member,
          pg_temp.with_member(v_parent, v_place.field, NULL)) END;
    END LOOP;
    v_document := pg_temp.with_member(pg_temp.with_member(pg_temp.with_member(
      v_stored.document, 'state', NULL), 'version', '["integer","3"]'), 'header',
      jsonb_build_array('record', jsonb_build_array(
        jsonb_build_array('ordered', jsonb_build_array('array', v_ordered)),
        jsonb_build_array('rowed', jsonb_build_array('array', v_rowed)),
        jsonb_build_array('state', v_state))));
    UPDATE clockgrove.partition_states
       SET document = v_document, document_hash = pg_temp.document_hash(v_document)
     WHERE tenant_id = v_stored.tenant_id AND timeline_id = v_stored.timeline_id
       AND partition_id = v_stored.partition_id;
  END LOOP;
END $$;
DROP TABLE IF EXISTS pg_temp.keyed;
DROP FUNCTION pg_temp.with_member(jsonb, text, jsonb);
DROP FUNCTION pg_temp.name_text(jsonb, text);
DROP FUNCTION pg_temp.member(jsonb, text);
DROP FUNCTION pg_temp.utf16(text);
DROP FUNCTION pg_temp.document_hash(jsonb);
DROP FUNCTION pg_temp.node_text(jsonb);

ALTER TABLE clockgrove.partition_states DROP CONSTRAINT partition_states_document_version_check;
UPDATE clockgrove.partition_states SET document_version = 3;
ALTER TABLE clockgrove.partition_states
  ADD CONSTRAINT partition_states_document_version_check CHECK ((document_version = 3));
DROP INDEX clockgrove.partition_states_entity_lookup;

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
      v_visitor_decision IS NULL OR v_outcome <> 'rejected' OR v_denial NOT IN ('entry-denied','not-joined','policy-denied','unavailable','anchored','space-only',
      'invalid-input','invalid-crossing','wrong-placement','not-held','inaccessible','full','gift-refused','absent','group','unknown-target',
      'unknown-use','same-object','tool-unreachable','target-unreachable','tool-unsupported','target-unsupported',
      'missing-physics','unusable','already-opened','too-dark','not-light','state-condition',
      'not-media','unplayable','no-player')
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
      -- A place owner's batch steps from its own memory, so its acts leave the rows unread.
      'rows', CASE WHEN p_request @> '{"withoutRows": true}'::jsonb THEN NULL
        ELSE clockgrove.read_partition_rows(v_tenant, v_timeline, v_primary_partition) END,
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

CREATE OR REPLACE FUNCTION clockgrove.commit_place_batch(p_place jsonb, p_acts jsonb, p_failure_stage text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_tenant text := p_place->>'tenantId';
  v_world text := p_place->>'worldId';
  v_timeline text := p_place->>'timelineId';
  v_partition text := p_place->>'partitionId';
  v_state clockgrove.partition_states%ROWTYPE;
  v_head bigint;
  v_epoch integer;
  v_content text;
  v_act jsonb;
  v_begun jsonb;
  v_results jsonb := '[]'::jsonb;
BEGIN
  IF v_tenant IS NULL OR v_world IS NULL OR v_timeline IS NULL OR v_partition IS NULL
     OR jsonb_typeof(p_acts) IS DISTINCT FROM 'array' OR jsonb_array_length(p_acts) = 0
     OR p_place->>'generation' IS NULL OR p_place->>'revision' IS NULL
     OR p_place->>'headSequence' IS NULL THEN
    RAISE EXCEPTION 'malformed place batch' USING ERRCODE = '22023';
  END IF;
  IF p_failure_stage IS NOT NULL AND p_failure_stage <> 'before-commit' THEN
    RAISE EXCEPTION 'unknown place batch failure stage' USING ERRCODE = '22023';
  END IF;
  -- The place is read and locked under the first act's authorization, as its lone command would.
  PERFORM set_config('app.tenant_id', v_tenant, true),
          set_config('lock_timeout', coalesce(p_place->>'lockTimeoutMs', '3000') || 'ms', true),
          set_config('app.principal_id', p_acts#>>'{0,authority,principalId}', true),
          set_config('app.privacy_ceiling', p_acts#>>'{0,authority,privacyCeiling}', true),
          set_config('app.caller_kind', coalesce(p_acts#>>'{0,authority,callerKind}', ''), true),
          set_config('app.authentication_method',
            coalesce(p_acts#>>'{0,authority,authenticationMethod}', ''), true);
  SELECT head.head_sequence, head.routing_epoch INTO v_head, v_epoch
    FROM clockgrove.timeline_partitions AS head
   WHERE head.tenant_id = v_tenant AND head.timeline_id = v_timeline AND head.partition_id = v_partition
   FOR UPDATE;
  SELECT * INTO v_state FROM clockgrove.partition_states AS state
   WHERE state.tenant_id = v_tenant AND state.world_id = v_world AND state.timeline_id = v_timeline
     AND state.partition_id = v_partition
   FOR UPDATE;
  IF NOT FOUND OR v_head IS NULL THEN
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
  FOR v_act IN SELECT act FROM jsonb_array_elements(p_acts) AS acts(act) LOOP
    -- The fence above holds for this place only: every act must target it.
    IF v_act#>>'{begin,target,tenantId}' IS DISTINCT FROM v_tenant
       OR v_act#>>'{begin,target,worldId}' IS DISTINCT FROM v_world
       OR v_act#>>'{begin,target,timelineId}' IS DISTINCT FROM v_timeline
       OR v_act#>>'{begin,route,partitionId}' IS DISTINCT FROM v_partition THEN
      RAISE EXCEPTION 'place act outside its place' USING ERRCODE = '22023';
    END IF;
    PERFORM set_config('app.principal_id', v_act#>>'{authority,principalId}', true),
            set_config('app.privacy_ceiling', v_act#>>'{authority,privacyCeiling}', true),
            set_config('app.world_step', '', true), set_config('app.world_step_timeline', '', true),
            set_config('app.caller_kind', coalesce(v_act#>>'{authority,callerKind}', ''), true),
            set_config('app.authentication_method',
              coalesce(v_act#>>'{authority,authenticationMethod}', ''), true);
    IF v_act#>>'{authority,correlationId}' IS NOT NULL THEN
      PERFORM set_config('application_name', v_act#>>'{authority,correlationId}', true);
    END IF;
    PERFORM set_config('app.trace_id', coalesce(v_act#>>'{authority,traceId}', ''), true);
    v_begun := clockgrove.begin_command(decode(v_act->>'commandBytes', 'hex'),
      (v_act->'begin') || '{"withoutRows": true}'::jsonb);
    IF v_begun->>'status' IS DISTINCT FROM 'begun' THEN
      RAISE EXCEPTION 'place act already decided' USING ERRCODE = 'CG041',
        DETAIL = v_act#>>'{begin,commandId}';
    END IF;
    IF v_begun#>>'{aggregate,revision}' IS DISTINCT FROM v_act->>'basisRevision' THEN
      RAISE EXCEPTION 'place_stale' USING ERRCODE = 'CG040',
        DETAIL = jsonb_build_object('revision', v_begun#>>'{aggregate,revision}')::text;
    END IF;
    -- What the act's routine decisions read, under the world owner's ceiling, before its append.
    IF v_act ? 'cognition' THEN
      PERFORM set_config('app.privacy_ceiling', v_act#>>'{authority,ownerCeiling}', true),
              set_config('app.world_step', v_world, true),
              set_config('app.world_step_timeline', v_timeline, true);
      INSERT INTO clockgrove.decision_utility_inputs
        (tenant_id, timeline_id, partition_id, command_id, draft_index, principal_id,
         authority_decision_id, document, input_hash)
      SELECT v_tenant, v_timeline, v_partition, v_act#>>'{begin,commandId}', (capture.ordinal - 1)::integer,
             v_act#>>'{authority,principalId}', v_act#>>'{begin,authorityDecision,authorityDecisionId}',
             (capture.item->>'document')::json, capture.item->>'hash'
        FROM jsonb_array_elements(v_act#>'{cognition,captures}') WITH ORDINALITY AS capture(item, ordinal);
      INSERT INTO clockgrove.decision_cognition_reads
        (tenant_id, timeline_id, partition_id, command_id, draft_index, object_id, simulation_time,
         privacy_class, document_version, document, reads_hash, principal_id, authority_decision_id)
      SELECT v_tenant, v_timeline, v_partition, v_act#>>'{begin,commandId}', item.draft_index,
             item.object_id, item.simulation_time::bigint, 'private_cognition', item.document_version,
             item.document, item.reads_hash, v_act#>>'{authority,principalId}',
             v_act#>>'{begin,authorityDecision,authorityDecisionId}'
        FROM jsonb_to_recordset(v_act#>'{cognition,records}') AS item(draft_index integer,
             object_id text, simulation_time text, document_version integer, document jsonb,
             reads_hash text);
      PERFORM set_config('app.privacy_ceiling', v_act#>>'{authority,privacyCeiling}', true),
              set_config('app.world_step', '', true), set_config('app.world_step_timeline', '', true);
    END IF;
    v_results := v_results || jsonb_build_array(clockgrove.append_command(v_act->'append'));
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
  IF p_failure_stage = 'before-commit' THEN
    RAISE EXCEPTION 'injected failure before place batch commit';
  END IF;
  RETURN v_results;
END;
$$;

CREATE OR REPLACE FUNCTION clockgrove.actor_death_recorded(t text,w text,tl text,a text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
 SELECT (EXISTS (SELECT 1 FROM clockgrove.events e WHERE e.tenant_id=t AND e.world_id=w
   AND e.timeline_id=tl AND e.event_type='lifecycle.died' AND e.payload->>'lifecycleActorId'=a)
 OR EXISTS (SELECT 1 FROM clockgrove.fork_manifests cut
   JOIN clockgrove.events e ON (e.tenant_id,e.world_id,e.timeline_id)=(t,w,cut.parent_timeline_id)
     AND e.event_type='lifecycle.died' AND e.payload->>'lifecycleActorId'=a
   WHERE (cut.tenant_id,cut.world_id,cut.branch_timeline_id)=(t,w,tl)
     AND EXISTS (SELECT 1 FROM jsonb_array_elements(cut.manifest->'partitionHeads') head
       WHERE head->>'partitionId'=e.partition_id AND e.partition_sequence<=(head->>'headSequence')::bigint))
 OR EXISTS (SELECT 1 FROM clockgrove.partition_states physical
   JOIN clockgrove.partition_state_rows held USING (tenant_id,timeline_id,partition_id)
   WHERE (physical.tenant_id,physical.world_id,physical.timeline_id)=(t,w,tl)
     AND held.collection='thing' AND held.row_key=a
     AND held.value @> '["record",[["lifecycle",["record",[["status",["string","dead"]]]]]]]'::jsonb))
$$;

CREATE OR REPLACE FUNCTION clockgrove.execute_field_guide_operation(t text,w text,tl text,sp text,a text,s text,m text,p jsonb,c text,decision text,payload jsonb,ph text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
DECLARE operation clockgrove.field_guide_operations%ROWTYPE; f clockgrove.conversation_turn_fibers%ROWTYPE;
 cap text:=p->>'capability'; args jsonb:=p->'input'; result jsonb; code text; author text; event_type text;
 attribution jsonb; command_bytes bytea; simulation bigint; sequence bigint; share jsonb; captured_reading jsonb;
BEGIN
 SELECT prior.outcome INTO result FROM clockgrove.field_guide_operations prior
 JOIN clockgrove.conversation_turn_fibers fiber USING (tenant_id,session_id,message_id)
 WHERE (prior.tenant_id,prior.session_id,prior.message_id,prior.proposal_artifact_id)=(t,s,m,fiber.proposal_artifact_id)
   AND (fiber.world_id,fiber.timeline_id,fiber.actor_id,fiber.principal_id)=(w,tl,a,clockgrove.runtime_principal_id())
   AND prior.proposal=p AND prior.principal_id=clockgrove.runtime_principal_id()
   AND (prior.command_id,prior.payload,prior.payload_hash)=(c,$11,ph)
   AND prior.outcome IS NOT NULL AND cap<>'guide.read' AND clockgrove.runtime_conversation_participant(t,s);
 IF FOUND THEN RETURN result; END IF;
 -- The submitting connection holds only the fiber. Fence physical death before locking the
 -- session here, and retain both locks until this effect commits on this connection.
 PERFORM 1 FROM clockgrove.lock_partition_states(t,w,tl,ARRAY(
   SELECT physical.partition_id FROM clockgrove.partition_states physical
   JOIN clockgrove.conversation_sessions session USING (tenant_id,world_id,timeline_id)
   WHERE (session.tenant_id,session.world_id,session.timeline_id,session.session_id,session.actor_id)=(t,w,tl,s,a)
     AND (physical.partition_id=session.partition_id
       OR physical.partition_id IN (SELECT clockgrove.partitions_holding(t,w,tl,a)))));
 PERFORM 1 FROM clockgrove.conversation_sessions session
 WHERE (session.tenant_id,session.world_id,session.timeline_id,session.session_id,session.actor_id)=(t,w,tl,s,a)
   AND session.state IN ('active','archived') FOR NO KEY UPDATE;
 IF NOT FOUND OR NOT clockgrove.runtime_actor_memory_reader(t,w,tl,a) THEN
   RETURN jsonb_build_object('refused','conversation_not_active');
 END IF;
 -- KEY SHARE remains compatible with recordCommand's cancellation fence.
 SELECT * INTO f FROM clockgrove.conversation_turn_fibers WHERE (tenant_id,session_id,message_id)=(t,s,m) FOR KEY SHARE;
 IF NOT FOUND OR (f.world_id,f.timeline_id,f.actor_id,f.principal_id) IS DISTINCT FROM (w,tl,a,clockgrove.runtime_principal_id())
   OR NOT clockgrove.runtime_conversation_participant(t,s) THEN RETURN jsonb_build_object('refused','not_granted'); END IF;
 SELECT * INTO operation FROM clockgrove.field_guide_operations
   WHERE (tenant_id,session_id,message_id,proposal_artifact_id)=(t,s,m,f.proposal_artifact_id) FOR UPDATE;
 IF NOT FOUND OR operation.proposal IS DISTINCT FROM p OR operation.principal_id<>clockgrove.runtime_principal_id() THEN
   RETURN jsonb_build_object('refused','proposal_mismatch'); END IF;
 IF operation.outcome IS NOT NULL AND cap<>'guide.read' THEN RETURN operation.outcome; END IF;
 IF f.phase IN ('completed','rejected','cancelled','failed','abandoned') THEN RETURN jsonb_build_object('refused','not_granted'); END IF;
 IF (operation.command_id,operation.payload,operation.payload_hash) IS DISTINCT FROM (c,payload,ph) THEN RETURN jsonb_build_object('refused','proposal_mismatch'); END IF;
 IF NOT EXISTS (SELECT 1 FROM clockgrove.conversation_sessions session WHERE (session.tenant_id,session.session_id,session.space_id)=(t,s,sp)) THEN RETURN jsonb_build_object('refused','not_granted'); END IF;
 IF cap='guide.read' THEN
   result:=clockgrove.read_shared_field_guide(t,w,tl,s,a,args->>'documentId',(args->>'version')::integer,(args->>'citationOrdinal')::integer);
   IF NOT result ? 'refused' AND NOT args ? 'citationOrdinal' THEN
     SELECT jsonb_build_object('grantEventId',sharing.event_id,'grantRevision',sharing.actor_sequence,
       'documentId',args->>'documentId','version',(args->>'version')::integer,
       'authorActorId',sharing.actor_id,'sequence',physical.covered_head_sequence,
       'simulationTime',physical.simulation_time,'spaceId',sp,
       'claims',coalesce((SELECT jsonb_build_array(jsonb_build_object('subjectId',belief.payload->'proposition'->>'subject','relation',belief.payload->'proposition'->>'relation'))
         FROM clockgrove.actor_document_versions edition,
           LATERAL jsonb_array_elements(edition.summary_evidence->'sentences') WITH ORDINALITY sentence(value,n),
           LATERAL jsonb_array_elements_text(sentence.value->'cites') WITH ORDINALITY citation(value,n),
           clockgrove.cognitive_events belief
         WHERE (edition.tenant_id,edition.document_id,edition.version)=(t,args->>'documentId',(args->>'version')::integer)
           AND (belief.tenant_id,belief.world_id,belief.timeline_id,belief.actor_id,belief.event_id)=(t,w,tl,sharing.actor_id,citation.value)
           AND belief.event_type='BeliefRevised' AND belief.payload->>'status'='active'
           AND ((belief.payload->'proposition'->>'relation'='shelters'
             AND sentence.value->>'text'='Shelter in '||(belief.payload->'proposition'->>'subject')||'.')
             OR (belief.payload->'proposition'->>'relation'='relieves-hunger'
             AND sentence.value->>'text'='Food in '||(belief.payload->'proposition'->>'subject')||'.'))
         ORDER BY sentence.n,citation.n LIMIT 1),'[]'::jsonb)) INTO captured_reading
     FROM clockgrove.cognitive_events sharing, clockgrove.partition_states physical
     WHERE (sharing.tenant_id,sharing.world_id,sharing.timeline_id,sharing.event_type)=(t,w,tl,'FieldGuideShared')
       AND sharing.payload->>'documentId'=args->>'documentId' AND sharing.payload->'version'=args->'version'
       AND sharing.payload->'recipientActorIds' ? a
       AND NOT EXISTS (SELECT 1 FROM clockgrove.cognitive_events revoke WHERE
         (revoke.tenant_id,revoke.world_id,revoke.timeline_id,revoke.event_type)=(t,w,tl,'FieldGuideShareRevoked')
         AND revoke.payload->>'shareId'=sharing.payload->>'shareId')
       AND (physical.tenant_id,physical.world_id,physical.timeline_id,physical.space_id)=(t,w,tl,sp)
     -- Fence the read receipt before the next physical commit can schedule its perception pass.
     ORDER BY sharing.actor_sequence DESC LIMIT 1 FOR SHARE OF physical;
   END IF;
   UPDATE clockgrove.field_guide_operations SET outcome=result,reading=coalesce(operation.reading,captured_reading)
     WHERE (tenant_id,session_id,message_id,proposal_artifact_id)=(t,s,m,f.proposal_artifact_id);
   RETURN result;
 END IF;
 IF cap NOT IN ('guide.share','guide.revoke') OR NOT clockgrove.guide_session_actor(t,w,tl,s,a,cap) THEN code:='not_granted'; END IF;
 IF cap='guide.share' THEN
   IF jsonb_typeof(args->'audienceActorIds') IS DISTINCT FROM 'array'
     OR jsonb_typeof(args->'recipientActorIds') IS DISTINCT FROM 'array' THEN code:='invalid_input';
   ELSIF jsonb_array_length(args->'audienceActorIds') NOT BETWEEN 1 AND 64
     OR jsonb_array_length(args->'recipientActorIds') NOT BETWEEN 1 AND 64
     OR (SELECT count(*)<>count(DISTINCT value) FROM jsonb_array_elements_text(args->'audienceActorIds'))
     OR (SELECT count(*)<>count(DISTINCT value) FROM jsonb_array_elements_text(args->'recipientActorIds')) THEN code:='invalid_input';
   ELSIF NOT ((args->'audienceActorIds') @> (args->'recipientActorIds')) THEN code:='outside_declared_audience';
   ELSIF NOT EXISTS (SELECT 1 FROM clockgrove.actor_documents d JOIN clockgrove.actor_document_versions v
       ON (v.tenant_id,v.document_id)=(d.tenant_id,d.document_id)
       WHERE (d.tenant_id,d.world_id,d.timeline_id,d.actor_id,d.document_id,d.kind)=(t,w,tl,a,args->>'documentId','field-guide')
         AND v.version=(args->>'version')::integer
         AND d.state='active' AND v.state='active' AND NOT v.summary_withheld
         AND clockgrove.field_guide_sources_retained(t,w,tl,d.document_id,v.version)) THEN code:='guide_not_found';
   ELSIF EXISTS (SELECT 1 FROM jsonb_array_elements_text(args->'audienceActorIds') recipient
     WHERE NOT EXISTS (SELECT 1 FROM clockgrove.partitions_holding(t,w,tl,recipient))) THEN code:='audience_not_in_world'; END IF;
   event_type:='FieldGuideShared';
   IF payload-'shareId'-'provenance' IS DISTINCT FROM args OR payload->>'shareId'<>c THEN code:='invalid_input'; END IF;
 ELSE
   SELECT e.payload INTO share FROM clockgrove.cognitive_events e
    WHERE (e.tenant_id,e.world_id,e.timeline_id,e.actor_id,e.event_type)=(t,w,tl,a,'FieldGuideShared') AND e.payload->>'shareId'=args->>'shareId';
   IF NOT FOUND THEN code:=coalesce(code,'share_not_found'); END IF;
   event_type:='FieldGuideShareRevoked';
   IF payload-'provenance' IS DISTINCT FROM args THEN code:='invalid_input'; END IF;
 END IF;
 IF payload->'provenance'->>'ownerActorId' IS DISTINCT FROM a THEN code:='invalid_input'; END IF;
 attribution:=jsonb_build_object('principalId',clockgrove.runtime_principal_id(),'effectiveActorId',a,'causalRootActionId',c);
 command_bytes:=convert_to(p::text,'UTF8');
 INSERT INTO clockgrove.command_receipts(tenant_id,command_id,request_hash,command_bytes,target_address,routed_space_id,status,provenance,attribution,action_id,correlation_id,expected)
 VALUES(t,c,'sha256:'||encode(sha256(command_bytes),'hex'),command_bytes,
   jsonb_build_object('version',1,'tenantId',t,'worldId',w,'timelineId',tl,'kind','space','id',sp),sp,'pending','attributed',attribution,c,c,'{}');
 INSERT INTO clockgrove.authority_decisions(tenant_id,authority_decision_id,command_id,outcome,world_id,timeline_id,action_id,attribution,inputs,reason_code)
 VALUES(t,decision,c,CASE WHEN code IS NULL THEN 'allow' ELSE 'deny' END,w,tl,c,attribution,
   jsonb_build_object('principalId',clockgrove.runtime_principal_id(),'capability',cap,'privacyCeiling',jsonb_build_object('allowedCategories',jsonb_build_array('private_cognition'))),code);
 IF code IS NULL THEN
   PERFORM pg_advisory_xact_lock(hashtextextended('cognitive:'||t||':'||w||':'||tl||':'||a,0));
   SELECT coalesce(max(actor_sequence),0)+1 INTO sequence FROM clockgrove.cognitive_events WHERE (tenant_id,world_id,timeline_id,actor_id)=(t,w,tl,a);
   SELECT simulation_time INTO simulation FROM clockgrove.partition_states WHERE (tenant_id,world_id,timeline_id,space_id)=(t,w,tl,sp);
   INSERT INTO clockgrove.cognitive_events(tenant_id,world_id,timeline_id,actor_id,actor_sequence,event_id,event_type,schema_version,simulation_time,privacy_class,payload,payload_hash,principal_id,command_id,authority_decision_id)
   VALUES(t,w,tl,a,sequence,c||':event',event_type,1,coalesce(simulation,0),'private_cognition',payload,ph,clockgrove.runtime_principal_id(),c,decision);
   result:=jsonb_build_object('shareId',CASE WHEN cap='guide.share' THEN c ELSE args->>'shareId' END,'eventId',c||':event');
 ELSE result:=jsonb_build_object('refused',code); END IF;
 UPDATE clockgrove.command_receipts SET status=CASE WHEN code IS NULL THEN 'committed' ELSE 'rejected' END,
   authority_decision_id=decision,committed_at=statement_timestamp() WHERE tenant_id=t AND command_id=c;
 UPDATE clockgrove.field_guide_operations SET outcome=result
   WHERE (tenant_id,session_id,message_id,proposal_artifact_id)=(t,s,m,f.proposal_artifact_id);
 RETURN result;
END $$;

CREATE OR REPLACE FUNCTION clockgrove.retire_physical_branch(p_tenant text,p_world text,p_branch text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  child_schema text;
  child_table text;
  fk text;
  physical regclass[] := ARRAY[
    'clockgrove.event_dispatches','clockgrove.inspector_accesses','clockgrove.runtime_operator_actions',
    'clockgrove.rule_firings','clockgrove.rule_pass_cursors','clockgrove.graph_evidence','clockgrove.graph_edges',
    'clockgrove.graph_nodes','clockgrove.events','clockgrove.fork_manifests','clockgrove.authority_decisions',
    'clockgrove.command_receipts','clockgrove.clock_admissions','clockgrove.partition_schedules','clockgrove.snapshots',
    'clockgrove.artifact_references','clockgrove.partition_state_rows','clockgrove.partition_states','clockgrove.streams',
    'clockgrove.timeline_partitions','clockgrove.world_modes','clockgrove.world_memberships','clockgrove.timelines'
  ]::regclass[];
BEGIN
  IF p_tenant IS DISTINCT FROM clockgrove.runtime_tenant_id() OR NOT EXISTS (
    SELECT 1 FROM clockgrove.tenant_principals p WHERE p.tenant_id=p_tenant AND p.system_world_id=p_world
      AND p.principal_id=clockgrove.runtime_principal_id()) THEN
    RAISE EXCEPTION 'branch retirement requires the registered world system principal' USING ERRCODE='42501';
  END IF;
  PERFORM 1 FROM clockgrove.timelines b WHERE b.tenant_id=p_tenant AND b.world_id=p_world AND b.timeline_id=p_branch
    AND b.kind='branch' AND b.state='archived' AND b.retired_at IS NULL AND b.archived_at <= statement_timestamp()-interval '7 days'
    FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN false; END IF;
  -- The usual protected roots are known before any physical cleanup. Other features can
  -- retain a physical record through a foreign key without registering a second ownership list.
  IF NOT EXISTS (SELECT 1 FROM clockgrove.conversation_sessions WHERE (tenant_id,world_id,timeline_id)=(p_tenant,p_world,p_branch))
     AND NOT EXISTS (SELECT 1 FROM clockgrove.delivery_consent WHERE (tenant_id,world_id,timeline_id)=(p_tenant,p_world,p_branch))
     AND NOT EXISTS (SELECT 1 FROM clockgrove.usage_events WHERE (tenant_id,world_id,timeline_id)=(p_tenant,p_world,p_branch)) THEN
    BEGIN
      DELETE FROM clockgrove.event_dispatches WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      DELETE FROM clockgrove.inspector_accesses WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      DELETE FROM clockgrove.runtime_operator_actions WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      DELETE FROM clockgrove.rule_firings WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      DELETE FROM clockgrove.rule_pass_cursors WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      -- The journal commits its public world graph in the same transaction. Retire its citations first.
      DELETE FROM clockgrove.graph_evidence WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      DELETE FROM clockgrove.graph_edges WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      DELETE FROM clockgrove.graph_nodes WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      DELETE FROM clockgrove.events WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      -- The originating fork receipt and decision are live; only its branch-owned manifest is retired.
      DELETE FROM clockgrove.fork_manifests WHERE tenant_id=p_tenant AND world_id=p_world AND branch_timeline_id=p_branch;
      WITH decisions AS (
        DELETE FROM clockgrove.authority_decisions WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch
      ) DELETE FROM clockgrove.command_receipts WHERE tenant_id=p_tenant
          AND target_address->>'worldId'=p_world AND target_address->>'timelineId'=p_branch;
      DELETE FROM clockgrove.clock_admissions WHERE tenant_id=p_tenant AND timeline_id=p_branch;
      DELETE FROM clockgrove.partition_schedules WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      DELETE FROM clockgrove.snapshots WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      DELETE FROM clockgrove.artifact_references WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      DELETE FROM clockgrove.partition_state_rows WHERE tenant_id=p_tenant AND timeline_id=p_branch;
      DELETE FROM clockgrove.partition_states WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      DELETE FROM clockgrove.streams WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      DELETE FROM clockgrove.timeline_partitions WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      DELETE FROM clockgrove.world_modes WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      DELETE FROM clockgrove.world_memberships WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      DELETE FROM clockgrove.timelines WHERE tenant_id=p_tenant AND world_id=p_world AND timeline_id=p_branch;
      RETURN true;
    EXCEPTION WHEN foreign_key_violation THEN
      -- PostgreSQL has already rolled the whole physical sweep back to this savepoint.
      -- Only an actual incoming FK from a separately owned table completes retained retirement.
      GET STACKED DIAGNOSTICS child_schema=SCHEMA_NAME, child_table=TABLE_NAME, fk=CONSTRAINT_NAME;
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint c JOIN pg_class child ON child.oid=c.conrelid
          JOIN pg_namespace n ON n.oid=child.relnamespace
         WHERE c.contype='f' AND c.conname=fk AND n.nspname=child_schema AND child.relname=child_table
           AND c.confrelid=ANY(physical) AND NOT (c.conrelid=ANY(physical))
      ) THEN RAISE; END IF;
    END;
  END IF;
  UPDATE clockgrove.timelines SET retired_at=statement_timestamp()
    WHERE (tenant_id,world_id,timeline_id)=(p_tenant,p_world,p_branch);
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION clockgrove.guard_conversation_session() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  member text;
  placed_space text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- Serialize admission with canonical physical commits, before reading death history.
    -- The row's foreign key then key-shares the head, which this lock order already holds.
    PERFORM 1 FROM clockgrove.lock_partition_states(NEW.tenant_id, NEW.world_id, NEW.timeline_id, ARRAY(
      SELECT physical.partition_id FROM clockgrove.partition_states AS physical
      WHERE physical.tenant_id=NEW.tenant_id AND physical.world_id=NEW.world_id
        AND physical.timeline_id=NEW.timeline_id AND (physical.partition_id=NEW.partition_id OR EXISTS (SELECT 1 FROM clockgrove.partition_state_rows AS held
          WHERE (held.tenant_id,held.timeline_id,held.partition_id)=(physical.tenant_id,physical.timeline_id,physical.partition_id)
            AND held.collection='thing' AND held.row_key=NEW.actor_id))));
    IF clockgrove.actor_death_recorded(NEW.tenant_id,NEW.world_id,NEW.timeline_id,NEW.actor_id) THEN
      RAISE EXCEPTION 'a dead actor cannot start a session' USING ERRCODE = 'CG023';
    END IF;
    IF NEW.state <> 'active' OR NEW.message_count <> 0 OR NEW.title_artifact_id IS NOT NULL THEN
      RAISE EXCEPTION 'a session starts active, empty and untitled' USING ERRCODE = 'CG020';
    END IF;
    -- A session addresses an actor the timeline places in its own space, and is opened by a caller
    -- who may act there (issue 1236): runtime_space_caller, against the actor's space, so an actor
    -- placed nowhere is addressed only by the world's system principal or a caller world-wide on the
    -- timeline, as its private rows are. The participant paths re-check it against the session's space.
    -- With a tenant but no principal the check refuses; a role that bypasses row security, with no
    -- tenant context, is outside it.
    SELECT placed.space_id INTO placed_space
      FROM clockgrove.space_placements(NEW.tenant_id, NEW.world_id, NEW.timeline_id) AS placed
     WHERE placed.actor_id = NEW.actor_id;
    IF placed_space IS DISTINCT FROM NEW.space_id AND placed_space IS NOT NULL THEN
      RAISE EXCEPTION 'conversation not found: a session addresses an actor in its own space'
        USING ERRCODE = 'P0002';
    END IF;
    IF clockgrove.runtime_tenant_id() IS NOT NULL AND NOT clockgrove.runtime_space_caller(
         NEW.tenant_id, NEW.world_id, NEW.timeline_id, placed_space) THEN
      RAISE EXCEPTION 'conversation not found: the caller is no member of the session''s space'
        USING ERRCODE = 'P0002';
    END IF;
    IF NEW.wake_of IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM clockgrove.conversation_sessions AS configured
       WHERE configured.tenant_id = NEW.tenant_id AND configured.session_id = NEW.wake_of
         AND configured.world_id = NEW.world_id AND configured.timeline_id = NEW.timeline_id
         AND configured.space_id = NEW.space_id AND configured.actor_id = NEW.actor_id
         AND configured.channel = NEW.channel AND configured.voice_mode = NEW.voice_mode
    ) THEN
      RAISE EXCEPTION 'a wake session belongs to a session of the same actor and space'
        USING ERRCODE = 'CG020';
    END IF;
    IF NEW.wake_of IS NULL THEN
      FOR member IN
        SELECT participant.principal_id FROM clockgrove.conversation_participants AS participant
         WHERE participant.tenant_id = NEW.tenant_id AND participant.session_id = NEW.session_id
         ORDER BY participant.principal_id
      LOOP
        PERFORM pg_advisory_xact_lock(hashtext(
          'conversation:' || NEW.tenant_id || ':' || member || ':' || NEW.world_id || ':'
          || NEW.timeline_id
        ));
        IF (SELECT count(*) FROM clockgrove.conversation_sessions AS open
              JOIN clockgrove.conversation_participants AS participant
                ON participant.tenant_id = open.tenant_id
               AND participant.session_id = open.session_id
             WHERE open.tenant_id = NEW.tenant_id AND participant.principal_id = member
               AND open.world_id = NEW.world_id AND open.timeline_id = NEW.timeline_id
               AND open.wake_of IS NULL
               AND open.state <> 'deleted') >= 100 THEN
          RAISE EXCEPTION 'conversation session limit reached' USING ERRCODE = 'CG021';
        END IF;
      END LOOP;
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.state = 'deleted' THEN
    RAISE EXCEPTION 'a deleted session never changes' USING ERRCODE = 'CG020';
  END IF;
  IF NEW.state IN ('locked', 'deleted') THEN
    -- Before the session changes, its pending receipts still have a valid target. Delivery
    -- admission holds a share lock on this row, so none can miss this terminal disposition.
    UPDATE clockgrove.deliveries
       SET status = 'rejected', receipt = receipt || jsonb_build_object(
         'status', 'rejected', 'reason', CASE
           WHEN NEW.state = 'locked' OR OLD.state = 'locked'
             OR clockgrove.actor_death_recorded(
               NEW.tenant_id, NEW.world_id, NEW.timeline_id, NEW.actor_id)
           THEN 'actor_dead' ELSE 'policy_changed' END, 'sink', NULL,
         'effectiveUrgency', request->>'urgency',
         'evaluatedAt', to_char(statement_timestamp() AT TIME ZONE 'UTC',
                                'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
     WHERE tenant_id = NEW.tenant_id AND session_id = NEW.session_id AND status = 'delayed';
  END IF;
  IF NEW.message_count < OLD.message_count
     OR (NEW.message_count > OLD.message_count AND OLD.state <> 'active') THEN
    RAISE EXCEPTION 'messages only grow, and only in an active session' USING ERRCODE = 'CG020';
  END IF;
  RETURN NEW;
END;
$$;
