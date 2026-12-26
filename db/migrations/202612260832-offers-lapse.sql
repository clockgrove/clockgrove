-- An open offer of a trade lapses, by the world's time or once a side is gone (issue 2197).
INSERT INTO clockgrove.event_type_uses (event_type, use) VALUES ('trade.lapsed', 'replayed');

-- An offer's deadline wakes its world, as a claim's does.
CREATE OR REPLACE FUNCTION clockgrove.world_process_deadline(p_document jsonb) RETURNS bigint
    LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $_$
DECLARE
  v_header jsonb;
  v_state jsonb;
  v_elements jsonb;
  v_exposure numeric;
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
  SELECT entry->1 INTO v_elements
    FROM jsonb_array_elements(v_state->1) AS entry WHERE entry->>0 = 'elements';
  IF v_elements IS NOT NULL THEN
    SELECT sum((entry->1->>1)::bigint) INTO v_exposure
      FROM jsonb_array_elements(v_elements->1) AS entry
      WHERE entry->>0 IN ('integratedAt', 'intervalMs') AND entry->1->>0 = 'bigint'
      HAVING count(*) = 2;
    IF v_exposure IS NULL THEN
      RAISE EXCEPTION 'malformed material deadline' USING ERRCODE = '22023';
    END IF;
    IF v_exposure <= 9223372036854775807 THEN v_min := v_exposure::bigint; END IF;
  END IF;
  FOREACH v_section IN ARRAY ARRAY['processes', 'promises', 'claims', 'orders', 'trades'] LOOP
    v_field := CASE WHEN v_section IN ('processes', 'orders') THEN 'nextAt' ELSE 'deadline' END;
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
      IF v_field = 'nextAt' AND v_next = '["null"]'::jsonb THEN CONTINUE; END IF;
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

-- An offer open when this runs stands for a day from when it was made, as its events now fold.
-- As 202612251411 writes them: a stored state is a canonical node, hashed with its rows.
CREATE FUNCTION pg_temp.node_text(p_node jsonb) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF jsonb_typeof(p_node) <> 'array' THEN RETURN p_node::text; END IF;
  RETURN '[' || coalesce((SELECT string_agg(pg_temp.node_text(item), ',' ORDER BY n)
    FROM jsonb_array_elements(p_node) WITH ORDINALITY AS items(item, n)), '') || ']';
END $$;

CREATE FUNCTION pg_temp.node_hash(p_node jsonb) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT encode(sha256(convert_to('["clockgrove-canonical-v1",' || pg_temp.node_text(p_node) || ']', 'UTF8')), 'hex')
$$;

CREATE FUNCTION pg_temp.member(p_record jsonb, p_name text) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT entry->1 FROM jsonb_array_elements(p_record->1) AS entry WHERE entry->>0 = p_name
$$;

