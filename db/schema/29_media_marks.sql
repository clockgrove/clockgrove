-- What players write on a brought photo or recording, and what tearing one up closes (issue 1932).

-- The words written on things. The journal names a writing by its id and never holds its words, so they
-- can be erased with the thing's own. `object_id` is set by the event that puts them on the thing: until
-- then a row is only held for its command, and nobody reads it.
CREATE TABLE clockgrove.media_writings (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  writing_id text NOT NULL CHECK (writing_id ~ '^[0-9a-f]{64}$'),
  principal_id text NOT NULL,
  words text NOT NULL,
  object_id text,
  recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  -- Until issue 2051 an attempt in a player's own words held its whole sentence here while it was decided.
  CHECK (char_length(words) BETWEEN 1 AND CASE WHEN object_id IS NULL THEN 512 ELSE 280 END),
  PRIMARY KEY (tenant_id, world_id, writing_id),
  FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove.worlds(tenant_id, world_id) ON DELETE CASCADE
);
ALTER TABLE clockgrove.media_writings ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.media_writings FORCE ROW LEVEL SECURITY;
CREATE INDEX media_writings_thing_idx ON clockgrove.media_writings (tenant_id, world_id, object_id)
  WHERE object_id IS NOT NULL;
CREATE INDEX media_writings_held_idx ON clockgrove.media_writings (tenant_id, world_id, recorded_at)
  WHERE object_id IS NULL;
CREATE INDEX events_marks_idx ON clockgrove.journal_events (tenant_id, world_id, (payload ->> 'objectId'))
  WHERE event_type IN ('visitor.written', 'visitor.replied');
CREATE INDEX events_torn_idx ON clockgrove.journal_events (tenant_id, world_id, (payload ->> 'targetId'))
  WHERE event_type = 'visitor.use' AND payload ->> 'use' = 'tear';

