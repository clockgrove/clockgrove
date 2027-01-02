CREATE TABLE clockgrove.media_gone (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  item_id text NOT NULL,
  principal_id text NOT NULL,
  tries integer NOT NULL DEFAULT 0,
  next_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  -- Whom the thing's withdrawal names.
  deletes_as text NOT NULL DEFAULT 'world' CHECK (deletes_as IN ('bringer', 'owner', 'world')),
  PRIMARY KEY (tenant_id, world_id, item_id),
  FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove.worlds(tenant_id, world_id) ON DELETE CASCADE
);
ALTER TABLE clockgrove.media_gone ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.media_gone FORCE ROW LEVEL SECURITY;
CREATE INDEX media_gone_next_idx ON clockgrove.media_gone (next_at);

-- Takes up to `most` queued items to finish, of any world, or the one named: the next try comes after a
-- wait that grows from two minutes to a day. The one named is an item, or the thing it became. `held`: its words are still kept.
CREATE FUNCTION clockgrove.media_gone_due(most integer, named text)
RETURNS TABLE(tenant_id text, world_id text, item_id text, principal_id text, held boolean)
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH due AS (
    SELECT gone.tenant_id, gone.world_id, gone.item_id FROM clockgrove.media_gone AS gone
     WHERE gone.next_at <= statement_timestamp() AND (named IS NULL OR gone.item_id = named
       OR named = 'brought.' || left(encode(sha256(convert_to(gone.item_id, 'UTF8')), 'hex'), 32))
     ORDER BY gone.next_at LIMIT most FOR UPDATE SKIP LOCKED
  )
  UPDATE clockgrove.media_gone AS gone SET tries = gone.tries + 1,
      next_at = statement_timestamp() + least(interval '1 day', interval '2 minutes' * (gone.tries + 1) * (gone.tries + 1))
    FROM due WHERE (gone.tenant_id, gone.world_id, gone.item_id) = (due.tenant_id, due.world_id, due.item_id)
  RETURNING gone.tenant_id, gone.world_id, gone.item_id, gone.principal_id, EXISTS (
    SELECT 1 FROM clockgrove.media_items AS kept
     WHERE (kept.tenant_id, kept.world_id, kept.item_id) = (gone.tenant_id, gone.world_id, gone.item_id)
       AND kept.state <> 'erased')
