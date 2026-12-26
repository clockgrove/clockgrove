-- The external document id must survive a lost put answer and even world purge until
-- GroveIndex proves erasure. Keep no desk, tenant, world, timeline or room id here.
-- The destination digest uses the desk's worldIssuer encoding.
CREATE TABLE clockgrove.media_search_items (
  destination bytea NOT NULL, thing text NOT NULL, room_digest bytea,
  missing boolean NOT NULL DEFAULT false, restore_id text, removal_sent boolean NOT NULL DEFAULT false,
  published boolean NOT NULL DEFAULT false, checked_at timestamptz, claim uuid,
  PRIMARY KEY (destination, thing)
);
ALTER TABLE clockgrove.media_search_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.media_search_items FORCE ROW LEVEL SECURITY;
CREATE INDEX media_search_due ON clockgrove.media_search_items (destination, checked_at NULLS FIRST);
CREATE INDEX events_brought_thing ON clockgrove.events (tenant_id,world_id,(payload->>'objectId'))
  WHERE event_type='visitor.brought';

CREATE FUNCTION clockgrove.media_search_due(t text, w text, ticket uuid, most integer)
RETURNS TABLE(thing_id text, rooms text[], moved boolean, published_once boolean,
              missing_once boolean, last_restore text,
              words text, times jsonb, media_kind text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  target bytea := sha256(convert_to(t,'UTF8') || '\x00'::bytea || convert_to(w,'UTF8'));
BEGIN
  IF clockgrove.runtime_tenant_id() IS DISTINCT FROM t OR
     clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w THEN RETURN; END IF;

  -- The committed bring is itself the durable dispatch. A receipt alone never qualifies.
  INSERT INTO clockgrove.media_search_items (destination,thing)
    SELECT target,e.payload->>'objectId'
    FROM clockgrove.events e JOIN clockgrove.media_desk_items m
      ON (m.tenant_id,m.world_id,m.item_id)=(t,w,e.payload->>'mediaId')
    WHERE e.tenant_id=t AND e.world_id=w AND e.event_type='visitor.brought'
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
      SELECT FROM clockgrove.events e JOIN clockgrove.media_desk_items m
        ON (m.tenant_id,m.world_id,m.item_id)=(t,w,e.payload->>'mediaId')
      WHERE e.tenant_id=t AND e.world_id=w AND e.event_type='visitor.brought'
        AND e.payload->>'objectId'=s.thing AND m.state<>'erased'
    )) DESC, s.missing DESC, s.checked_at NULLS FIRST, s.thing LIMIT most FOR UPDATE SKIP LOCKED
  ), claimed AS (
    UPDATE clockgrove.media_search_items s SET checked_at=statement_timestamp(), claim=ticket
    FROM due WHERE (s.destination,s.thing)=(target,due.thing) RETURNING s.*
  )
  SELECT c.thing,place.locations,sha256(convert_to(place.locations::text,'UTF8')) IS DISTINCT FROM c.room_digest,
         c.published,c.missing,c.restore_id,m.words,m.times,m.kind
  FROM claimed c LEFT JOIN LATERAL (
    SELECT e.timeline_id,e.partition_id,e.payload FROM clockgrove.events e
    WHERE e.tenant_id=t AND e.world_id=w AND e.event_type='visitor.brought'
      AND e.payload->>'objectId'=c.thing ORDER BY e.journal_position LIMIT 1
  ) brought ON true
  LEFT JOIN clockgrove.media_desk_items m
    ON (m.tenant_id,m.world_id,m.item_id)=(t,w,brought.payload->>'mediaId')
  CROSS JOIN LATERAL (
    SELECT coalesce(array_agg(DISTINCT field #>> '{1,1}' ORDER BY field #>> '{1,1}'),
                    ARRAY[brought.payload->>'spaceId']) AS locations
    FROM clockgrove.timelines tl JOIN clockgrove.partition_state_rows r
      ON (r.tenant_id,r.timeline_id,r.partition_id,r.collection,r.row_key)
         =(t,tl.timeline_id,brought.partition_id,'thing',c.thing)
    CROSS JOIN LATERAL jsonb_array_elements(r.value->1) field
    WHERE tl.tenant_id=t AND tl.world_id=w AND tl.state='active' AND field->>0='spaceId'
  ) place;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.media_search_due(text,text,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.media_search_due(text,text,uuid,integer) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.media_search_checked(t text,w text,ticket uuid,named text,result text,locations text[], restored text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  target bytea := sha256(convert_to(t,'UTF8') || '\x00'::bytea || convert_to(w,'UTF8'));
  indexed boolean;
BEGIN
  IF clockgrove.runtime_tenant_id() IS DISTINCT FROM t OR
     clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w THEN RETURN; END IF;
  SELECT s.published INTO indexed FROM clockgrove.media_search_items s
    WHERE (s.destination,s.thing,s.claim)=(target,named,ticket) FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  IF result='missing' AND indexed AND EXISTS (SELECT FROM clockgrove.media_search_items s
    WHERE (s.destination,s.thing)=(target,named) AND s.missing AND s.restore_id IS NOT DISTINCT FROM restored) THEN
    INSERT INTO clockgrove.media_desk_gone (tenant_id,world_id,item_id,principal_id)
      SELECT t,w,m.item_id,m.principal_id FROM clockgrove.events e JOIN clockgrove.media_desk_items m
        ON (m.tenant_id,m.world_id,m.item_id)=(t,w,e.payload->>'mediaId')
      WHERE e.tenant_id=t AND e.world_id=w AND e.event_type='visitor.brought'
        AND e.payload->>'objectId'=named AND m.state<>'erased'
      ON CONFLICT DO NOTHING;
  ELSIF result='removed' THEN
    DELETE FROM clockgrove.media_search_items WHERE (destination,thing)=(target,named);
    RETURN;
  END IF;
  UPDATE clockgrove.media_search_items SET claim=NULL, published=published OR result='held',
    missing=result='missing', removal_sent=result='removing',
    restore_id=CASE WHEN result='held' THEN restored ELSE restore_id END,
    room_digest=CASE WHEN result='held' THEN sha256(convert_to(locations::text,'UTF8')) ELSE room_digest END
    WHERE (destination,thing)=(target,named);
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.media_search_checked(text,text,uuid,text,text,text[],text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.media_search_checked(text,text,uuid,text,text,text[],text) TO clockgrove_runtime;