-- Holds checked words for the command that writes them; false when that command's id already holds
-- others. What a command that never settled left behind goes at the world's next writing a day later.
CREATE FUNCTION clockgrove.hold_media_writing(t text, w text, id text, said text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF NOT clockgrove.has_runtime_context(t) THEN
    RAISE EXCEPTION 'writing refused' USING ERRCODE = '42501';
  END IF;
  DELETE FROM clockgrove.media_writings AS old
   WHERE old.tenant_id = t AND old.world_id = w AND old.object_id IS NULL
     AND old.recorded_at < statement_timestamp() - interval '1 day';
  INSERT INTO clockgrove.media_writings (tenant_id, world_id, writing_id, principal_id, words)
    VALUES (t, w, id, clockgrove.runtime_principal_id(), said) ON CONFLICT DO NOTHING;
  RETURN EXISTS (SELECT 1 FROM clockgrove.media_writings AS held
    WHERE (held.tenant_id, held.world_id, held.writing_id) = (t, w, id)
      AND held.principal_id = clockgrove.runtime_principal_id() AND held.words = said);
END $$;
REVOKE ALL ON FUNCTION clockgrove.hold_media_writing(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.hold_media_writing(text,text,text,text) TO clockgrove_runtime;

-- The caller's own words, held for a command and on nothing yet. This and the next are called only by
-- the Worker before issue 2051, which still serves while a deploy upgrades the database.
CREATE FUNCTION clockgrove.held_media_writing(t text, w text, id text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT held.words FROM clockgrove.media_writings AS held
   WHERE clockgrove.has_runtime_context(t) AND (held.tenant_id, held.world_id, held.writing_id) = (t, w, id)
     AND held.principal_id = clockgrove.runtime_principal_id() AND held.object_id IS NULL
$$;
REVOKE ALL ON FUNCTION clockgrove.held_media_writing(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.held_media_writing(text,text,text) TO clockgrove_runtime;

-- Lets go of the words of a command that was refused; never of words already on a thing.
CREATE FUNCTION clockgrove.drop_media_writing(t text, w text, id text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  DELETE FROM clockgrove.media_writings AS held
   WHERE clockgrove.has_runtime_context(t) AND (held.tenant_id, held.world_id, held.writing_id) = (t, w, id)
     AND held.principal_id = clockgrove.runtime_principal_id() AND held.object_id IS NULL
$$;
REVOKE ALL ON FUNCTION clockgrove.drop_media_writing(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.drop_media_writing(text,text,text) TO clockgrove_runtime;

-- Puts held words on the thing their event names, once and only their writer's. Named to run before
-- visitor_speech_review, which reads them.
CREATE FUNCTION clockgrove.place_media_writing() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  -- An item is erased under this lock, so its writings are placed first and erased with it, or never kept.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(
    'media_items/' || NEW.tenant_id || '/' || NEW.world_id || '/' || (NEW.payload ->> 'mediaId'), 1926));
  UPDATE clockgrove.media_writings AS held SET object_id = NEW.payload ->> 'objectId'
   WHERE (held.tenant_id, held.world_id, held.writing_id) = (NEW.tenant_id, NEW.world_id, NEW.payload ->> 'writingId')
     AND held.principal_id = NEW.principal_id AND held.object_id IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'writing not held' USING ERRCODE = '42501'; END IF;
  DELETE FROM clockgrove.media_writings AS late
   WHERE (late.tenant_id, late.world_id, late.writing_id) = (NEW.tenant_id, NEW.world_id, NEW.payload ->> 'writingId')
     AND NOT EXISTS (SELECT 1 FROM clockgrove.media_items AS kept
       WHERE (kept.tenant_id, kept.world_id, kept.item_id) = (NEW.tenant_id, NEW.world_id, NEW.payload ->> 'mediaId')
         AND kept.state <> 'erased');
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION clockgrove.place_media_writing() FROM PUBLIC;
CREATE TRIGGER media_writing_placed AFTER INSERT ON clockgrove.journal_events FOR EACH ROW
  WHEN (NEW.event_type = 'visitor.written') EXECUTE FUNCTION clockgrove.place_media_writing();

-- Tearing a thing up queues its item to be erased, in the same transaction: from then on nobody opens
-- its file or reads its words, whenever the world confirms.
CREATE FUNCTION clockgrove.close_torn_media() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  INSERT INTO clockgrove.media_gone (tenant_id, world_id, item_id, principal_id)
    SELECT e.tenant_id, e.world_id, e.payload ->> 'mediaId', e.principal_id FROM clockgrove.events AS e
     WHERE e.tenant_id = NEW.tenant_id AND e.world_id = NEW.world_id AND e.timeline_id = NEW.timeline_id
       AND e.partition_id = NEW.partition_id AND e.event_type = 'visitor.brought'
       AND e.payload ->> 'objectId' = NEW.payload ->> 'targetId'
    ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION clockgrove.close_torn_media() FROM PUBLIC;
CREATE TRIGGER media_torn AFTER INSERT ON clockgrove.journal_events FOR EACH ROW
  WHEN (NEW.event_type = 'visitor.use' AND NEW.payload ->> 'use' = 'tear') EXECUTE FUNCTION clockgrove.close_torn_media();

-- What a play of a brought thing shows: what had been written on it by then, oldest first, then its own
-- words. NULL once they are erased, or closed while the world erases the file.
CREATE FUNCTION clockgrove.played_media_words(t text, w text, played_event text, listener text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT coalesce((
      SELECT string_agg('Written on it: “' || mark.words || E'”\n', '' ORDER BY wrote.partition_sequence)
        FROM clockgrove.journal_events AS wrote
        JOIN clockgrove.media_writings AS mark
          ON (mark.tenant_id, mark.world_id, mark.writing_id) = (t, w, wrote.payload ->> 'writingId')
       WHERE wrote.tenant_id = t AND wrote.world_id = w AND wrote.event_type = 'visitor.written'
         AND NOT EXISTS (SELECT FROM clockgrove.player_mutes AS mute
           WHERE (mute.tenant_id, mute.world_id, mute.principal_id, mute.muted_id) = (t, w, listener, mark.principal_id))
         AND wrote.payload ->> 'objectId' = played.payload ->> 'objectId'
         AND wrote.partition_id = played.partition_id AND wrote.partition_sequence < played.partition_sequence
         AND (wrote.timeline_id = played.timeline_id OR EXISTS (
           SELECT 1 FROM clockgrove.public_graph_fork_cut(t, w, played.timeline_id) AS cut
            WHERE cut.partition_id = wrote.partition_id AND cut.parent_timeline_id = wrote.timeline_id
              AND wrote.partition_sequence <= cut.head_sequence))), '') ||
      CASE WHEN kept.words IS NOT NULL AND EXISTS (SELECT FROM clockgrove.player_mutes AS mute
        WHERE (mute.tenant_id, mute.world_id, mute.principal_id, mute.muted_id) = (t, w, listener, kept.principal_id))
      THEN '' ELSE kept.words END
    FROM clockgrove.journal_events AS played
    JOIN clockgrove.media_items AS kept
      ON (kept.tenant_id, kept.world_id, kept.item_id) = (t, w, played.payload ->> 'mediaId')
   WHERE played.tenant_id = t AND played.world_id = w AND played.event_id = played_event
     AND NOT EXISTS (SELECT 1 FROM clockgrove.media_gone AS gone
       WHERE (gone.tenant_id, gone.world_id, gone.item_id) = (t, w, kept.item_id))
$$;
REVOKE ALL ON FUNCTION clockgrove.played_media_words(text,text,text,text) FROM PUBLIC;

-- A resident's recollection is independent of the visitor who asked them.
CREATE FUNCTION clockgrove.played_media_words(t text, w text, played_event text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT clockgrove.played_media_words(t, w, played_event, NULL)
$$;
REVOKE ALL ON FUNCTION clockgrove.played_media_words(text,text,text) FROM PUBLIC;

-- Whether an item is being erased, as a torn one is (issue 1932): not even its sender reads its words or
-- opens its file while the world has yet to confirm. NULL without the tenant's runtime context.
CREATE FUNCTION clockgrove.media_closed(t text, w text, item text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT EXISTS (SELECT FROM clockgrove.media_gone AS gone
    WHERE (gone.tenant_id, gone.world_id, gone.item_id) = (t, w, item))
  WHERE clockgrove.has_runtime_context(t)
$$;
REVOKE ALL ON FUNCTION clockgrove.media_closed(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.media_closed(text, text, text) TO clockgrove_runtime;

-- A recap can quote only its author's surviving writing, never the whole attempt or another mark.
CREATE FUNCTION clockgrove.own_writing(t text, w text, written_event text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT mark.words
    FROM clockgrove.events e JOIN clockgrove.media_writings mark
      ON (mark.tenant_id, mark.world_id, mark.writing_id, mark.object_id) =
         (t, w, e.payload->>'writingId', e.payload->>'objectId')
   WHERE clockgrove.has_runtime_context(t) AND (e.tenant_id,e.world_id,e.event_id) = (t,w,written_event)
     AND e.event_type = 'visitor.written' AND mark.principal_id = clockgrove.runtime_principal_id()
     AND e.principal_id = mark.principal_id
     AND NOT clockgrove.media_closed(t,w,e.payload->>'mediaId')
$$;
REVOKE ALL ON FUNCTION clockgrove.own_writing(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.own_writing(text,text,text) TO clockgrove_runtime;
