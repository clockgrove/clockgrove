-- Visitors, and what they changed, are world state (issue 2170): where each stands, what they found and
-- the ways they went are their own row, and a thing's holder and flame are facts of its row. Every stored
-- partition is given what its journal says of them, folded as `recordVisitorFacts` folds it.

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

-- A record node of strings, from pairs of name and value.
CREATE FUNCTION pg_temp.strings(VARIADIC p_pairs text[]) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_build_array('record', jsonb_agg(
      jsonb_build_array(p_pairs[n], jsonb_build_array('string', p_pairs[n + 1])) ORDER BY p_pairs[n] COLLATE "C"))
    FROM generate_series(1, cardinality(p_pairs), 2) AS n
$$;

-- `fingerprintOfRows` over a partition's rows and its header, less the private cognition no hash covers.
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

-- The whole state record a partition's header and rows hold, each collection back where it was.
CREATE FUNCTION pg_temp.whole_state(t text, tl text, p text, p_document jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  v_header jsonb := pg_temp.member(p_document, 'header');
  v_state jsonb := pg_temp.member(v_header, 'state');
  v_place record;
  v_items jsonb;
BEGIN
  FOR v_place IN SELECT * FROM (VALUES
    ('thing', 'entities', NULL), ('wellbeing', 'wellbeing', 'entries'), ('plant', 'ecology', 'plants'),
    ('perishable', 'ecology', 'perishables'), ('water', 'ecology', 'waterHolders'),
    ('lifecycle', 'lifecycle', 'entries'), ('lineage', 'lifecycle', 'lineage'),
    ('asset-binding', 'assetBindings', NULL), ('surface-carried', 'surfaces', 'carried')
  ) AS places (collection, member, field)
  LOOP
    CONTINUE WHEN jsonb_build_array('string', v_place.collection) NOT IN (
      SELECT jsonb_array_elements(pg_temp.member(v_header, 'rowed')->1));
    SELECT jsonb_build_array('array', coalesce(jsonb_agg(held.value
             ORDER BY (rank.value->>1)::bigint, pg_temp.utf16(held.row_key)), '[]'::jsonb)) INTO v_items
      FROM clockgrove.partition_state_rows AS held
      LEFT JOIN clockgrove.partition_state_rows AS rank
        ON (rank.tenant_id, rank.timeline_id, rank.partition_id, rank.collection, rank.row_key)
         = (t, tl, p, v_place.collection || '-rank', held.row_key)
     WHERE (held.tenant_id, held.timeline_id, held.partition_id, held.collection) = (t, tl, p, v_place.collection);
    v_state := pg_temp.with_member(v_state, v_place.member, CASE WHEN v_place.field IS NULL THEN v_items
      ELSE pg_temp.with_member(pg_temp.member(v_state, v_place.member), v_place.field, v_items) END);
  END LOOP;
  RETURN v_state;
END $$;

-- Whether a partition's rows and header have the state hash recorded for them. One written before issue
-- 1964, and untouched since, carries the hash of its whole state instead (`worldStateHashMatches`).
CREATE FUNCTION pg_temp.state_verifies(t text, tl text, p text, p_document jsonb, p_recorded text) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  v_state jsonb;
BEGIN
  IF pg_temp.state_hash(t, tl, p, p_document) = p_recorded THEN RETURN true; END IF;
  v_state := pg_temp.whole_state(t, tl, p, p_document);
  RETURN p_recorded IN (pg_temp.node_hash(v_state), pg_temp.node_hash(pg_temp.with_member(
    pg_temp.with_member(v_state, 'scriptedCognition', NULL), 'confrontationMemories', NULL)));
END $$;

DO $$
DECLARE
  v_stored record;
  v_event record;
  v_key text;
  v_turn integer;
  v_known integer;
  v_header jsonb;
  v_document jsonb;
BEGIN
  CREATE TEMP TABLE bodies (row_key text PRIMARY KEY, principal text, membership text, persona text,
    space text, placed_by text, turn integer, finds jsonb, crossed jsonb);
  CREATE TEMP TABLE changed (thing text, member text, value jsonb, PRIMARY KEY (thing, member));
  FOR v_stored IN
    SELECT held.tenant_id, held.world_id, held.timeline_id, held.partition_id, held.space_id, held.document,
           held.document_hash, held.state_hash, held.covered_head_sequence, fork.parent_timeline_id AS parent,
           (cut->>'headSequence')::bigint AS cut
      FROM clockgrove.partition_states AS held
      LEFT JOIN clockgrove.fork_manifests AS fork
        ON (fork.tenant_id, fork.world_id, fork.branch_timeline_id) = (held.tenant_id, held.world_id, held.timeline_id)
      LEFT JOIN LATERAL jsonb_array_elements(fork.manifest->'partitionHeads') AS cut
        ON cut->>'partitionId' = held.partition_id AND cut->>'spaceId' = held.space_id
     WHERE held.document <> '[]'
  LOOP
    DELETE FROM pg_temp.bodies;
    DELETE FROM pg_temp.changed;
    FOR v_event IN
      SELECT e.event_id, e.event_type, e.payload, e.principal_id, e.attribution->>'worldMembershipId' AS membership,
             e.attribution->>'personaId' AS persona
        FROM clockgrove.events AS e
       WHERE e.tenant_id = v_stored.tenant_id AND e.world_id = v_stored.world_id
         AND e.partition_id = v_stored.partition_id AND e.space_id = v_stored.space_id
         AND (e.timeline_id = v_stored.timeline_id AND e.partition_sequence <= v_stored.covered_head_sequence
           OR e.timeline_id = v_stored.parent AND e.partition_sequence <= v_stored.cut)
         AND e.event_type IN ('VisitorTransition', 'visitor.sense', 'visitor.mobility', 'visitor.brought')
       ORDER BY e.partition_sequence
    LOOP
      v_key := '[' || to_jsonb(v_event.principal_id)::text || ',' || to_jsonb(v_event.membership)::text || ','
        || to_jsonb(v_event.persona)::text || ']';
      IF v_event.event_type = 'VisitorTransition' THEN
        SELECT coalesce(max(turn) FILTER (WHERE row_key <> v_key), 0), max(turn) FILTER (WHERE row_key = v_key)
          INTO v_turn, v_known FROM pg_temp.bodies WHERE persona = v_event.persona;
        INSERT INTO pg_temp.bodies VALUES (v_key, v_event.principal_id, v_event.membership, v_event.persona,
            CASE WHEN v_event.payload->>'kind' <> 'left' THEN v_event.payload->>'spaceId' END,
            v_event.event_id, v_turn + 1, '[]', '[]')
          ON CONFLICT (row_key) DO UPDATE SET space = excluded.space, placed_by = excluded.placed_by,
            turn = greatest(v_known, excluded.turn);
        IF v_event.payload->>'kind' = 'moved' THEN
          UPDATE pg_temp.bodies SET crossed = crossed || jsonb_build_array(way)
            FROM (SELECT pg_temp.strings('exit', v_event.payload->>'exit', 'fromSpaceId',
              v_event.payload->>'fromSpaceId', 'spaceId', v_event.payload->>'spaceId') AS way) AS gone
           WHERE row_key = v_key AND way NOT IN (SELECT jsonb_array_elements(crossed));
        END IF;
      ELSIF v_event.event_type = 'visitor.sense' AND v_event.payload->>'kind' = 'discovered' THEN
        UPDATE pg_temp.bodies SET finds = finds || jsonb_build_array(thing)
          FROM (SELECT jsonb_build_array('string', v_event.payload->>'objectId') AS thing) AS seen
         WHERE row_key = v_key AND thing NOT IN (SELECT jsonb_array_elements(finds));
      ELSIF v_event.event_type = 'visitor.sense' THEN
        INSERT INTO pg_temp.changed VALUES (v_event.payload->>'objectId', 'burning',
            CASE WHEN (v_event.payload->>'burning')::boolean THEN '["boolean", true]'::jsonb END)
          ON CONFLICT (thing, member) DO UPDATE SET value = excluded.value;
      ELSIF v_event.payload->>'kind' IS DISTINCT FROM 'crossSpace'
        AND v_event.payload#>>'{action,kind}' IS DISTINCT FROM 'crossSpace' THEN
        INSERT INTO pg_temp.changed VALUES (
            coalesce(v_event.payload#>>'{action,objectId}', v_event.payload->>'objectId'), 'heldBy',
            CASE v_event.payload#>>'{action,kind}'
              WHEN 'drop' THEN NULL
              WHEN 'placeInContainer' THEN NULL
              WHEN 'give' THEN CASE v_event.payload#>>'{action,recipient,kind}'
                WHEN 'persona' THEN pg_temp.strings('kind', 'persona', 'personaId', v_event.payload#>>'{action,recipient,personaId}')
                ELSE pg_temp.strings('kind', 'character', 'objectId', v_event.payload#>>'{action,recipient,objectId}') END
              ELSE pg_temp.strings('kind', 'persona', 'personaId', v_event.payload->>'personaId') END)
          ON CONFLICT (thing, member) DO UPDATE SET value = excluded.value;
      END IF;
    END LOOP;
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_temp.bodies)
      AND NOT EXISTS (SELECT 1 FROM pg_temp.changed WHERE value IS NOT NULL);
    -- The new hashes must not vouch for a state its recorded hashes refuse: that one stops the upgrade.
    IF pg_temp.node_hash(v_stored.document) IS DISTINCT FROM v_stored.document_hash
      OR NOT pg_temp.state_verifies(v_stored.tenant_id, v_stored.timeline_id, v_stored.partition_id,
        v_stored.document, v_stored.state_hash) THEN
      RAISE EXCEPTION 'stored state of partition % on timeline % does not match its hashes',
        v_stored.partition_id, v_stored.timeline_id USING ERRCODE = 'data_corrupted';
    END IF;
    UPDATE clockgrove.partition_state_rows AS held SET value = pg_temp.with_member(pg_temp.with_member(held.value,
          'burning', (SELECT value FROM pg_temp.changed WHERE thing = held.row_key AND member = 'burning')),
          'heldBy', (SELECT value FROM pg_temp.changed WHERE thing = held.row_key AND member = 'heldBy'))
     WHERE (held.tenant_id, held.timeline_id, held.partition_id, held.collection)
         = (v_stored.tenant_id, v_stored.timeline_id, v_stored.partition_id, 'thing')
       AND held.row_key IN (SELECT thing FROM pg_temp.changed WHERE value IS NOT NULL);
    INSERT INTO clockgrove.partition_state_rows
      SELECT v_stored.tenant_id, v_stored.timeline_id, v_stored.partition_id, 'visitor', row_key,
             pg_temp.with_member(pg_temp.with_member(pg_temp.with_member(pg_temp.with_member(pg_temp.strings(
               'personaId', persona, 'placedBy', placed_by, 'principalId', principal, 'worldMembershipId', membership),
               -- Who left the world is nowhere until they join again.
               'spaceId', CASE WHEN space IS NULL THEN '["null"]' ELSE jsonb_build_array('string', space) END),
               'turn', jsonb_build_array('integer', turn::text)), 'discoveries', jsonb_build_array('array', finds)),
               'crossings', jsonb_build_array('array', crossed))
        FROM pg_temp.bodies;
    v_document := v_stored.document;
    IF EXISTS (SELECT 1 FROM pg_temp.bodies) THEN
      v_header := pg_temp.member(v_document, 'header');
      v_document := pg_temp.with_member(v_document, 'header', pg_temp.with_member(v_header, 'rowed',
        jsonb_build_array('array', (pg_temp.member(v_header, 'rowed')->1) || '[["string", "visitor"]]'::jsonb)));
    END IF;
    UPDATE clockgrove.partition_states AS held
       SET document = v_document, document_hash = pg_temp.node_hash(v_document),
           state_hash = pg_temp.state_hash(held.tenant_id, held.timeline_id, held.partition_id, v_document)
     WHERE (held.tenant_id, held.timeline_id, held.partition_id)
         = (v_stored.tenant_id, v_stored.timeline_id, v_stored.partition_id);
  END LOOP;
  DROP TABLE pg_temp.bodies;
  DROP TABLE pg_temp.changed;
END $$;
DROP FUNCTION pg_temp.state_verifies(text, text, text, jsonb, text);
DROP FUNCTION pg_temp.whole_state(text, text, text, jsonb);
DROP FUNCTION pg_temp.utf16(text);
DROP FUNCTION pg_temp.state_hash(text, text, text, jsonb);
DROP FUNCTION pg_temp.strings(text[]);
DROP FUNCTION pg_temp.with_member(jsonb, text, jsonb);
DROP FUNCTION pg_temp.member(jsonb, text);
DROP FUNCTION pg_temp.node_hash(jsonb);
DROP FUNCTION pg_temp.node_text(jsonb);

-- Rule replay is given joins, moves, and what was lit or put out: they change the state it folds.
CREATE OR REPLACE FUNCTION clockgrove.rule_replay_positions(t text, w text, tl text, p text, first_sequence bigint, last_sequence bigint)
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
        OR e.privacy_class = 'public_scene' AND e.event_type = ANY (ARRAY[
        'VisitorTransition',
        'visitor.brought',
        'visitor.commons',
        'visitor.mobility',
        'visitor.referee',
        'visitor.use',
        'visitor.withdrawn',
        'amount.divided',
        'amount.joined',
        'amount.made',
        'amount.settled',
        'asset.bound',
        'asset.rebound',
        'asset.unbound',
        'belief.acted',
        'boundary.departed',
        'boundary.returned',
        'character.arrived',
        'character.called',
        'character.left',
        'character.turned',
        'claim.lapsed',
        'claim.tended',
        'comfort.changed',
        'component.authored',
        'confrontation.opened',
        'confrontation.resolved',
        'confrontation.started',
        'containment.put',
        'containment.removed',
        'containment.transferred',
        'entity.relocated',
        'entity.retyped',
        'environment.phase-changed',
        'exchange.ended',
        'exchange.opened',
        'exposure.threshold-crossed',
        'growth.integrated',
        'growth.stage-changed',
        'health.threshold-crossed',
        'lifecycle.born',
        'lifecycle.conceived',
        'lifecycle.died',
        'lifecycle.gestation-milestone',
        'lifecycle.stage-changed',
        'lifecycle.successor-intended',
        'location.changed',
        'movement.completed',
        'movement.interrupted',
        'movement.portal-crossed',
        'movement.region-entered',
        'movement.region-exited',
        'movement.region-remained',
        'movement.replanned',
        'movement.started',
        'needs.changed',
        'needs.relieved',
        'needs.threshold-crossed',
        'object.created',
        'object.retired',
        'object.settled',
        'plot.claimed',
        'plot.cleared',
        'plot.granted',
        'plot.planted',
        'plot.released',
        'plot.seeds-gathered',
        'plot.watered',
        'policy.successor-referenced',
        'policy.successor-unreferenced',
        'portal.authored',
        'portal.closed',
        'portal.opened',
        'process.command-attempted',
        'relationship.authored',
        'resource.appeared',
        'resource.boundary-exchanged',
        'resource.boundary-paid',
        'resource.consumed',
        'resource.offered',
        'resource.purchase-granted',
        'resource.purchase-refunded',
        'resource.spoiled',
        'resource.transferred',
        'resource.weather-integrated',
        'routine.selected',
        'rule.authored',
        'social.demonstrated',
        'social.lead-followed',
        'social.lead-offered',
        'social.promise-broken',
        'social.promise-expired',
        'social.promise-kept',
        'social.promised',
        'social.refused',
        'social.taught',
        'social.told',
        'social.waited',
        'space.authored',
        'surface.band-crossed',
        'surface.carried-drained',
        'surface.interacted',
        'surface.repaired',
        'time.advanced',
        'trade.declined',
        'trade.offered',
        'trade.settled',
        'trade.withdrawn',
        'weather.changed',
        'weather.transitioned',
        'wellbeing.integrated'
      ]) THEN jsonb_build_object('physical',jsonb_build_object(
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

-- Recovery alone is also given what a visitor found, which the state it compares by hash holds.
CREATE OR REPLACE FUNCTION clockgrove.recovery_replay_positions(t text, w text, tl text, p text, first_sequence bigint, last_sequence bigint)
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
    AND e.event_type = 'visitor.sense' AND e.payload->>'kind' = 'discovered'
  ORDER BY r.position_order
$$;
REVOKE ALL ON FUNCTION clockgrove.recovery_replay_positions(text,text,text,text,bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.recovery_replay_positions(text,text,text,text,bigint,bigint) TO clockgrove_runtime;

-- Who hears a visitor's words, and what a guest has found, are read from the place's state.
CREATE OR REPLACE FUNCTION clockgrove.review_visitor_speech() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  opts clockgrove.visitor_moderation_settings;
  targets text[];
  flagged boolean;
  said text := NEW.payload->>'text';
BEGIN
  SELECT * INTO opts FROM clockgrove.visitor_moderation_settings
    WHERE tenant_id=NEW.tenant_id AND world_id=NEW.world_id;
  IF NOT FOUND THEN RETURN NEW; END IF;
  -- Words written on a thing are in no event (issue 1932): whoever is there may read them.
  IF NEW.event_type='visitor.written' THEN
    SELECT words INTO said FROM clockgrove.media_writings
      WHERE (tenant_id,world_id,writing_id)=(NEW.tenant_id,NEW.world_id,NEW.payload->>'writingId');
  END IF;
  IF opts.terms IS NULL THEN
    targets := NULL;
  ELSIF NEW.payload->>'kind'='whisper' THEN
    -- A whisper to a character has no recipient principal.
    targets := CASE WHEN NEW.payload ? 'recipientPrincipalId'
      THEN ARRAY[NEW.payload->>'recipientPrincipalId'] ELSE '{}' END;
  ELSE
    -- The visitors in the speaker's room, as the place's state holds them.
    WITH cut AS (
      SELECT * FROM clockgrove.public_graph_fork_cut(NEW.tenant_id,NEW.world_id,NEW.timeline_id)
        WHERE partition_id=NEW.partition_id
    ), here AS (
      SELECT visitor->>0 AS principal_id,visitor->>1 AS membership_id,visitor->>2 AS persona_id
      FROM (SELECT body.row_key::jsonb AS visitor FROM clockgrove.partition_state_rows body
        WHERE body.tenant_id=NEW.tenant_id AND body.timeline_id=NEW.timeline_id
          AND body.partition_id=NEW.partition_id AND body.collection='visitor'
          -- By equality: containment would find a room 'string' in every canonical string.
          AND jsonb_build_array('spaceId',jsonb_build_array('string',NEW.payload->>'spaceId'))
            IN (SELECT jsonb_array_elements(body.value->1))) AS standing
      WHERE visitor->>0<>NEW.principal_id
    ), listeners AS MATERIALIZED (
      SELECT m.principal_id,m.persona_id
      FROM here l JOIN clockgrove.world_memberships m USING (principal_id,membership_id,persona_id)
      LEFT JOIN cut ON true
      LEFT JOIN clockgrove.fork_manifests f ON f.tenant_id=NEW.tenant_id AND f.world_id=NEW.world_id
        AND f.branch_timeline_id=NEW.timeline_id
      CROSS JOIN LATERAL (SELECT f.physical_members->NEW.space_id->m.principal_id AS facts,
        clockgrove.branch_membership_revoked(NEW.tenant_id,NEW.world_id,NEW.timeline_id,
          NEW.space_id,m.principal_id) AS revoked) pinned
      WHERE m.tenant_id=NEW.tenant_id AND m.world_id=NEW.world_id AND m.space_id=NEW.space_id
        AND m.timeline_id=coalesce(cut.parent_timeline_id,NEW.timeline_id)
        AND clockgrove.membership_in_force(m) AND m.principal_id NOT LIKE 'system:%'
        AND NOT ('actor'=ANY(m.roles)) AND m.privacy_ceiling->'allowedCategories' ? 'public_scene'
        AND m.grants && ARRAY['runtime:world-observe','runtime:world-command']
        AND (cut.parent_timeline_id IS NULL OR (
          facts->>'membership'=m.membership_id AND facts->>'persona'=m.persona_id
          AND facts->'categories' ? 'public_scene' AND NOT pinned.revoked
          AND (('runtime:world-observe'=ANY(m.grants) AND facts->'grants' ? 'runtime:world-observe')
            OR ('runtime:world-command'=ANY(m.grants) AND facts->'grants' ? 'runtime:world-command'))))
      FOR SHARE OF m
    ), named AS (
      SELECT principal_id FROM listeners
      WHERE EXISTS (
        SELECT FROM unnest(ARRAY[principal_id,persona_id]) AS name
        -- Opaque IDs can contain regular expression punctuation.
        WHERE length(name) BETWEEN 1 AND length(said)
          AND said ~ ('(?i)(^|[^[:alnum:]_])' ||
            regexp_replace(name,'([\\.^$|?*+(){}\[\]])','\\\1','g') || '($|[^[:alnum:]_])'))
    )
    SELECT ARRAY(SELECT principal_id FROM named
      UNION SELECT principal_id FROM listeners WHERE NOT EXISTS (SELECT FROM named)
      ORDER BY principal_id) INTO targets;
  END IF;

  -- Take the counter lock after recipient membership locks, in the same
  -- order as removal. A mute remains effective after recording is disabled.
  IF opts.terms IS NOT NULL THEN
    UPDATE clockgrove.visitor_moderation_settings SET last_id=last_id+1
      WHERE tenant_id=NEW.tenant_id AND world_id=NEW.world_id RETURNING last_id INTO opts.last_id;
  END IF;
  IF EXISTS (SELECT FROM clockgrove.visitor_moderator_actions
    WHERE tenant_id=NEW.tenant_id AND world_id=NEW.world_id AND speaker=NEW.principal_id AND action='mute')
  THEN RAISE EXCEPTION 'visitor speech refused' USING ERRCODE='CG151'; END IF;
  IF opts.terms IS NULL THEN RETURN NEW; END IF;
  SELECT EXISTS (SELECT FROM unnest(opts.terms) term
    -- PostgreSQL's q option quotes the entire remaining pattern, i folds case.
    WHERE said ~ ('(?iq)' || term)) INTO flagged;
  INSERT INTO clockgrove.visitor_reviews
    VALUES(NEW.tenant_id, NEW.world_id, opts.last_id, NEW.event_id, NEW.principal_id, targets, flagged);
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION clockgrove.turn_exact_candidates(t text,sid text,tokens text[],rules jsonb) RETURNS jsonb
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
 WITH session AS MATERIALIZED (
  SELECT world_id,timeline_id,partition_id,space_id FROM clockgrove.conversation_sessions
   WHERE tenant_id=t AND session_id=sid AND state<>'deleted'
    AND clockgrove.has_runtime_context(t) AND clockgrove.runtime_conversation_participant(t,sid)
    AND clockgrove.runtime_can_access(t,privacy_class)
    AND NOT clockgrove.actor_is_dead(t,world_id,timeline_id,actor_id)
 ), visitor AS MATERIALIZED (
  SELECT convert_from(r.content,'UTF8')::jsonb AS policy FROM session s
    JOIN clockgrove_birth.pack_installations p ON p.tenant_id=t AND p.world_id=s.world_id
    JOIN clockgrove_birth.pack_artifact_resources r USING (tenant_id,pack_id,pack_version)
   WHERE r.resource_kind='policies' AND convert_from(r.content,'UTF8')::jsonb->>'type'='clockgrove.visitor-policy'
 ), entities AS MATERIALIZED (
  SELECT tokens || ARRAY(
   SELECT entity->>'id' FROM visitor
    CROSS JOIN LATERAL jsonb_array_elements(
     coalesce(policy->'entities','[]'::jsonb) || coalesce(policy->'spaces','[]'::jsonb)) entity
   WHERE entity->>'name'=ANY(tokens)
    AND ((NOT entity ? 'discoverBy' AND NOT entity ? 'group')
     OR (entity ? 'discoverBy' AND EXISTS (
     SELECT 1 FROM session s
     JOIN clockgrove.conversation_participants p ON p.tenant_id=t AND p.session_id=sid
      AND p.principal_id=clockgrove.runtime_principal_id()
     JOIN clockgrove.partition_state_rows body ON body.tenant_id=t AND body.timeline_id=s.timeline_id
      AND body.partition_id=s.partition_id AND body.collection='visitor'
      AND body.row_key::jsonb->>0=p.principal_id AND body.row_key::jsonb->>2=p.persona_id
     -- By equality: containment would find the id 'string' in every canonical string.
     WHERE jsonb_build_array('string',entity->>'id') IN (SELECT jsonb_array_elements(member #> '{1,1}')
        FROM jsonb_array_elements(body.value->1) AS member WHERE member->>0='discoveries')
      AND clockgrove.visitor_authorized(t,s.world_id,s.timeline_id,s.partition_id,s.space_id,
        body.row_key::jsonb->>1,p.persona_id)
    )))
  ) AS ids
 ), hits AS (
  SELECT i.*,policy.rule_id
  FROM session s CROSS JOIN entities
  CROSS JOIN clockgrove.actor_memory_matches_private(t,sid,NULL) m
  JOIN clockgrove.cognitive_search i ON i.tenant_id=t AND i.event_id=m.event_id
  JOIN clockgrove.cognitive_events c ON c.tenant_id=t AND c.event_id=i.event_id
  LEFT JOIN LATERAL (
   SELECT clockgrove.episode_event_refs(t,i.world_id,i.timeline_id,c.payload) AS ids
   WHERE i.source_kind='episode'
  ) event_refs ON true
  LEFT JOIN LATERAL (
   SELECT rule->>'id' AS rule_id FROM jsonb_array_elements(rules) WITH ORDINALITY AS r(rule,n)
   WHERE (NOT rule ? 'kinds' OR rule->'kinds' ? i.source_kind)
    AND (NOT rule ? 'about' OR rule->'about' ?| event_refs.ids
         OR rule->'about' ?| regexp_split_to_array(i.content,'\s+'))
   ORDER BY n LIMIT 1
  ) policy ON true
  WHERE i.world_id=s.world_id AND CASE i.source_kind
    WHEN 'episode' THEN c.payload->'participants' ?| entities.ids
      OR c.payload #>> '{place,spaceId}'=ANY(entities.ids)
    WHEN 'belief' THEN c.payload #>> '{proposition,subject}'=ANY(entities.ids)
      OR c.payload #>> '{proposition,object}'=ANY(entities.ids)
    ELSE false END
  ORDER BY policy.rule_id IS NOT NULL,i.actor_sequence DESC,i.event_id LIMIT 20
 )
 SELECT coalesce(jsonb_agg(jsonb_build_object(
   'source_kind',source_kind,'source_id',source_id,'revision',revision,'scope','actor',
   'byte_length',byte_length,'source_hash',source_hash,'chunk_ordinal',NULL,
   'disclosure_text',content,'withheld_by',rule_id,'rank',0,'relationship',0)
   ORDER BY rule_id IS NOT NULL,actor_sequence DESC,event_id),'[]'::jsonb)
 FROM hits
$$;
