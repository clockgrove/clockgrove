-- The town whose index holds a world's brought things: its own, or the town a private world began in.
CREATE FUNCTION clockgrove.media_search_town(t text, w text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT clockgrove.governing_world(t,w) WHERE clockgrove.runtime_tenant_id()=t
$$;
REVOKE ALL ON FUNCTION clockgrove.media_search_town(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.media_search_town(text,text) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.media_search_worlds(t text, w text) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT ARRAY[w] || ARRAY(SELECT world_id FROM clockgrove_birth.kept_worlds
    WHERE tenant_id=t AND town_world_id=w)
$$;
REVOKE ALL ON FUNCTION clockgrove.media_search_worlds(text,text) FROM PUBLIC;

DROP FUNCTION clockgrove.media_search_due(text,text,uuid,integer);
CREATE FUNCTION clockgrove.media_search_due(t text, w text, ticket uuid, most integer)
RETURNS TABLE(thing_id text, rooms text[], moved boolean, published_once boolean,
              missing_once boolean, last_restore text,
              words text, times jsonb, media_kind text, home text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  target bytea := sha256(convert_to(t,'UTF8') || '\x00'::bytea || convert_to(w,'UTF8'));
  -- An expired private world is missing here, so its things lose their words and are removed.
  worlds text[] := clockgrove.media_search_worlds(t,w);
BEGIN
  IF clockgrove.runtime_tenant_id() IS DISTINCT FROM t OR
     clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w THEN RETURN; END IF;

  -- The committed bring is itself the durable dispatch. A receipt alone never qualifies.
  INSERT INTO clockgrove.media_search_items (destination,thing)
    SELECT target,e.payload->>'objectId'
    FROM clockgrove.events e JOIN clockgrove.media_items m
      ON (m.tenant_id,m.world_id,m.item_id)=(t,e.world_id,e.payload->>'mediaId')
    WHERE e.tenant_id=t AND e.world_id=ANY(worlds) AND e.event_type='visitor.brought'
      AND m.state<>'erased' AND (m.kind='photo' OR m.times IS NOT NULL)
      AND NOT EXISTS (SELECT FROM clockgrove.media_search_items s
                      WHERE (s.destination,s.thing)=(target,e.payload->>'objectId'))
    LIMIT most ON CONFLICT DO NOTHING;

  RETURN QUERY WITH due AS (
    SELECT s.thing FROM clockgrove.media_search_items s
    WHERE s.destination=target
      -- One cron interval recovers a worker lost in flight.
      AND (s.claim IS NULL OR s.checked_at < statement_timestamp() - interval '5 minutes')
    -- Submit local deletions first. Physical compaction can wait in the ordinary rotation.
    ORDER BY (NOT s.removal_sent AND NOT EXISTS (
      SELECT FROM clockgrove.events e JOIN clockgrove.media_items m
        ON (m.tenant_id,m.world_id,m.item_id)=(t,e.world_id,e.payload->>'mediaId')
      WHERE e.tenant_id=t AND e.world_id=ANY(worlds) AND e.event_type='visitor.brought'
        AND e.payload->>'objectId'=s.thing AND m.state<>'erased'
    )) DESC, s.missing DESC, s.checked_at NULLS FIRST, s.thing LIMIT most FOR UPDATE SKIP LOCKED
  ), claimed AS (
    UPDATE clockgrove.media_search_items s SET checked_at=statement_timestamp(), claim=ticket
    FROM due WHERE (s.destination,s.thing)=(target,due.thing) RETURNING s.*
  )
  SELECT c.thing,place.locations,sha256(convert_to(place.locations::text,'UTF8')) IS DISTINCT FROM c.room_digest,
         c.published,c.missing,c.restore_id,m.words,m.times,m.kind,brought.world_id
  FROM claimed c LEFT JOIN LATERAL (
    SELECT e.world_id,e.timeline_id,e.partition_id,e.payload FROM clockgrove.events e
    WHERE e.tenant_id=t AND e.world_id=ANY(worlds) AND e.event_type='visitor.brought'
      AND e.payload->>'objectId'=c.thing ORDER BY e.journal_position LIMIT 1
  ) brought ON true
  LEFT JOIN clockgrove.media_items m
    ON (m.tenant_id,m.world_id,m.item_id)=(t,brought.world_id,brought.payload->>'mediaId')
  CROSS JOIN LATERAL (
    SELECT coalesce(array_agg(DISTINCT field #>> '{1,1}' ORDER BY field #>> '{1,1}'),
                    ARRAY[brought.payload->>'spaceId']) AS locations
    FROM clockgrove.timelines tl JOIN clockgrove.partition_state_rows r
      ON (r.tenant_id,r.timeline_id,r.partition_id,r.collection,r.row_key)
         =(t,tl.timeline_id,brought.partition_id,'thing',c.thing)
    CROSS JOIN LATERAL jsonb_array_elements(r.value->1) field
    WHERE tl.tenant_id=t AND tl.world_id=brought.world_id AND tl.state='active' AND field->>0='spaceId'
  ) place;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.media_search_due(text,text,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.media_search_due(text,text,uuid,integer) TO clockgrove_runtime;

CREATE OR REPLACE FUNCTION clockgrove.media_search_checked(t text,w text,ticket uuid,named text,result text,locations text[], restored text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  target bytea := sha256(convert_to(t,'UTF8') || '\x00'::bytea || convert_to(w,'UTF8'));
  confirmed boolean;
  worlds text[] := clockgrove.media_search_worlds(t,w);
BEGIN
  IF clockgrove.runtime_tenant_id() IS DISTINCT FROM t OR
     clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w THEN RETURN; END IF;
  SELECT s.published AND s.missing AND s.restore_id IS NOT DISTINCT FROM restored
    INTO confirmed FROM clockgrove.media_search_items s
    WHERE (s.destination,s.thing,s.claim)=(target,named,ticket) FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  IF result='missing' AND confirmed THEN
    INSERT INTO clockgrove.media_gone (tenant_id,world_id,item_id,principal_id)
      SELECT t,m.world_id,m.item_id,m.principal_id FROM clockgrove.events e JOIN clockgrove.media_items m
        ON (m.tenant_id,m.world_id,m.item_id)=(t,e.world_id,e.payload->>'mediaId')
      WHERE e.tenant_id=t AND e.world_id=ANY(worlds) AND e.event_type='visitor.brought'
        AND e.payload->>'objectId'=named AND m.state<>'erased'
      ON CONFLICT DO NOTHING;
  ELSIF result='removed' THEN
    DELETE FROM clockgrove.media_search_items WHERE (destination,thing)=(target,named);
    RETURN;
  END IF;
  UPDATE clockgrove.media_search_items SET claim=NULL, published=published OR result='held',
    missing=(result='missing' AND NOT confirmed), removal_sent=result='removing',
    restore_id=CASE WHEN result='held' THEN restored ELSE restore_id END,
    room_digest=CASE WHEN result='held' THEN sha256(convert_to(locations::text,'UTF8')) ELSE room_digest END
    WHERE (destination,thing)=(target,named);
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.media_search_checked(text,text,uuid,text,text,text[],text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.media_search_checked(text,text,uuid,text,text,text[],text) TO clockgrove_runtime;

CREATE OR REPLACE FUNCTION clockgrove.cognitive_search_text(row_event_type text, row_payload jsonb) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT CASE row_event_type
    WHEN 'BeliefRevised' THEN format(
      'belief %s (%s, confidence %s)',
      CASE WHEN row_payload ? 'deed' THEN clockgrove.deed_words(
        row_payload -> 'proposition' ->> 'relation', row_payload -> 'deed',
        (row_payload ->> 'confidence')::integer)
      ELSE format('%s %s %s',
        row_payload -> 'proposition' ->> 'subject',
        row_payload -> 'proposition' ->> 'relation',
        row_payload -> 'proposition' ->> 'object')
      END,
      row_payload ->> 'status',
      row_payload ->> 'confidence')
    WHEN 'EpisodeRecorded' THEN format(
      'episode %s%s %s in %s',
      row_payload ->> 'sourceEventType',
      CASE row_payload ->> 'sourceEventType' WHEN 'visitor.sense' THEN ' light'
        WHEN 'visitor.media' THEN ' photo photograph picture film recording' ELSE '' END,
      (SELECT string_agg(participant, ' ' ORDER BY ordinal)
         FROM jsonb_array_elements_text(coalesce(row_payload -> 'participants', '[]'::jsonb))
              WITH ORDINALITY AS listed (participant, ordinal)),
      row_payload -> 'place' ->> 'spaceId')
  END
$$;
