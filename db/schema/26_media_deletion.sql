-- Really deleting a brought photo or recording (issue 1930): who may, what of it is forgotten, and
-- the prompts that quoted its words.
CREATE INDEX events_withdrawn_idx ON clockgrove.events (tenant_id, world_id, (payload ->> 'objectId'))
  WHERE event_type = 'visitor.withdrawn';

-- Whether a brought thing's desk item is still kept: until it is erased the thing stays.
CREATE FUNCTION clockgrove.brought_media_held(t text, w text, thing text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT NOT clockgrove.has_runtime_context(t)
    OR NOT EXISTS (SELECT 1 FROM clockgrove.erased_brought_things(t, w) AS gone WHERE gone.object_id = thing)
$$;
REVOKE ALL ON FUNCTION clockgrove.brought_media_held(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.brought_media_held(text,text,text) TO clockgrove_runtime;

-- One row for each brought thing the characters forgot. How many a world has is its forgetting epoch:
-- what was read under an earlier one may hold a forgotten thing's words. `swept_at`: the late sweep
-- has erased what was written while the forgetting ran.
CREATE TABLE clockgrove.media_forgettings (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  object_id text NOT NULL,
  forgotten_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  swept_at timestamptz,
  PRIMARY KEY (tenant_id, world_id, object_id),
  FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove.worlds(tenant_id, world_id) ON DELETE CASCADE
);
ALTER TABLE clockgrove.media_forgettings ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.media_forgettings FORCE ROW LEVEL SECURITY;
CREATE INDEX media_forgettings_unswept_idx ON clockgrove.media_forgettings (forgotten_at) WHERE swept_at IS NULL;

-- The runs whose context held a forgotten thing's words, so whatever they still write is erased too.
CREATE TABLE clockgrove.media_forgotten_runs (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  run_id text NOT NULL,
  object_id text NOT NULL,
  marked_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, run_id, object_id),
  FOREIGN KEY (tenant_id, world_id, object_id)
    REFERENCES clockgrove.media_forgettings(tenant_id, world_id, object_id) ON DELETE CASCADE
);
ALTER TABLE clockgrove.media_forgotten_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.media_forgotten_runs FORCE ROW LEVEL SECURITY;
CREATE INDEX media_forgotten_runs_thing_idx ON clockgrove.media_forgotten_runs (tenant_id, world_id, object_id);

-- Erased artifacts whose stored object is still to be deleted.
CREATE INDEX artifact_references_erased_idx ON clockgrove.artifact_references (tenant_id, storage_key)
  WHERE erased_at IS NOT NULL AND storage_key IS NOT NULL;

CREATE FUNCTION clockgrove.media_epoch(t text, w text) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT count(*) FROM clockgrove.media_forgettings AS f
   WHERE clockgrove.has_runtime_context(t) AND f.tenant_id = t AND f.world_id = w
$$;
REVOKE ALL ON FUNCTION clockgrove.media_epoch(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.media_epoch(text,text) TO clockgrove_runtime;

-- Whether a prompt prepared under the epoch `seen` may hold something forgotten since; it is erased
-- if so. The lock holds off a forgetting until the claim that asks has recorded the prompt's run.
CREATE FUNCTION clockgrove.prompt_outdated(t text, w text, seen bigint, prompt text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF NOT clockgrove.runtime_can_access(t, 'conversation') THEN
    RAISE EXCEPTION 'prompt check refused' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('brought-media/' || t || '/' || w, 1930));
  IF clockgrove.media_epoch(t, w) = seen THEN RETURN false; END IF;
  UPDATE clockgrove.artifact_references AS kept SET inline_content = NULL, erased_at = statement_timestamp()
   WHERE kept.tenant_id = t AND kept.world_id = w AND kept.artifact_id = prompt AND kept.erased_at IS NULL
     AND kept.artifact_id ~ ':prompt:run-[0-9a-f-]{36}$'
     AND NOT EXISTS (SELECT 1 FROM clockgrove.agent_runs AS r
       WHERE r.tenant_id = t AND r.run_id = right(kept.artifact_id, 40));
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION clockgrove.prompt_outdated(text,text,bigint,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.prompt_outdated(text,text,bigint,text) TO clockgrove_runtime;

-- The replies a session's later prompts leave out: said from a memory since forgotten. The saved
-- chat keeps them.
CREATE FUNCTION clockgrove.media_forgotten_replies(t text, s text) RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT DISTINCT r.input_message_id || ':reply'
    FROM clockgrove.agent_runs AS r JOIN clockgrove.media_forgotten_runs AS f USING (tenant_id, run_id)
   WHERE clockgrove.runtime_conversation_participant(t, s) AND r.tenant_id = t AND r.session_id = s
$$;
REVOKE ALL ON FUNCTION clockgrove.media_forgotten_replies(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.media_forgotten_replies(text,text) TO clockgrove_runtime;

-- The brought thing `key` names, by its own id or its desk item's, for the two who may delete it:
-- whoever brought it, and the world's owner. A membership holds `owner`, or the caller's verified
-- token names it (`claimed`), never for a character or a system identity. `here`: it stands in this
-- place, not withdrawn; `elsewhere`: it still stands where it was brought, in another place or timeline. Nobody else learns that it exists.
CREATE FUNCTION clockgrove.deletable_brought_media(t text, w text, tl text, s text, key text, claimed boolean)
RETURNS TABLE(item text, thing text, sender text, kind text, held boolean, here boolean, elsewhere boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH line AS (
    SELECT l.timeline_id, l.parent_timeline_id FROM clockgrove.timelines AS l
     WHERE (l.tenant_id, l.world_id, l.timeline_id) = (t, w, tl)
  ), brought AS (
    SELECT e.*, ARRAY(SELECT gone.timeline_id FROM clockgrove.events AS gone
        WHERE gone.tenant_id = t AND gone.world_id = w AND gone.event_type = 'visitor.withdrawn'
          AND gone.payload ->> 'objectId' = e.payload ->> 'objectId') AS withdrawn
      FROM clockgrove.events AS e
     WHERE e.tenant_id = t AND e.world_id = w AND e.event_type = 'visitor.brought'
       AND key IN (e.payload ->> 'objectId', e.payload ->> 'mediaId')
  )
  SELECT b.payload ->> 'mediaId', b.payload ->> 'objectId', b.principal_id, b.payload ->> 'mediaKind',
         clockgrove.brought_media_held(t, w, b.payload ->> 'objectId'),
         b.space_id = s AND NOT ARRAY[line.timeline_id, line.parent_timeline_id] && b.withdrawn
           -- A branch holds what its parent held when it was forked.
           AND (b.timeline_id = tl OR b.timeline_id = line.parent_timeline_id AND EXISTS (
             SELECT 1 FROM clockgrove.public_graph_fork_cut(t, w, tl) AS cut
              WHERE cut.partition_id = b.partition_id AND b.partition_sequence <= cut.head_sequence)),
         bool_or((b.space_id, b.timeline_id) <> (s, tl) AND NOT b.timeline_id = ANY (b.withdrawn)) OVER ()
    FROM brought AS b CROSS JOIN line
   WHERE clockgrove.has_runtime_context(t)
     AND (b.principal_id = clockgrove.runtime_principal_id() OR EXISTS (
       SELECT 1 FROM clockgrove.world_memberships AS m
        WHERE m.tenant_id = t AND m.world_id = w AND m.space_id = s
          AND m.timeline_id IN (line.timeline_id, line.parent_timeline_id)
          AND m.principal_id = clockgrove.runtime_principal_id() AND clockgrove.membership_in_force(m)
          AND ('owner' = ANY (m.roles) OR claimed) AND NOT 'actor' = ANY (m.roles)
          AND m.principal_id NOT LIKE 'system:%'))
   ORDER BY 6 DESC, 7 DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION clockgrove.deletable_brought_media(text,text,text,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.deletable_brought_media(text,text,text,text,text,boolean) TO clockgrove_runtime;

-- Whether a line a character noted may tell what the words said: they share a word, by its stem and
-- leaving out common ones. When the words are gone, or are in a script written without spaces, any may.
CREATE FUNCTION clockgrove.line_tells_words(words text, line text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path TO pg_catalog AS $$
  SELECT words IS NULL OR words ~ '[\u0E00-\u0EFF\u1000-\u109F\u1780-\u17FF\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]'
    OR tsvector_to_array(to_tsvector('pg_catalog.english', words || ' photo photograph picture image recording'))
      && tsvector_to_array(to_tsvector('pg_catalog.english', line))
$$;
REVOKE ALL ON FUNCTION clockgrove.line_tells_words(text,text) FROM PUBLIC;

-- Erases what a run stored of the words it recalled: its prompts, model calls, decision evidence,
-- tool checkpoints and proposals, and an answer never sent. What was said stays: a line a character
-- said can't be taken back. A turn still committing a world command keeps that command until it ends.
CREATE FUNCTION clockgrove.scrub_run_media(t text, run text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH own AS (
    SELECT r.session_id, r.prompt_artifact_id, r.started_at, r.status FROM clockgrove.agent_runs AS r
     WHERE r.tenant_id = t AND r.run_id = run
  ), stored(artifact_id) AS (
    SELECT own.prompt_artifact_id FROM own
    UNION SELECT unnest(ARRAY[step.input_artifact_id, step.output_artifact_id]) FROM clockgrove.run_steps AS step
      WHERE step.tenant_id = t AND step.run_id = run
    UNION SELECT 'talk-call:' || encode(sha256(convert_to(call.call_id, 'UTF8')), 'hex')
      FROM clockgrove.model_calls AS call WHERE call.tenant_id = t AND call.run_id = run
    UNION SELECT call.artifact_id FROM clockgrove.decision_calls AS call
      WHERE call.tenant_id = t AND call.run_id = run
    UNION SELECT call.artifact_id FROM clockgrove.decision_call_recoveries AS call
      WHERE call.tenant_id = t AND call.run_id = run
    -- Checkpoints name their session, not their run: those stored from this run on, before the next.
    UNION SELECT kept.artifact_id FROM own JOIN clockgrove.artifact_references AS kept
        ON kept.tenant_id = t AND starts_with(kept.artifact_id, own.session_id || ':')
       AND substr(kept.artifact_id, length(own.session_id) + 2) ~ '^(proposal|command|research|reply):'
       AND kept.created_at >= own.started_at
      WHERE NOT EXISTS (SELECT 1 FROM clockgrove.agent_runs AS later
        WHERE later.tenant_id = t AND later.session_id = own.session_id
          AND later.started_at > own.started_at AND later.started_at <= kept.created_at)
  ), needed(artifact_id) AS (
    SELECT message.content_artifact_id FROM own JOIN clockgrove.conversation_messages AS message
        ON message.tenant_id = t AND message.session_id = own.session_id
    UNION SELECT unnest(ARRAY[fiber.input_artifact_id] || CASE
        WHEN own.status = 'running' AND fiber.phase = 'committing' THEN ARRAY[fiber.reply_artifact_id, fiber.proposal_artifact_id] END)
      FROM own JOIN clockgrove.conversation_turn_fibers AS fiber
        ON fiber.tenant_id = t AND fiber.session_id = own.session_id
  )
  UPDATE clockgrove.artifact_references AS erased SET inline_content = NULL, erased_at = statement_timestamp()
   WHERE erased.tenant_id = t AND erased.erased_at IS NULL
     AND erased.artifact_id IN (SELECT stored.artifact_id FROM stored)
     AND NOT EXISTS (SELECT 1 FROM needed WHERE needed.artifact_id = erased.artifact_id)
$$;
REVOKE ALL ON FUNCTION clockgrove.scrub_run_media(text,text) FROM PUBLIC;

-- Takes out of characters' documents the lines these runs added since then that may tell the words,
-- and the same lines wherever a later version carries them, whoever wrote it. What such a line
-- replaced comes back; every other line stays. A version left with nothing is archived.
CREATE FUNCTION clockgrove.scrub_run_documents(t text, runs text[], words text, since timestamptz) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  document text;
  written record;
  gone text[];
  before text[];
  lines text[];
  told text[];
  cleaned text;
BEGIN
  FOR document IN
    SELECT DISTINCT v.document_id FROM clockgrove.actor_document_versions AS v
      JOIN clockgrove.document_change_sets AS change USING (tenant_id, change_set_id)
     WHERE v.tenant_id = t AND change.run_id = ANY (runs) AND v.created_at >= since ORDER BY 1
  LOOP
    PERFORM 1 FROM clockgrove.actor_documents AS d WHERE d.tenant_id = t AND d.document_id = document FOR UPDATE;
    gone := '{}';
    before := '{}';
    FOR written IN
      SELECT v.version, v.content, coalesce(change.run_id = ANY (runs), false) AND v.created_at >= since AS own
        FROM clockgrove.actor_document_versions AS v
        JOIN clockgrove.document_change_sets AS change USING (tenant_id, change_set_id)
       WHERE v.tenant_id = t AND v.document_id = document ORDER BY v.version
    LOOP
      lines := string_to_array(written.content, E'\n');
      SELECT coalesce(array_agg(DISTINCT line), '{}') INTO told FROM unnest(lines) AS line
       WHERE line = ANY (gone) OR written.own AND btrim(line) <> '' AND NOT line = ANY (before)
         AND clockgrove.line_tells_words(words, line);
      IF told <> '{}' THEN
        gone := gone || told;
        SELECT coalesce(string_agg(kept.line, E'\n' ORDER BY kept.place, kept.within), '') INTO cleaned FROM (
          SELECT line, place, 0::bigint AS within FROM unnest(lines) WITH ORDINALITY AS own(line, place)
           WHERE NOT line = ANY (told)
          UNION ALL SELECT line, (SELECT min(place) FROM unnest(lines) WITH ORDINALITY AS own(line, place)
              WHERE own.line = ANY (told)), within
            FROM unnest(before) WITH ORDINALITY AS earlier(line, within)
           WHERE btrim(line) <> '' AND NOT line = ANY (lines)
        ) AS kept;
        IF btrim(cleaned, E' \t\r\n') = '' THEN cleaned := ''; END IF;
        UPDATE clockgrove.actor_document_versions AS v
           SET content = cleaned, byte_length = octet_length(cleaned),
               source_hash = encode(sha256(convert_to(cleaned, 'UTF8')), 'hex'),
               state = CASE WHEN cleaned = '' THEN 'archived' ELSE v.state END
         WHERE v.tenant_id = t AND v.document_id = document AND v.version = written.version;
        IF cleaned = '' THEN
          UPDATE clockgrove.actor_documents AS d SET state = 'archived'
           WHERE d.tenant_id = t AND d.document_id = document AND d.current_version = written.version;
        END IF;
        lines := string_to_array(cleaned, E'\n');
      END IF;
      before := lines;
    END LOOP;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION clockgrove.scrub_run_documents(text,text[],text,timestamptz) FROM PUBLIC;

-- The runs whose context held a forgotten episode or belief, and those that read what such a run
-- left behind: a document line it added, in whichever version carries it, or its reply in the chat.
CREATE FUNCTION clockgrove.runs_recalling(t text, w text, recalled text[]) RETURNS text[]
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  touched text[];
  more text[];
BEGIN
  SELECT coalesce(array_agg(DISTINCT m.run_id), '{}') INTO touched
    FROM clockgrove.context_manifests AS m CROSS JOIN LATERAL jsonb_array_elements(m.entries) AS entry
   WHERE m.tenant_id = t AND m.world_id = w AND entry ->> 'decision' = 'included'
     AND entry ->> 'source' IN ('episode', 'belief') AND entry ->> 'sourceId' = ANY (recalled);
  WHILE touched <> '{}' LOOP
    WITH written AS (
      SELECT v.document_id, v.version, ARRAY(
          SELECT line FROM unnest(string_to_array(v.content, E'\n')) AS line
           WHERE btrim(line) <> '' AND NOT EXISTS (SELECT 1 FROM clockgrove.actor_document_versions AS earlier
             WHERE (earlier.tenant_id, earlier.document_id, earlier.version) = (t, v.document_id, v.version - 1)
               AND line = ANY (string_to_array(earlier.content, E'\n')))) AS added
        FROM clockgrove.document_change_sets AS change
        JOIN clockgrove.actor_document_versions AS v USING (tenant_id, change_set_id)
       WHERE change.tenant_id = t AND change.run_id = ANY (touched)
    ), carried AS (
      SELECT DISTINCT v.document_id, v.version::text AS version FROM written
        JOIN clockgrove.actor_document_versions AS v ON v.tenant_id = t AND v.document_id = written.document_id
         AND v.version >= written.version AND string_to_array(v.content, E'\n') && written.added
    ), said AS (
      SELECT DISTINCT r.session_id, r.input_message_id || ':reply' AS message_id FROM clockgrove.agent_runs AS r
       WHERE r.tenant_id = t AND r.run_id = ANY (touched)
    ), read AS (
      SELECT m.run_id, m.session_id, entry ->> 'source' AS source, entry ->> 'sourceId' AS source_id,
             entry ->> 'version' AS version
        FROM clockgrove.context_manifests AS m CROSS JOIN LATERAL jsonb_array_elements(m.entries) AS entry
       WHERE m.tenant_id = t AND m.world_id = w AND NOT m.run_id = ANY (touched)
         AND entry ->> 'decision' = 'included' AND entry ->> 'source' IN ('document', 'message')
    )
    SELECT array_agg(DISTINCT found.run_id) INTO more FROM (
      SELECT read.run_id FROM read JOIN carried ON read.source = 'document'
         AND (read.source_id, read.version) = (carried.document_id, carried.version)
      UNION ALL SELECT read.run_id FROM read JOIN said ON read.source = 'message'
         AND (read.session_id, read.source_id) = (said.session_id, said.message_id)
      UNION ALL SELECT child.run_id FROM clockgrove.agent_runs AS child
       WHERE child.tenant_id = t AND child.parent_run_id = ANY (touched) AND NOT child.run_id = ANY (touched)
    ) AS found;
    EXIT WHEN more IS NULL;
    touched := touched || more;
  END LOOP;
  RETURN touched;
END $$;
REVOKE ALL ON FUNCTION clockgrove.runs_recalling(text,text,text[]) FROM PUBLIC;

-- Ends the open turns of marked runs, whose context can't be read again, and erases what the runs
-- stored. A turn already committing a world command ends by itself, unless this is the late sweep.
CREATE FUNCTION clockgrove.end_forgotten_runs(t text, runs text[], late boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  turn record;
  run text;
BEGIN
  FOR turn IN
    SELECT f.session_id, f.message_id, f.run_id FROM clockgrove.conversation_turn_fibers AS f
     WHERE f.tenant_id = t AND f.run_id = ANY (runs)
       AND f.phase NOT IN ('finalizing', 'completed', 'rejected', 'cancelled', 'failed', 'abandoned')
       AND (late OR f.phase <> 'committing' OR f.proposal_artifact_id IS NULL
         OR NOT starts_with(f.proposal_artifact_id, f.session_id || ':command:'))
     ORDER BY f.session_id, f.message_id FOR UPDATE
  LOOP
    UPDATE clockgrove.run_steps AS step SET status = 'failed', outcome_code = 'interrupted',
           summary = 'Policy shadow interrupted; provider call not repeated'
     WHERE step.tenant_id = t AND step.run_id = turn.run_id AND step.kind = 'policy_shadow' AND step.status = 'running';
    UPDATE clockgrove.agent_runs AS r SET status = 'cancelled', outcome_code = 'media_forgotten'
     WHERE r.tenant_id = t AND r.run_id = turn.run_id AND r.status = 'running';
    UPDATE clockgrove.conversation_turn_fibers AS f
       SET phase = 'cancelled', outcome_code = 'media_forgotten', lease_holder = NULL
     WHERE f.tenant_id = t AND f.session_id = turn.session_id AND f.message_id = turn.message_id;
  END LOOP;
  FOREACH run IN ARRAY runs LOOP
    PERFORM clockgrove.scrub_run_media(t, run);
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION clockgrove.end_forgotten_runs(text,text[],boolean) FROM PUBLIC;

-- Erases prompts stored for a turn whose claim never came, which no run names.
CREATE FUNCTION clockgrove.erase_unclaimed_prompts(t text, w text, until timestamptz) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  UPDATE clockgrove.artifact_references AS kept SET inline_content = NULL, erased_at = statement_timestamp()
   WHERE kept.tenant_id = t AND kept.world_id = w AND kept.erased_at IS NULL AND kept.created_at <= until
     AND kept.artifact_id ~ ':prompt:run-[0-9a-f-]{36}$'
     AND NOT EXISTS (SELECT 1 FROM clockgrove.agent_runs AS r
       WHERE r.tenant_id = t AND r.run_id = right(kept.artifact_id, 40))
$$;
REVOKE ALL ON FUNCTION clockgrove.erase_unclaimed_prompts(text,text,timestamptz) FROM PUBLIC;

-- Forgets a brought item: its words, characters' memories of it, and the prompts and documents that
-- quoted them, in one transaction, whatever turn is running. It writes the same every time, and
-- answers with the storage keys of the world's erased artifacts still in the bucket.
CREATE FUNCTION clockgrove.forget_media_thing(t text, w text, item text, gone text)
RETURNS TABLE(storage_key text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  about text[];
  recalled text[];
  runs text[];
  said text;
  fresh boolean;
BEGIN
  -- The retrieval cache's lock comes first, as in every write of a character's memory, then the one
  -- a turn's claim shares: its run is either recorded already, or sees the new epoch.
  PERFORM pg_advisory_xact_lock(hashtextextended(t || ':' || w, 740)),
          pg_advisory_xact_lock(hashtextextended('brought-media/' || t || '/' || w, 1930));
  SELECT kept.words INTO said FROM clockgrove.media_desk_items AS kept
   WHERE (kept.tenant_id, kept.world_id, kept.item_id) = (t, w, item);
  UPDATE clockgrove.media_desk_items AS kept SET state = 'erased', words = NULL, recorded_at = statement_timestamp()
   WHERE (kept.tenant_id, kept.world_id, kept.item_id) = (t, w, item) AND kept.state <> 'erased';
  INSERT INTO clockgrove.media_forgettings (tenant_id, world_id, object_id) VALUES (t, w, gone) ON CONFLICT DO NOTHING;
  fresh := FOUND;
  -- Its events, then what cites them, however far: a perception, its episode, a belief drawn from it.
  WITH RECURSIVE cited(event_id) AS (
    SELECT e.event_id FROM clockgrove.events AS e
     WHERE e.tenant_id = t AND e.world_id = w AND e.event_type LIKE 'visitor.%'
       AND clockgrove.event_names_thing(e.payload, gone)
    UNION SELECT own.event_id FROM clockgrove.cognitive_events AS own
     WHERE own.tenant_id = t AND own.world_id = w
       AND (own.payload -> 'participants' ? gone OR own.payload #>> '{perceived,targetId}' = gone)
    UNION SELECT own.event_id FROM cited JOIN clockgrove.cognitive_events AS own
      ON own.tenant_id = t AND own.world_id = w
     AND (own.payload ->> 'sourceEventId' = cited.event_id
       OR own.payload #> '{provenance,sources}' @> jsonb_build_array(jsonb_build_object('id', cited.event_id)))
  ) SELECT coalesce(array_agg(cited.event_id), '{}') INTO about FROM cited;
  SELECT coalesce(array_agg(coalesce(own.payload ->> 'beliefId', own.payload ->> 'episodeId')), '{}') INTO recalled
    FROM clockgrove.cognitive_events AS own
   WHERE own.tenant_id = t AND own.world_id = w AND own.event_type IN ('EpisodeRecorded', 'BeliefRevised')
     AND own.event_id = ANY (about);
  -- Search rows are a projection of the journal: without these it is what a rebuild now writes, and
  -- their embeddings go with them.
  DELETE FROM clockgrove.cognitive_search AS known
   WHERE known.tenant_id = t AND known.world_id = w AND known.event_id = ANY (about);
  runs := clockgrove.runs_recalling(t, w, recalled);
  -- A turn committing now finishes first, or finds itself ended.
  PERFORM 1 FROM clockgrove.conversation_sessions AS open WHERE open.tenant_id = t AND open.session_id IN (
      SELECT r.session_id FROM clockgrove.agent_runs AS r WHERE r.tenant_id = t AND r.run_id = ANY (runs))
    ORDER BY open.session_id FOR UPDATE;
  WITH marked AS (
    INSERT INTO clockgrove.media_forgotten_runs AS f (tenant_id, world_id, run_id, object_id, marked_at)
      SELECT t, w, run, gone, clock_timestamp() FROM unnest(runs) AS run
      ON CONFLICT DO NOTHING RETURNING f.run_id
  ) SELECT coalesce(array_agg(marked.run_id), '{}') INTO recalled FROM marked;
  PERFORM clockgrove.end_forgotten_runs(t, runs, false);
  -- Only the first time: by then the words say which of a run's lines tell them.
  PERFORM clockgrove.scrub_run_documents(t, recalled, said, '-infinity');
  IF fresh THEN PERFORM clockgrove.erase_unclaimed_prompts(t, w, 'infinity'); END IF;
  RETURN QUERY SELECT kept.storage_key FROM clockgrove.artifact_references AS kept
    WHERE kept.tenant_id = t AND kept.world_id = w AND kept.erased_at IS NOT NULL AND kept.storage_key IS NOT NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.forget_media_thing(text,text,text,text) FROM PUBLIC;

-- The same, for the two who may delete it; for anyone else it does nothing.
CREATE FUNCTION clockgrove.forget_brought_media(t text, w text, tl text, s text, item text, claimed boolean)
RETURNS TABLE(storage_key text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT erased.storage_key FROM clockgrove.deletable_brought_media(t, w, tl, s, item, claimed) AS b
   CROSS JOIN LATERAL clockgrove.forget_media_thing(t, w, b.item, b.thing) AS erased
$$;
REVOKE ALL ON FUNCTION clockgrove.forget_brought_media(text,text,text,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.forget_brought_media(text,text,text,text,text,boolean) TO clockgrove_runtime;

-- What a marked run writes after it was marked is erased as it ends or records a decision.
CREATE FUNCTION clockgrove.scrub_forgotten_run() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  marked timestamptz;
BEGIN
  SELECT max(f.marked_at) INTO marked FROM clockgrove.media_forgotten_runs AS f
   WHERE f.tenant_id = NEW.tenant_id AND f.run_id = NEW.run_id;
  IF marked IS NOT NULL THEN
    PERFORM clockgrove.scrub_run_media(NEW.tenant_id, NEW.run_id),
            clockgrove.scrub_run_documents(NEW.tenant_id, ARRAY[NEW.run_id], NULL, marked);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.scrub_forgotten_run() FROM PUBLIC;
CREATE TRIGGER agent_runs_scrub_media AFTER UPDATE OF status ON clockgrove.agent_runs
  FOR EACH ROW WHEN (NEW.status <> 'running') EXECUTE FUNCTION clockgrove.scrub_forgotten_run();
CREATE TRIGGER decision_calls_scrub_media AFTER INSERT ON clockgrove.decision_calls
  FOR EACH ROW WHEN (NEW.run_id IS NOT NULL) EXECUTE FUNCTION clockgrove.scrub_forgotten_run();
CREATE TRIGGER decision_call_recoveries_scrub_media AFTER INSERT ON clockgrove.decision_call_recoveries
  FOR EACH ROW WHEN (NEW.run_id IS NOT NULL) EXECUTE FUNCTION clockgrove.scrub_forgotten_run();

-- The scheduled sweep, which needs nobody to come back. An hour after a forgetting, when no call that
-- was under way then can still be, it erases what was stored late and ends turns whose owner was
-- lost. It answers with up to 100 storage keys of erased artifacts, from any world, still in the bucket.
CREATE FUNCTION clockgrove.sweep_forgotten_media() RETURNS TABLE(storage_key text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  due record;
  marked record;
  runs text[];
BEGIN
  FOR due IN SELECT f.tenant_id AS t, f.world_id AS w, f.object_id AS thing FROM clockgrove.media_forgettings AS f
    WHERE f.swept_at IS NULL AND f.forgotten_at <= statement_timestamp() - interval '1 hour'
    ORDER BY f.forgotten_at LIMIT 20
  LOOP
    CONTINUE WHEN NOT pg_try_advisory_xact_lock(hashtextextended('brought-media/' || due.t || '/' || due.w, 1930));
    SELECT coalesce(array_agg(f.run_id), '{}') INTO runs FROM clockgrove.media_forgotten_runs AS f
     WHERE (f.tenant_id, f.world_id, f.object_id) = (due.t, due.w, due.thing);
    PERFORM 1 FROM clockgrove.conversation_sessions AS open WHERE open.tenant_id = due.t AND open.session_id IN (
        SELECT r.session_id FROM clockgrove.agent_runs AS r WHERE r.tenant_id = due.t AND r.run_id = ANY (runs))
      ORDER BY open.session_id FOR UPDATE;
    PERFORM clockgrove.end_forgotten_runs(due.t, runs, true);
    FOR marked IN SELECT f.run_id, max(f.marked_at) AS at FROM clockgrove.media_forgotten_runs AS f
      WHERE f.tenant_id = due.t AND f.run_id = ANY (runs) GROUP BY f.run_id
    LOOP
      PERFORM clockgrove.scrub_run_documents(due.t, ARRAY[marked.run_id], NULL, marked.at);
    END LOOP;
    PERFORM clockgrove.erase_unclaimed_prompts(due.t, due.w, statement_timestamp() - interval '15 minutes');
    UPDATE clockgrove.media_forgettings AS f SET swept_at = statement_timestamp()
     WHERE (f.tenant_id, f.world_id, f.object_id) = (due.t, due.w, due.thing);
  END LOOP;
  RETURN QUERY SELECT kept.storage_key FROM clockgrove.artifact_references AS kept
    WHERE kept.erased_at IS NOT NULL AND kept.storage_key IS NOT NULL LIMIT 100;
END $$;
REVOKE ALL ON FUNCTION clockgrove.sweep_forgotten_media() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.sweep_forgotten_media() TO clockgrove_runtime;

-- Records that erased artifacts' objects are gone from the bucket.
CREATE FUNCTION clockgrove.erased_objects_deleted(keys text[]) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  UPDATE clockgrove.artifact_references AS kept SET storage_key = NULL
   WHERE kept.erased_at IS NOT NULL AND kept.storage_key = ANY (keys)
$$;
REVOKE ALL ON FUNCTION clockgrove.erased_objects_deleted(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.erased_objects_deleted(text[]) TO clockgrove_runtime;
