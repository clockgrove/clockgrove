-- A pending put may have reached the server even when its answer was lost. Keep the id
-- through world purge until GroveIndex confirms erasure. Never copy the words here.
CREATE TABLE clockgrove.media_search_items (
  tenant_id text NOT NULL, world_id text NOT NULL, item_id text NOT NULL,
  thing text NOT NULL, timeline_id text NOT NULL, partition_id text NOT NULL,
  room text NOT NULL, published boolean NOT NULL DEFAULT false,
  checked_at timestamptz, claim uuid,
  PRIMARY KEY (tenant_id, world_id, item_id)
);
ALTER TABLE clockgrove.media_search_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.media_search_items FORCE ROW LEVEL SECURITY;
CREATE INDEX media_search_due ON clockgrove.media_search_items (tenant_id, world_id, checked_at NULLS FIRST);

CREATE FUNCTION clockgrove.media_search_due(t text, w text, ticket uuid, most integer)
RETURNS TABLE(item text, thing_id text, room_id text, indexed_room text, published_once boolean,
              words text, times jsonb, media_kind text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.runtime_tenant_id() IS DISTINCT FROM t OR
     clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w THEN RETURN; END IF;

  -- The committed bring is itself the durable dispatch. A receipt alone never qualifies.
  INSERT INTO clockgrove.media_search_items (tenant_id,world_id,item_id,thing,timeline_id,partition_id,room)
    SELECT t,w,m.item_id,e.payload->>'objectId',e.timeline_id,e.partition_id,e.payload->>'spaceId'
    FROM clockgrove.events e JOIN clockgrove.media_desk_items m
      ON (m.tenant_id,m.world_id,m.item_id)=(t,w,e.payload->>'mediaId')
    WHERE e.tenant_id=t AND e.world_id=w AND e.event_type='visitor.brought'
      AND m.state<>'erased' AND (m.kind='photo' OR m.times IS NOT NULL)
      AND NOT EXISTS (SELECT FROM clockgrove.media_search_items s
                      WHERE (s.tenant_id,s.world_id,s.item_id)=(t,w,m.item_id))
    LIMIT most ON CONFLICT DO NOTHING;

  RETURN QUERY WITH due AS (
    SELECT s.item_id FROM clockgrove.media_search_items s
    WHERE s.tenant_id=t AND s.world_id=w
      -- One cron interval recovers a worker lost in flight.
      AND (s.claim IS NULL OR s.checked_at < statement_timestamp() - interval '5 minutes')
    ORDER BY s.checked_at NULLS FIRST, s.item_id LIMIT most FOR UPDATE SKIP LOCKED
  ), claimed AS (
    UPDATE clockgrove.media_search_items s SET checked_at=statement_timestamp(), claim=ticket
    FROM due WHERE (s.tenant_id,s.world_id,s.item_id)=(t,w,due.item_id) RETURNING s.*
  )
  SELECT c.item_id,c.thing,coalesce((
    SELECT field #>> '{1,1}' FROM jsonb_array_elements(r.value->1) field WHERE field->>0='spaceId'
  ),c.room),c.room,c.published,m.words,m.times,m.kind
  FROM claimed c LEFT JOIN clockgrove.media_desk_items m
    ON (m.tenant_id,m.world_id,m.item_id)=(t,w,c.item_id)
  LEFT JOIN clockgrove.partition_state_rows r
    ON (r.tenant_id,r.timeline_id,r.partition_id,r.collection,r.row_key)=(t,c.timeline_id,c.partition_id,'thing',c.thing);
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.media_search_due(text,text,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.media_search_due(text,text,uuid,integer) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.media_search_checked(t text,w text,ticket uuid,named text,result text,location text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.runtime_tenant_id() IS DISTINCT FROM t OR
     clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w THEN RETURN; END IF;
  PERFORM FROM clockgrove.media_search_items s
    WHERE (s.tenant_id,s.world_id,s.item_id,s.claim)=(t,w,named,ticket) FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  IF result='missing' THEN
    INSERT INTO clockgrove.media_desk_gone (tenant_id,world_id,item_id,principal_id)
      SELECT t,w,named,m.principal_id FROM clockgrove.media_desk_items m
      JOIN clockgrove.media_search_items s USING (tenant_id,world_id,item_id)
      WHERE (m.tenant_id,m.world_id,m.item_id)=(t,w,named) AND m.state<>'erased' AND s.published
      ON CONFLICT DO NOTHING;
  ELSIF result='removed' THEN
    DELETE FROM clockgrove.media_search_items s WHERE (s.tenant_id,s.world_id,s.item_id)=(t,w,named)
      AND NOT EXISTS (SELECT FROM clockgrove.media_desk_items m
        WHERE (m.tenant_id,m.world_id,m.item_id)=(t,w,named) AND m.state<>'erased');
  END IF;
  UPDATE clockgrove.media_search_items SET claim=NULL, published=published OR result='held',
    room=CASE WHEN result='held' THEN location ELSE room END
    WHERE (tenant_id,world_id,item_id)=(t,w,named);
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.media_search_checked(text,text,uuid,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.media_search_checked(text,text,uuid,text,text,text) TO clockgrove_runtime;