$$;
REVOKE ALL ON FUNCTION clockgrove.media_gone_due(integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.media_gone_due(integer,text) TO clockgrove_runtime;

-- Forgets a queued item as whoever brought it would (forget_media_thing), whether or not it became a
-- thing. The caller holds the item's lock.
CREATE FUNCTION clockgrove.forget_gone_media(t text, w text, item text) RETURNS TABLE(storage_key text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  thing text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM clockgrove.media_gone AS gone
    WHERE (gone.tenant_id, gone.world_id, gone.item_id) = (t, w, item)) THEN
    RAISE EXCEPTION 'media item not gone' USING ERRCODE = '42501';
  END IF;
  SELECT e.payload ->> 'objectId' INTO thing FROM clockgrove.journal_events AS e
   WHERE e.tenant_id = t AND e.world_id = w AND e.event_type = 'visitor.brought' AND e.payload ->> 'mediaId' = item LIMIT 1;
  IF thing IS NOT NULL THEN
    RETURN QUERY SELECT erased.storage_key FROM clockgrove.forget_media_thing(t, w, item, thing) AS erased;
  ELSE
    UPDATE clockgrove.media_items AS kept SET state = 'erased', words = NULL, recorded_at = statement_timestamp()
     WHERE (kept.tenant_id, kept.world_id, kept.item_id) = (t, w, item) AND kept.state <> 'erased';
  END IF;
END $$;
REVOKE ALL ON FUNCTION clockgrove.forget_gone_media(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.forget_gone_media(text,text,text) TO clockgrove_runtime;

-- Where the thing a queued item became still stands: the places it was brought to, in timelines still
-- running. An archived one takes no command: its reads leave the thing out (forgotten_on_archive). A
-- branch shows nothing its parent has withdrawn. One that was torn up stays, broken (issue 1932).
CREATE FUNCTION clockgrove.gone_media_places(t text, w text, item text)
RETURNS TABLE(thing text, timeline_id text, space_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT e.payload ->> 'objectId', e.timeline_id, e.space_id FROM clockgrove.events AS e
    JOIN clockgrove.media_gone AS gone ON (gone.tenant_id, gone.world_id, gone.item_id) = (t, w, item)
    JOIN clockgrove.timelines AS line ON (line.tenant_id, line.world_id, line.timeline_id) = (t, w, e.timeline_id)
   WHERE e.tenant_id = t AND e.world_id = w AND e.event_type = 'visitor.brought' AND e.payload ->> 'mediaId' = item
     AND line.state = 'active'
     AND NOT EXISTS (SELECT 1 FROM clockgrove.events AS out WHERE out.tenant_id = t AND out.world_id = w
       AND out.timeline_id = e.timeline_id AND out.event_type = 'visitor.withdrawn'
       AND out.payload ->> 'objectId' = e.payload ->> 'objectId')
     AND NOT EXISTS (SELECT 1 FROM clockgrove.events AS torn WHERE torn.tenant_id = t AND torn.world_id = w
       AND torn.timeline_id = e.timeline_id AND torn.partition_id = e.partition_id AND torn.event_type = 'visitor.use'
       AND torn.payload ->> 'use' = 'tear' AND torn.payload ->> 'targetId' = e.payload ->> 'objectId')
$$;
REVOKE ALL ON FUNCTION clockgrove.gone_media_places(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.gone_media_places(text,text,text) TO clockgrove_runtime;

-- Takes an item off the queue once its words are forgotten and nothing of it stands.
CREATE FUNCTION clockgrove.gone_media_done(t text, w text, item text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  DELETE FROM clockgrove.media_gone AS gone WHERE (gone.tenant_id, gone.world_id, gone.item_id) = (t, w, item)
    AND NOT EXISTS (SELECT 1 FROM clockgrove.gone_media_places(t, w, item))
    AND NOT EXISTS (SELECT 1 FROM clockgrove.media_items AS kept
      WHERE (kept.tenant_id, kept.world_id, kept.item_id) = (t, w, item) AND kept.state <> 'erased');
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION clockgrove.gone_media_done(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.gone_media_done(text,text,text) TO clockgrove_runtime;

-- For whom the world itself, by its system principal, may take a thing out: its item is queued for
-- deletion, and its words are forgotten. NULL if it may not.
CREATE FUNCTION clockgrove.world_withdraws(t text, w text, thing text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT gone.deletes_as FROM clockgrove.journal_events AS e JOIN clockgrove.media_gone AS gone
      ON (gone.tenant_id, gone.world_id, gone.item_id) = (t, w, e.payload ->> 'mediaId')
   WHERE clockgrove.has_runtime_context(t) AND clockgrove.runtime_principal_id() = 'system:world:' || w
     AND NOT clockgrove.brought_media_held(t, w, thing)
     AND e.tenant_id = t AND e.world_id = w AND e.event_type = 'visitor.brought' AND e.payload ->> 'objectId' = thing
   LIMIT 1
$$;
REVOKE ALL ON FUNCTION clockgrove.world_withdraws(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.world_withdraws(text,text,text) TO clockgrove_runtime;

-- Queues the deletion of the caller's own item, named by its id, its thing's or its upload's, once no
-- membership of theirs in the world is in force: whoever left or was removed may still erase what they
-- sent. The item, or NULL, which says nothing of why.
CREATE FUNCTION clockgrove.erase_former_media(t text, w text, key text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  queued text;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE OR EXISTS (
    SELECT 1 FROM clockgrove.world_memberships AS m
     WHERE m.tenant_id = t AND m.world_id = w AND m.principal_id = clockgrove.runtime_principal_id()
       AND clockgrove.membership_in_force(m)) THEN RETURN NULL; END IF;
  INSERT INTO clockgrove.media_gone AS gone (tenant_id, world_id, item_id, principal_id, deletes_as)
    SELECT t, w, own.item_id, own.principal_id, 'bringer' FROM clockgrove.media_items AS own
     WHERE own.tenant_id = t AND own.world_id = w AND own.principal_id = clockgrove.runtime_principal_id()
       AND own.state <> 'erased'
       AND (key IN (own.item_id, 'brought.' || left(encode(sha256(convert_to(own.item_id, 'UTF8')), 'hex'), 32))
         OR EXISTS (SELECT 1 FROM clockgrove.media_uploads AS sent WHERE sent.tenant_id = t AND sent.world_id = w
           AND sent.item_id = own.item_id AND sent.principal_id = own.principal_id AND sent.upload_id = key))
    ON CONFLICT (tenant_id, world_id, item_id) DO UPDATE SET next_at = least(gone.next_at, statement_timestamp())
    RETURNING gone.item_id INTO queued;
  RETURN queued;
END $$;
REVOKE ALL ON FUNCTION clockgrove.erase_former_media(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.erase_former_media(text,text,text) TO clockgrove_runtime;

-- The forgotten things an archived branch never records as withdrawn: it takes no more commands, yet its
-- history can still be read. Nothing for any other timeline, whose own withdrawals say what left it.
CREATE FUNCTION clockgrove.forgotten_on_archive(t text, w text, tl text) RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT f.object_id FROM clockgrove.media_forgettings AS f
    JOIN clockgrove.timelines AS line ON (line.tenant_id, line.world_id, line.timeline_id) = (t, w, tl)
   WHERE clockgrove.has_runtime_context(t) AND f.tenant_id = t AND f.world_id = w AND line.state = 'archived'
$$;
REVOKE ALL ON FUNCTION clockgrove.forgotten_on_archive(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.forgotten_on_archive(text,text,text) TO clockgrove_runtime;