CREATE FUNCTION pg_temp.with_member(p_record jsonb, p_name text, p_value jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_build_array('record', coalesce(jsonb_agg(entry ORDER BY (entry->>0) COLLATE "C"), '[]'::jsonb))
    FROM (SELECT entry FROM jsonb_array_elements(p_record->1) AS entry WHERE entry->>0 <> p_name
          UNION ALL SELECT jsonb_build_array(p_name, p_value) WHERE p_value IS NOT NULL) AS entries
$$;

-- When the open offer `p_trade` of a stored state was made: by the last event that made an offer of that
-- id on its timeline, up to what the state covers, or else on the nearest timeline it was forked from,
-- up to that fork's cut. An id is free again once its offer ends, so the last one is the open one.
CREATE FUNCTION pg_temp.offered_at(t text, w text, tl text, p text, p_covered bigint, p_trade text) RETURNS bigint LANGUAGE sql AS $$
  WITH RECURSIVE lineage(timeline_id, through, depth) AS (
    SELECT tl, p_covered, 0
    UNION ALL
    SELECT manifest.parent_timeline_id, least(lineage.through, (head->>'headSequence')::bigint), lineage.depth + 1
      FROM lineage JOIN clockgrove.fork_manifests AS manifest
        ON (manifest.tenant_id, manifest.world_id, manifest.branch_timeline_id) = (t, w, lineage.timeline_id)
      CROSS JOIN LATERAL jsonb_array_elements(manifest.manifest->'partitionHeads') AS head
     WHERE head->>'partitionId' = p
  )
  SELECT e.simulation_time
    FROM lineage JOIN clockgrove.events AS e
      ON (e.tenant_id, e.world_id, e.timeline_id, e.partition_id) = (t, w, lineage.timeline_id, p)
     AND e.partition_sequence <= lineage.through
   WHERE CASE e.event_type
           WHEN 'trade.offered' THEN
             pg_temp.member(pg_temp.member(e.payload->'kernelEvent', 'payload'), 'tradeId')->>1
           WHEN 'visitor.commons' THEN
             CASE WHEN e.payload #>> '{fact,action}' = 'trade-offer' THEN e.payload #>> '{fact,offer,tradeId}' END
         END = p_trade
   ORDER BY lineage.depth, e.partition_sequence DESC LIMIT 1
$$;

CREATE FUNCTION pg_temp.state_hash(t text, tl text, p text, p_document jsonb) RETURNS text LANGUAGE sql AS $$
  WITH header AS (
    SELECT pg_temp.member(p_document, 'header') AS node
  ), sums AS (
    SELECT sum(('0x' || pg_temp.node_hash(jsonb_build_array('array', jsonb_build_array(
             jsonb_build_array('string', collection), jsonb_build_array('string', row_key), value))))::numeric)
             % 115792089237316195423570985008687907853269984665640564039457584007913129639936 AS total
      FROM (SELECT collection, row_key, value FROM clockgrove.partition_state_rows
             WHERE (tenant_id, timeline_id, partition_id) = (t, tl, p)
            UNION ALL
            SELECT 'world', 'header', pg_temp.with_member(node, 'state', pg_temp.with_member(pg_temp.with_member(
              pg_temp.member(node, 'state'), 'scriptedCognition', NULL), 'confrontationMemories', NULL)) FROM header) AS held
  )
  SELECT string_agg(lpad(to_hex((div(total, 4294967296::numeric ^ word) % 4294967296)::bigint), 8, '0'), '' ORDER BY word DESC)
    FROM sums CROSS JOIN generate_series(0, 7) AS word
$$;

DO $$
DECLARE
  v_stored record;
  v_header jsonb;
  v_state jsonb;
  v_offers jsonb;
  v_document jsonb;
BEGIN
  FOR v_stored IN
    SELECT held.* FROM clockgrove.partition_states AS held
     WHERE held.document <> '[]'
       AND jsonb_array_length(pg_temp.member(pg_temp.member(pg_temp.member(held.document, 'header'), 'state'), 'trades')->1) > 0
  LOOP
    -- The new hashes must not vouch for a state its recorded hashes refuse: that one stops the upgrade.
    IF pg_temp.node_hash(v_stored.document) IS DISTINCT FROM v_stored.document_hash
      OR pg_temp.state_hash(v_stored.tenant_id, v_stored.timeline_id, v_stored.partition_id, v_stored.document)
        IS DISTINCT FROM v_stored.state_hash THEN
      RAISE EXCEPTION 'stored state of partition % on timeline % does not match its hashes',
        v_stored.partition_id, v_stored.timeline_id USING ERRCODE = 'data_corrupted';
    END IF;
    v_header := pg_temp.member(v_stored.document, 'header');
    v_state := pg_temp.member(v_header, 'state');
    SELECT jsonb_agg(pg_temp.with_member(offer, 'deadline', jsonb_build_array('bigint', (86400000 + coalesce(
             pg_temp.offered_at(v_stored.tenant_id, v_stored.world_id, v_stored.timeline_id, v_stored.partition_id,
               v_stored.covered_head_sequence, pg_temp.member(offer, 'tradeId')->>1),
             -- No event made it, so nothing replays it: its day starts now.
             v_stored.simulation_time))::text)) ORDER BY n)
      INTO v_offers
      FROM jsonb_array_elements(pg_temp.member(v_state, 'trades')->1) WITH ORDINALITY AS offers(offer, n);
    v_document := pg_temp.with_member(v_stored.document, 'header', pg_temp.with_member(v_header, 'state',
      pg_temp.with_member(v_state, 'trades', jsonb_build_array('array', v_offers))));
    UPDATE clockgrove.partition_states AS held
       SET document = v_document, document_hash = pg_temp.node_hash(v_document),
           state_hash = pg_temp.state_hash(held.tenant_id, held.timeline_id, held.partition_id, v_document)
     WHERE (held.tenant_id, held.timeline_id, held.partition_id)
         = (v_stored.tenant_id, v_stored.timeline_id, v_stored.partition_id);
  END LOOP;
END $$;
DROP FUNCTION pg_temp.offered_at(text, text, text, text, bigint, text);
DROP FUNCTION pg_temp.state_hash(text, text, text, jsonb);
DROP FUNCTION pg_temp.with_member(jsonb, text, jsonb);
DROP FUNCTION pg_temp.member(jsonb, text);
DROP FUNCTION pg_temp.node_hash(jsonb);
DROP FUNCTION pg_temp.node_text(jsonb);
