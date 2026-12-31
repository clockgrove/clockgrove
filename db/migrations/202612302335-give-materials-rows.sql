-- A world of more than 32 materials keeps the facts and mass of each in a row of its own, and one of more
-- than two households keeps their names so (`WORLD_ROW_COLLECTIONS`). Every stored world that holds them
-- in its header is given those rows here, in its undo images and its fork history too, so that what an
-- undo or a copy goes back to is stored as the present is.

-- A canonical node as `canonicalSerialize` writes it: jsonb's own text, without its spaces
-- (docs/adr/clockgrove-adr-sql-canonical-encoder.md).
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

-- A record node with one member put in place, or taken out when `p_value` is null; members stay in
-- the order `canonicalSerialize` gives their ASCII names.
CREATE FUNCTION pg_temp.with_member(p_record jsonb, p_name text, p_value jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_build_array('record', coalesce(jsonb_agg(entry ORDER BY (entry->>0) COLLATE "C"), '[]'::jsonb))
    FROM (SELECT entry FROM jsonb_array_elements(p_record->1) AS entry WHERE entry->>0 <> p_name
          UNION ALL SELECT jsonb_build_array(p_name, p_value) WHERE p_value IS NOT NULL) AS entries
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

-- `rowDigest`, and the digest of a document's header row less the private cognition no hash covers.
CREATE FUNCTION pg_temp.row_digest(p_collection text, p_key text, p_value jsonb) RETURNS numeric LANGUAGE sql IMMUTABLE AS $$
  SELECT ('0x' || pg_temp.node_hash(jsonb_build_array('array', jsonb_build_array(
    jsonb_build_array('string', p_collection), jsonb_build_array('string', p_key), p_value))))::numeric
$$;
CREATE FUNCTION pg_temp.header_digest(p_document jsonb) RETURNS numeric LANGUAGE sql IMMUTABLE AS $$
  SELECT pg_temp.row_digest('world', 'header', pg_temp.with_member(header, 'state', pg_temp.with_member(
      pg_temp.with_member(pg_temp.member(header, 'state'), 'scriptedCognition', NULL), 'confrontationMemories', NULL)))
    FROM (SELECT pg_temp.member(p_document, 'header') AS header) AS held
$$;

-- `fingerprintHex`
CREATE FUNCTION pg_temp.fingerprint(p_sum numeric) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT string_agg(lpad(to_hex((div(total, 4294967296::numeric ^ word) % 4294967296)::bigint), 8, '0'), '' ORDER BY word DESC)
    FROM (SELECT ((p_sum % modulus) + modulus) % modulus AS total FROM (SELECT
      115792089237316195423570985008687907853269984665640564039457584007913129639936 AS modulus) AS width) AS sums
    CROSS JOIN generate_series(0, 7) AS word
$$;

-- What `split` makes of a stored document (packages/kernel/src/live-world/world-rows.ts): the rows its
-- header still holds as `[collection, key, value]`, and the document without them.
CREATE FUNCTION pg_temp.take_out_rows(p_document jsonb, OUT document jsonb, OUT moved jsonb) LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  v_header jsonb := pg_temp.member(p_document, 'header');
  v_state jsonb := pg_temp.member(v_header, 'state');
  v_rowed jsonb := pg_temp.member(v_header, 'rowed')->1;
  v_ordered jsonb := pg_temp.member(v_header, 'ordered')->1;
  v_elements jsonb := pg_temp.member(v_state, 'elements');
  v_masses jsonb := pg_temp.member(v_elements, 'masses')->1;
  v_lives jsonb := pg_temp.member(v_state, 'lifecycle');
  v_homes jsonb := pg_temp.member(v_lives, 'households')->1;
BEGIN
  document := p_document;
  moved := '[]';
  IF greatest(jsonb_array_length(pg_temp.member(v_elements, 'fuels')->1), jsonb_array_length(v_masses)) > 32
    AND NOT v_rowed @> '[["string", "fuel"]]' THEN
    SELECT jsonb_agg(jsonb_build_array(collection, row_key, value)) INTO moved FROM (
      SELECT 'fuel' AS collection, pg_temp.member(item, 'id')->>1 AS row_key, item AS value
        FROM jsonb_array_elements(pg_temp.member(v_elements, 'fuels')->1) AS item
      UNION ALL SELECT 'reading', item->>0, item->1
        FROM jsonb_array_elements(pg_temp.member(v_elements, 'things')->1) AS item
      UNION ALL SELECT 'mass', item#>>'{1,0,1}', item FROM jsonb_array_elements(v_masses) AS item) AS materials;
    v_rowed := v_rowed || '[["string", "fuel"], ["string", "reading"]]'
      || CASE WHEN v_masses IS NULL THEN '[]'::jsonb ELSE '[["string", "mass"]]' END;
    v_state := pg_temp.with_member(v_state, 'elements', pg_temp.with_member(pg_temp.with_member(
      pg_temp.with_member(v_elements, 'fuels', NULL), 'things', NULL), 'masses', NULL));
  END IF;
  -- A collection whose items lack a unique key stays in the header.
  IF jsonb_array_length(v_homes) > 2 AND NOT v_rowed @> '[["string", "household"]]'
    AND (SELECT count(DISTINCT home->>1) FILTER (WHERE home->>0 = 'string' AND home->>1 <> '') = count(*)
           FROM jsonb_array_elements(v_homes) AS home) THEN
    SELECT moved || jsonb_agg(jsonb_build_array('household', home->>1, home)) INTO moved
      FROM jsonb_array_elements(v_homes) AS home;
    -- Each table keeps the place `WORLD_ROW_COLLECTIONS` gives it.
    SELECT jsonb_agg(held ORDER BY held->>1 IN ('asset-binding', 'surface-carried', 'visitor', 'fuel', 'reading', 'mass'), n)
      INTO v_rowed FROM jsonb_array_elements(v_rowed || '[["string", "household"]]') WITH ORDINALITY AS tables(held, n);
    IF (SELECT bool_or(n <> rank) FROM (SELECT n, row_number() OVER (ORDER BY pg_temp.utf16(home->>1)) AS rank
          FROM jsonb_array_elements(v_homes) WITH ORDINALITY AS homes(home, n)) AS ranked) THEN
      SELECT moved || jsonb_agg(jsonb_build_array('household-rank', home->>1, jsonb_build_array('integer', (n - 1)::text)))
        INTO moved FROM jsonb_array_elements(v_homes) WITH ORDINALITY AS homes(home, n);
      SELECT jsonb_agg(held ORDER BY held->>1 IN ('asset-binding', 'surface-carried', 'visitor'), n)
        INTO v_ordered FROM jsonb_array_elements(v_ordered || '[["string", "household"]]') WITH ORDINALITY AS tables(held, n);
    END IF;
    v_state := pg_temp.with_member(v_state, 'lifecycle', pg_temp.with_member(v_lives, 'households', NULL));
  END IF;
  IF moved <> '[]' THEN
    document := pg_temp.with_member(p_document, 'header', jsonb_build_array('record', jsonb_build_array(
      jsonb_build_array('ordered', jsonb_build_array('array', v_ordered)),
      jsonb_build_array('rowed', jsonb_build_array('array', v_rowed)),
      jsonb_build_array('state', v_state))));
  END IF;
END $$;

DO $$
DECLARE
  v_place record;
BEGIN
  -- One place's present, and each earlier state its undo images and its fork history keep, in the order
  -- they were written: an image holds what stood before its transaction. Then the rows each is given.
  CREATE TEMP TABLE versions (chain text, n bigint, xid xid8, document jsonb, document_hash text, state_hash text,
    split jsonb, moved jsonb, fingerprinted boolean, PRIMARY KEY (chain, n));
  CREATE TEMP TABLE given (chain text, n bigint, collection text COLLATE "C", row_key text COLLATE "C", value jsonb,
    PRIMARY KEY (chain, n, collection, row_key));
  -- Every trigger on a stored world steps aside, as for an undo: an upgrade is no act to take back.
  PERFORM set_config('app.taking_back', pg_current_xact_id()::text, true);
  FOR v_place IN SELECT tenant_id AS t, timeline_id AS tl, partition_id AS p, document, document_hash, state_hash
      FROM clockgrove.partition_states
  LOOP
    DELETE FROM pg_temp.versions;
    DELETE FROM pg_temp.given;
    INSERT INTO pg_temp.versions
      SELECT stored.*, made.document, made.moved FROM (
        SELECT chain, 9223372036854775807, NULL::xid8, v_place.document, v_place.document_hash, v_place.state_hash
          FROM (VALUES ('undo'), ('fork')) AS chains(chain)
        UNION ALL SELECT 'undo', image_id, xid, was->'document', was->>'document_hash', was->>'state_hash'
          FROM clockgrove.undo_images
         WHERE (tenant_id, timeline_id, store) = (v_place.t, v_place.tl, 'partition_states')
           AND row_key->>'partition_id' = v_place.p
        UNION ALL SELECT 'fork', change_id, xid, was->'document', was->>'document_hash', was->>'state_hash'
          FROM clockgrove.fork_row_changes
         WHERE (tenant_id, timeline_id, store) = (v_place.t, v_place.tl, 'partition_states')
           AND row_key = jsonb_build_array(v_place.p)::text
      ) AS stored(chain, n, xid, document, document_hash, state_hash)
      -- A place not made yet has no document, and only a test fixture's state holds an empty one.
      CROSS JOIN LATERAL pg_temp.take_out_rows(nullif(stored.document, '[]')) AS made;
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_temp.versions WHERE moved <> '[]');
    -- The new hash must not vouch for a document its recorded hash refuses: that one stops the upgrade.
    IF EXISTS (SELECT 1 FROM pg_temp.versions
                WHERE moved <> '[]' AND pg_temp.node_hash(document) IS DISTINCT FROM document_hash) THEN
      RAISE EXCEPTION 'stored state of partition % on timeline % does not match its document hash',
        v_place.p, v_place.tl USING ERRCODE = 'data_corrupted';
    END IF;
    -- A state written before issue 1964 has the hash of its whole state, which no layout changes, and so has
    -- the image or history the first write after it kept. Each version's hash is compared with the
    -- fingerprint of the rows it had: a row's first change from that version on tells what it held.
    WITH held AS MATERIALIZED (
      SELECT collection COLLATE "C" AS collection, row_key COLLATE "C" AS row_key,
             pg_temp.row_digest(collection, row_key, value) AS digest
        FROM clockgrove.partition_state_rows WHERE (tenant_id, timeline_id, partition_id) = (v_place.t, v_place.tl, v_place.p)
    ), changes AS (
      SELECT 'undo' AS chain, image_id AS n, xid, (row_key->>'collection') COLLATE "C" AS collection,
             (row_key->>'row_key') COLLATE "C" AS row_key, was->'value' AS value
        FROM clockgrove.undo_images
       WHERE (tenant_id, timeline_id, store) = (v_place.t, v_place.tl, 'partition_state_rows')
         AND row_key->>'partition_id' = v_place.p
      UNION ALL SELECT 'fork', change_id, xid, collection COLLATE "C", row_key COLLATE "C", was
        FROM clockgrove.fork_row_changes
       WHERE (tenant_id, timeline_id, store, partition_id) = (v_place.t, v_place.tl, 'partition_state_rows', v_place.p)
    ), digests AS MATERIALIZED (
      SELECT chain, n, xid, collection, row_key,
             CASE WHEN value IS NULL THEN 0 ELSE pg_temp.row_digest(collection, row_key, value) END AS digest FROM changes
    ), steps AS (
      -- A transaction's row changes count from the version it kept, whichever it wrote first.
      SELECT chain, coalesce(first.n, digests.n) AS n, digests.digest - coalesce(lead(digests.digest)
               OVER (PARTITION BY chain, collection, row_key ORDER BY digests.n), held.digest, 0) AS change
        FROM digests LEFT JOIN held USING (collection, row_key)
        LEFT JOIN (SELECT chain, xid, min(n) AS n FROM pg_temp.versions GROUP BY chain, xid) AS first USING (chain, xid)
      UNION ALL SELECT chain, n, 0 FROM pg_temp.versions
    ), sums AS (
      SELECT DISTINCT chain, n, sum(change) OVER (PARTITION BY chain ORDER BY n DESC)
             + (SELECT coalesce(sum(digest), 0) FROM held) AS digest FROM steps
    )
    UPDATE pg_temp.versions AS version
       SET fingerprinted = state_hash = pg_temp.fingerprint(pg_temp.header_digest(document) + sums.digest)
      FROM sums WHERE (sums.chain, sums.n) = (version.chain, version.n) AND moved <> '[]';

    INSERT INTO pg_temp.given SELECT chain, n, item->>0, item->>1, item->2
      FROM pg_temp.versions CROSS JOIN LATERAL jsonb_array_elements(moved) AS item;

    -- A row is kept with an image wherever the version after it holds another value, or no such row.
    CREATE TEMP TABLE kept AS
      SELECT step.chain, step.n, step.xid, change.* FROM (
        SELECT chain, n, xid, lead(n) OVER (PARTITION BY chain ORDER BY n) AS later FROM pg_temp.versions) AS step
        CROSS JOIN LATERAL (SELECT collection, row_key, was.value
          FROM (SELECT * FROM pg_temp.given WHERE (chain, n) = (step.chain, step.n)) AS was
          FULL JOIN (SELECT * FROM pg_temp.given WHERE (chain, n) = (step.chain, step.later)) AS became
            USING (collection, row_key)
         WHERE was.value IS DISTINCT FROM became.value) AS change
       WHERE step.xid IS NOT NULL;
    INSERT INTO clockgrove.undo_images (tenant_id, timeline_id, xid, store, row_key, was)
      SELECT v_place.t, v_place.tl, xid, 'partition_state_rows', address,
             CASE WHEN value IS NOT NULL THEN address || jsonb_build_object('value', value) END
        FROM pg_temp.kept CROSS JOIN LATERAL jsonb_build_object('tenant_id', v_place.t, 'timeline_id', v_place.tl,
          'partition_id', v_place.p, 'collection', collection, 'row_key', row_key) AS address
       WHERE chain = 'undo' ORDER BY n, collection, row_key;
    INSERT INTO clockgrove.fork_row_changes (tenant_id, timeline_id, partition_id, xid, collection, row_key, was)
      SELECT v_place.t, v_place.tl, v_place.p, xid, collection, row_key, value
        FROM pg_temp.kept WHERE chain = 'fork' ORDER BY n, collection, row_key;
    DROP TABLE pg_temp.kept;

    -- A fingerprint gains and loses what the rows do. Any other hash stays as recorded, so one that
    -- matched nothing before matches nothing after.
    WITH digests AS MATERIALIZED (
      SELECT collection, row_key, value, pg_temp.row_digest(collection, row_key, value) AS digest
        FROM (SELECT DISTINCT collection, row_key, value FROM pg_temp.given) AS each
    ), gained AS (
      SELECT chain, n, sum(digest) AS digest FROM pg_temp.given JOIN digests USING (collection, row_key, value) GROUP BY chain, n
    )
    UPDATE pg_temp.versions AS version SET document_hash = pg_temp.node_hash(split),
           state_hash = CASE WHEN NOT fingerprinted THEN state_hash
             ELSE pg_temp.fingerprint(('0x' || state_hash)::numeric + gained.digest
               + pg_temp.header_digest(split) - pg_temp.header_digest(document)) END
      FROM gained WHERE (gained.chain, gained.n) = (version.chain, version.n);

    UPDATE clockgrove.undo_images AS image SET was = was || jsonb_build_object(
           'document', split, 'document_hash', version.document_hash, 'state_hash', version.state_hash)
      FROM pg_temp.versions AS version WHERE version.chain = 'undo' AND moved <> '[]' AND version.xid IS NOT NULL
       AND (image.tenant_id, image.timeline_id, image.image_id) = (v_place.t, v_place.tl, version.n);
    UPDATE clockgrove.fork_row_changes AS change SET was = was || jsonb_build_object(
           'document', split, 'document_hash', version.document_hash, 'state_hash', version.state_hash)
      FROM pg_temp.versions AS version WHERE version.chain = 'fork' AND moved <> '[]' AND version.xid IS NOT NULL
       AND (change.tenant_id, change.timeline_id, change.xid, change.change_id) = (v_place.t, v_place.tl, version.xid, version.n);
    INSERT INTO clockgrove.partition_state_rows (tenant_id, timeline_id, partition_id, collection, row_key, value)
      SELECT v_place.t, v_place.tl, v_place.p, given.collection, given.row_key, given.value
        FROM pg_temp.given JOIN pg_temp.versions USING (chain, n) WHERE chain = 'undo' AND xid IS NULL;
    UPDATE clockgrove.partition_states AS held
       SET document = split, document_hash = version.document_hash, state_hash = version.state_hash
      FROM pg_temp.versions AS version WHERE version.chain = 'undo' AND version.xid IS NULL AND moved <> '[]'
       AND (held.tenant_id, held.timeline_id, held.partition_id) = (v_place.t, v_place.tl, v_place.p);
  END LOOP;
  PERFORM set_config('app.taking_back', '', true);
  DROP TABLE pg_temp.versions;
  DROP TABLE pg_temp.given;
END $$;
DROP FUNCTION pg_temp.take_out_rows(jsonb);
DROP FUNCTION pg_temp.fingerprint(numeric);
DROP FUNCTION pg_temp.header_digest(jsonb);
DROP FUNCTION pg_temp.row_digest(text, text, jsonb);
DROP FUNCTION pg_temp.utf16(text);
DROP FUNCTION pg_temp.with_member(jsonb, text, jsonb);
DROP FUNCTION pg_temp.member(jsonb, text);
DROP FUNCTION pg_temp.node_hash(jsonb);
DROP FUNCTION pg_temp.node_text(jsonb);
