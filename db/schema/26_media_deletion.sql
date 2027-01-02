-- Really deleting a brought photo or recording (issue 1930): who may, what of it is forgotten, and
-- the prompts that quoted its words.
CREATE INDEX events_withdrawn_idx ON clockgrove.journal_events (tenant_id, world_id, (payload ->> 'objectId'))
  WHERE event_type = 'visitor.withdrawn';

-- Whether a brought thing's media item is still kept: until it is erased the thing stays.
CREATE FUNCTION clockgrove.brought_media_held(t text, w text, thing text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT NOT clockgrove.has_runtime_context(t)
    OR NOT EXISTS (SELECT 1 FROM clockgrove.erased_brought_things(t, w) AS gone WHERE gone.object_id = thing)
$$;
REVOKE ALL ON FUNCTION clockgrove.brought_media_held(text,text,text) FROM PUBLIC;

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

-- A deletion its caller was allowed, recorded before file erasure. Once the file is gone,
-- its caller completes it, whatever they have since become. One row per item and caller.
CREATE TABLE clockgrove.media_deletions (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  item_id text NOT NULL,
  principal_id text NOT NULL,
  deletes_as text NOT NULL CHECK (deletes_as IN ('bringer', 'owner')),
  begun_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (tenant_id, world_id, item_id, principal_id),
  FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove.worlds(tenant_id, world_id) ON DELETE CASCADE
);
ALTER TABLE clockgrove.media_deletions ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.media_deletions FORCE ROW LEVEL SECURITY;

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
ALTER TABLE clockgrove.artifact_references ADD COLUMN removal_attempted_at timestamptz;
CREATE INDEX artifact_removal_order_idx ON clockgrove.artifact_references
  (coalesce(removal_attempted_at, erased_at)) WHERE erased_at IS NOT NULL AND storage_key IS NOT NULL;
CREATE INDEX artifact_references_erased_idx ON clockgrove.artifact_references (tenant_id, storage_key)
  WHERE erased_at IS NOT NULL AND storage_key IS NOT NULL;

CREATE FUNCTION clockgrove.media_epoch(t text, w text) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT count(*) FROM clockgrove.media_forgettings AS f
   WHERE clockgrove.has_runtime_context(t) AND f.tenant_id = t AND f.world_id = w
$$;
REVOKE ALL ON FUNCTION clockgrove.media_epoch(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.media_epoch(text,text) TO clockgrove_runtime;

-- Whether an artifact is a prompt prepared for a turn, `<session>:prompt:<run>`, whose run never
-- began. The session is matched whole: a message's artifact ends in an id its sender chose, which may
-- look like a prompt's.
CREATE FUNCTION clockgrove.unclaimed_prompt(t text, artifact text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT artifact ~ ':prompt:run-[0-9a-f-]{36}$'
    AND EXISTS (SELECT 1 FROM clockgrove.conversation_sessions AS s
      WHERE s.tenant_id = t AND s.session_id = left(artifact, -48))
    AND NOT EXISTS (SELECT 1 FROM clockgrove.agent_runs AS r
      WHERE r.tenant_id = t AND r.run_id = right(artifact, 40))
$$;
REVOKE ALL ON FUNCTION clockgrove.unclaimed_prompt(text,text) FROM PUBLIC;

-- Whether a prompt prepared under the epoch `seen` (30_undo.sql, `prompt_epoch`) may hold something forgotten or
-- taken back since; it is erased if so. The locks hold off a forgetting and an undo until the claim that asks has
-- recorded the prompt's run.
CREATE FUNCTION clockgrove.prompt_outdated(t text, w text, seen bigint, prompt text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF NOT clockgrove.runtime_can_access(t, 'conversation') THEN
    RAISE EXCEPTION 'prompt check refused' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('brought-media/' || t || '/' || w, 1930));
  PERFORM clockgrove.hold_line(t, l.timeline_id) FROM clockgrove.undo_lines AS l WHERE l.tenant_id = t AND l.world_id = w;
  IF clockgrove.prompt_epoch(t, w) = seen THEN RETURN false; END IF;
  UPDATE clockgrove.artifact_references AS kept SET inline_content = NULL, erased_at = statement_timestamp()
   WHERE kept.tenant_id = t AND kept.world_id = w AND kept.artifact_id = prompt AND kept.erased_at IS NULL
     AND clockgrove.unclaimed_prompt(t, kept.artifact_id);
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

-- The one rule of who deletes a brought thing, and as whom: its `bringer`, or the world's `owner`, by
-- the stored membership or the caller's verified token (`claimed`); else NULL. The withdrawal's own
-- check admits them first, so a character, a system identity or a member who may not observe the
-- place never erases what they couldn't then take out.
CREATE FUNCTION clockgrove.deletes_brought_as(t text, w text, tl text, s text, bringer text, claimed boolean)
RETURNS text LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH asked AS MATERIALIZED (
    SELECT coalesce(clockgrove.home_of_space(t, w, s), s) AS home
  ), caller AS MATERIALIZED (
    SELECT place.partition_id, asked.home, m.membership_id, m.persona_id, m.roles
      FROM asked CROSS JOIN clockgrove.timelines AS line
      JOIN clockgrove.timeline_partitions AS place ON place.tenant_id = t AND place.world_id = w
       AND place.timeline_id = tl AND place.space_id = asked.home
      -- By their membership of the very room they ask from: one of another room lends no role here.
      JOIN clockgrove.world_memberships AS m ON m.tenant_id = t AND m.world_id = w AND m.space_id = s
       AND m.timeline_id = coalesce(line.parent_timeline_id, tl)
       AND m.principal_id = clockgrove.runtime_principal_id() AND clockgrove.membership_in_force(m)
     WHERE (line.tenant_id, line.world_id, line.timeline_id) = (t, w, tl)
  )
  SELECT CASE WHEN bringer = clockgrove.runtime_principal_id() THEN 'bringer'
              WHEN claimed OR 'owner' = ANY (caller.roles) THEN 'owner' END
    FROM caller
   WHERE clockgrove.visitor_authorized(t, w, tl, caller.partition_id, caller.home, caller.membership_id,
     caller.persona_id, NULL, NULL, 'runtime:world-observe')
   ORDER BY 1 LIMIT 1
$$;
REVOKE ALL ON FUNCTION clockgrove.deletes_brought_as(text,text,text,text,text,boolean) FROM PUBLIC;

-- As whom the caller was allowed the deletion of an item they have begun; NULL if none. One begun before
-- the item was brought counts only for whoever then brought it.
CREATE FUNCTION clockgrove.begun_deletion_as(t text, w text, item text, bringer text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT d.deletes_as FROM clockgrove.media_deletions AS d
   WHERE clockgrove.has_runtime_context(t) AND (d.tenant_id, d.world_id, d.item_id) = (t, w, item)
     AND d.principal_id = clockgrove.runtime_principal_id()
     AND (d.deletes_as = 'owner' OR d.principal_id = bringer)
$$;
REVOKE ALL ON FUNCTION clockgrove.begun_deletion_as(text,text,text,text) FROM PUBLIC;

-- The brought thing `key` names, by its own id or its media item's, for whoever may delete it, with
-- whether they do as its bringer or as the owner. NULL there: they brought it, and may no longer
-- delete it, so nothing of it is erased. `here`: it stands in this place, not withdrawn;
-- `elsewhere`: it still stands where it was brought, in another place or timeline. Nobody else learns
-- that it exists.
CREATE FUNCTION clockgrove.deletable_brought_media(t text, w text, tl text, s text, key text, claimed boolean)
RETURNS TABLE(item text, thing text, sender text, kind text, held boolean, here boolean, elsewhere boolean, deletes_as text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH line AS (
    SELECT l.timeline_id, l.parent_timeline_id, coalesce(clockgrove.home_of_space(t, w, s), s) AS home
      FROM clockgrove.timelines AS l
     WHERE (l.tenant_id, l.world_id, l.timeline_id) = (t, w, tl)
  ), brought AS (
    SELECT e.*, ARRAY(SELECT gone.timeline_id FROM clockgrove.journal_events AS gone
        WHERE gone.tenant_id = t AND gone.world_id = w AND gone.event_type = 'visitor.withdrawn'
          AND gone.payload ->> 'objectId' = e.payload ->> 'objectId') AS withdrawn
      FROM clockgrove.journal_events AS e
     WHERE e.tenant_id = t AND e.world_id = w AND e.event_type = 'visitor.brought'
       AND key IN (e.payload ->> 'objectId', e.payload ->> 'mediaId')
  )
  SELECT b.payload ->> 'mediaId', b.payload ->> 'objectId', b.principal_id, b.payload ->> 'mediaKind',
         clockgrove.brought_media_held(t, w, b.payload ->> 'objectId'),
         b.space_id = line.home AND NOT ARRAY[line.timeline_id, line.parent_timeline_id] && b.withdrawn
           -- A branch holds what its parent held when it was forked.
           AND (b.timeline_id = tl OR b.timeline_id = line.parent_timeline_id AND EXISTS (
             SELECT 1 FROM clockgrove.public_graph_fork_cut(t, w, tl) AS cut
              WHERE cut.partition_id = b.partition_id AND b.partition_sequence <= cut.head_sequence)),
         bool_or((b.space_id, b.timeline_id) <> (line.home, tl) AND NOT b.timeline_id = ANY (b.withdrawn)) OVER (),
         may.deletes_as
    FROM brought AS b CROSS JOIN line
   -- Once its words are erased, whoever began the deletion may still take the thing out.
   CROSS JOIN LATERAL (SELECT coalesce(clockgrove.deletes_brought_as(t, w, tl, s, b.principal_id, claimed),
     CASE WHEN NOT clockgrove.brought_media_held(t, w, b.payload ->> 'objectId')
       THEN clockgrove.begun_deletion_as(t, w, b.payload ->> 'mediaId', b.principal_id) END) AS deletes_as) AS may
   WHERE clockgrove.has_runtime_context(t) AND (may.deletes_as IS NOT NULL OR b.principal_id = clockgrove.runtime_principal_id())
   ORDER BY 6 DESC, 7 DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION clockgrove.deletable_brought_media(text,text,text,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.deletable_brought_media(text,text,text,text,text,boolean) TO clockgrove_runtime;

-- Begins the deletion of an item, before file erasure: true when the caller may delete the thing it
-- became, by the one rule, or it became none yet. Records older than an item's erased marker go.
CREATE FUNCTION clockgrove.begin_media_deletion(t text, w text, tl text, s text, item text, claimed boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  bringer text;
  allowed text := 'bringer';
BEGIN
  IF NOT clockgrove.has_runtime_context(t) THEN RETURN false; END IF;
  SELECT e.principal_id INTO bringer FROM clockgrove.journal_events AS e
   WHERE e.tenant_id = t AND e.world_id = w AND e.event_type = 'visitor.brought' AND e.payload ->> 'mediaId' = item LIMIT 1;
  IF bringer IS NOT NULL THEN
    SELECT b.deletes_as INTO allowed FROM clockgrove.deletable_brought_media(t, w, tl, s, item, claimed) AS b;
    IF allowed IS NULL THEN RETURN false; END IF;
  END IF;
  DELETE FROM clockgrove.media_deletions AS d
   WHERE d.tenant_id = t AND d.world_id = w AND d.begun_at < statement_timestamp() - interval '8 days';
  INSERT INTO clockgrove.media_deletions (tenant_id, world_id, item_id, principal_id, deletes_as)
    VALUES (t, w, item, clockgrove.runtime_principal_id(), allowed)
    ON CONFLICT (tenant_id, world_id, item_id, principal_id)
    DO UPDATE SET deletes_as = EXCLUDED.deletes_as, begun_at = EXCLUDED.begun_at;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION clockgrove.begin_media_deletion(text,text,text,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.begin_media_deletion(text,text,text,text,text,boolean) TO clockgrove_runtime;

-- Erases what a run stored of the words it recalled: its prompts, model calls, decision evidence,
-- tool checkpoints and proposals, and an answer never sent. What was said stays: a line a character
-- said can't be taken back. A turn still committing keeps its answer and its command until it is done,
-- whichever of its attempts stored them: a later attempt commits what an earlier one left.
CREATE FUNCTION clockgrove.scrub_run_media(t text, run text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH own AS (
    SELECT r.session_id, r.prompt_artifact_id, r.started_at FROM clockgrove.agent_runs AS r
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
    -- What a turn stored, whether or not a step or its fiber ever named it, names its run. One without
    -- a run in its name was stored from this run on, before the session's next.
    UNION SELECT kept.artifact_id FROM own JOIN clockgrove.artifact_references AS kept
        ON kept.tenant_id = t AND starts_with(kept.artifact_id, own.session_id || ':')
     CROSS JOIN LATERAL (SELECT substr(kept.artifact_id, length(own.session_id) + 2) AS name) AS rest
      WHERE rest.name ~ '^(proposal|command|research|research-prompt|reply|verdicts):'
        AND CASE WHEN rest.name ~ '^[a-z-]+:run-[0-9a-f-]{36}:' THEN starts_with(regexp_replace(rest.name, '^[a-z-]+:', ''), run || ':')
          ELSE kept.created_at >= own.started_at AND NOT EXISTS (SELECT 1 FROM clockgrove.agent_runs AS later
            WHERE later.tenant_id = t AND later.session_id = own.session_id
              AND later.started_at > own.started_at AND later.started_at <= kept.created_at) END
  ), needed(artifact_id) AS (
    SELECT message.content_artifact_id FROM own JOIN clockgrove.conversation_messages AS message
        ON message.tenant_id = t AND message.session_id = own.session_id
    UNION SELECT unnest(ARRAY[fiber.input_artifact_id, fiber.inbound_artifact_id] || CASE
        WHEN fiber.phase = 'committing' THEN ARRAY[fiber.reply_artifact_id, fiber.proposal_artifact_id] END)
      FROM own JOIN clockgrove.conversation_turn_fibers AS fiber
        ON fiber.tenant_id = t AND fiber.session_id = own.session_id
  )
  UPDATE clockgrove.artifact_references AS erased SET inline_content = NULL, erased_at = statement_timestamp()
   WHERE erased.tenant_id = t AND erased.erased_at IS NULL
     AND erased.artifact_id IN (SELECT stored.artifact_id FROM stored)
     AND NOT EXISTS (SELECT 1 FROM needed WHERE needed.artifact_id = erased.artifact_id)
$$;
REVOKE ALL ON FUNCTION clockgrove.scrub_run_media(text,text) FROM PUBLIC;

-- Where each line of a version came from in the one before: the place it was carried on from, or NULL
-- where it was written anew. The longest run of lines both hold in the same order is carried on, then
-- what was moved. Where the same line stood twice and the edit doesn't say which one is left, it is one
-- that isn't `told`. Versions too different to compare that way (250,000 pairs) count as moved.
CREATE FUNCTION clockgrove.carried_lines(before text[], told boolean[], here text[]) RETURNS integer[]
LANGUAGE plpgsql IMMUTABLE SET search_path TO pg_catalog AS $$
DECLARE
  origin integer[] := array_fill(NULL::integer, ARRAY[cardinality(here)]);
  shared integer := least(cardinality(before), cardinality(here));
  head integer := 0;
  tail integer := 0;
  high integer;
  wide integer;
  best integer[];
  cell integer;
  i integer;
  j integer;
BEGIN
  WHILE head < shared AND before[head + 1] = here[head + 1] AND NOT told[head + 1] LOOP
    head := head + 1;
    origin[head] := head;
  END LOOP;
  WHILE head + tail < shared AND before[cardinality(before) - tail] = here[cardinality(here) - tail]
    AND NOT told[cardinality(before) - tail] LOOP
    origin[cardinality(here) - tail] := cardinality(before) - tail;
    tail := tail + 1;
  END LOOP;
  high := cardinality(before) - head - tail;
  wide := cardinality(here) - head - tail;
  IF high > 0 AND wide > 0 AND high * wide <= 250000 THEN
    -- best[i * (wide + 1) + j + 1]: the most that the lines after the i-th and the j-th have in common.
    best := array_fill(0, ARRAY[(high + 1) * (wide + 1)]);
    FOR up IN 1..high LOOP
      i := high - up;
      FOR back IN 1..wide LOOP
        j := wide - back;
        cell := i * (wide + 1) + j + 1;
        best[cell] := greatest(best[cell + 1], best[cell + wide + 1],
          CASE WHEN before[head + i + 1] = here[head + j + 1]
            THEN best[cell + wide + 2] + CASE WHEN told[head + i + 1] THEN 9999 ELSE 10000 END END);
      END LOOP;
    END LOOP;
    i := 0;
    j := 0;
    WHILE i < high AND j < wide LOOP
      cell := i * (wide + 1) + j + 1;
      IF before[head + i + 1] = here[head + j + 1]
        AND best[cell] = best[cell + wide + 2] + (CASE WHEN told[head + i + 1] THEN 9999 ELSE 10000 END) THEN
        origin[head + j + 1] := head + i + 1;
        i := i + 1;
        j := j + 1;
      ELSIF best[cell] = best[cell + wide + 1] THEN
        i := i + 1;
      ELSE
        j := j + 1;
      END IF;
    END LOOP;
  END IF;
  RETURN ARRAY(
    WITH anew AS (
      SELECT h.place, h.line, row_number() OVER (PARTITION BY h.line ORDER BY h.place) AS nth
        FROM unnest(here) WITH ORDINALITY AS h(line, place) WHERE origin[h.place] IS NULL
    ), gone AS (
      SELECT b.place, b.line, row_number() OVER (PARTITION BY b.line ORDER BY told[b.place], b.place) AS nth
        FROM unnest(before) WITH ORDINALITY AS b(line, place)
       WHERE NOT EXISTS (SELECT 1 FROM unnest(origin) AS o(place) WHERE o.place = b.place)
    )
    SELECT coalesce(o.place, gone.place::integer) FROM unnest(origin) WITH ORDINALITY AS o(place, at)
      LEFT JOIN anew ON anew.place = o.at
      LEFT JOIN gone ON (gone.line, gone.nth) = (anew.line, anew.nth)
     ORDER BY o.at);
END $$;
REVOKE ALL ON FUNCTION clockgrove.carried_lines(text[],boolean[],text[]) FROM PUBLIC;

-- Where the lines of every document these runs wrote came from, version by version: `told` are the
-- places of the lines one of them added, there or in an earlier version that every version since has
-- carried on. What the line says never counts. `added`: this version is such a run's own and adds
-- some. A line that was taken out and later written anew is its new writer's. Versions an undo took back
-- (30_undo.sql) are among them, each followed on its own `stretch` from `made_at` `until` it went. `here`: the
-- version is of that very stretch, and not only one that a version of it followed.
CREATE FUNCTION clockgrove.document_lines_of(t text, runs text[])
RETURNS TABLE(document text, stretch bigint, edition integer, lines text[], told integer[], added boolean, made_at timestamptz, until timestamptz, here boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  written record;
  before text[];
  marked boolean[];
  said text[];
  places integer[];
  origin integer[];
BEGIN
  FOR written IN
    SELECT v.document, v.stretch, v.version, v.content, coalesce(v.run_id = ANY (runs), false) AS own,
           v.made_at, v.until, v.own AS of_it
      FROM clockgrove.document_stretches(t, ARRAY(SELECT DISTINCT theirs.document_id FROM clockgrove.document_record AS theirs
        WHERE theirs.tenant_id = t AND theirs.run_id = ANY (runs))) AS v
     ORDER BY v.document, v.stretch, v.version
  LOOP
    IF (document, stretch) IS DISTINCT FROM (written.document, written.stretch) THEN
      before := '{}';
      marked := '{}';
    END IF;
    document := written.document;
    stretch := written.stretch;
    edition := written.version;
    lines := string_to_array(written.content, E'\n');
    SELECT coalesce(array_agg(btrim(l.line, E' \t\r') ORDER BY l.place), '{}'), coalesce(array_agg(l.place::integer ORDER BY l.place), '{}')
      INTO said, places FROM unnest(lines) WITH ORDINALITY AS l(line, place) WHERE btrim(l.line, E' \t\r') <> '';
    IF written.own OR true = ANY (marked) THEN
      origin := clockgrove.carried_lines(before, marked, said);
      SELECT coalesce(array_agg(coalesce(marked[o.place], written.own) ORDER BY o.at), '{}'),
             coalesce(bool_or(o.place IS NULL), false) AND written.own
        INTO marked, added FROM unnest(origin) WITH ORDINALITY AS o(place, at);
    ELSE
      marked := array_fill(false, ARRAY[cardinality(said)]);
      added := false;
    END IF;
    told := ARRAY(SELECT places[m.at] FROM unnest(marked) WITH ORDINALITY AS m(is_told, at) WHERE m.is_told ORDER BY m.at);
    before := said;
    RETURN QUERY SELECT document, stretch, edition, lines, told, added, written.made_at, written.until, written.of_it;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION clockgrove.document_lines_of(text,text[]) FROM PUBLIC;

-- Takes every line these runs added out of characters' documents, whatever it says, and the same line
-- wherever a later version carries it, whoever wrote that; every other line stays. What such a line
-- replaced comes back where it stands, as much as the 8,192 bytes of a version hold: the version it
-- was replaced in still has the rest. A version left with nothing is archived. The versions an undo set aside
-- are cleaned alike, each on its own stretch: every other line and version there stays too.
CREATE FUNCTION clockgrove.scrub_run_documents(t text, runs text[]) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  written record;
  document text;
  stretch bigint;
  before text[];
  kept text[];
  replaced text[];
  back text[];
  line text;
  room integer;
  cleaned text;
BEGIN
  PERFORM 1 FROM clockgrove.actor_documents AS d WHERE d.tenant_id = t AND d.document_id IN (
      SELECT v.document_id FROM clockgrove.document_change_sets AS made
        JOIN clockgrove.actor_document_versions AS v USING (tenant_id, change_set_id)
       WHERE made.tenant_id = t AND made.run_id = ANY (runs))
    ORDER BY d.document_id FOR UPDATE;
  FOR written IN SELECT * FROM clockgrove.document_lines_of(t, runs) LOOP
    IF (document, stretch) IS DISTINCT FROM (written.document, written.stretch) THEN
      before := '{}';
      replaced := '{}';
    END IF;
    document := written.document;
    stretch := written.stretch;
    IF written.told = '{}' THEN
      before := written.lines;
      replaced := '{}';
      CONTINUE;
    END IF;
    SELECT coalesce(array_agg(l.line ORDER BY l.place), '{}') INTO kept
      FROM unnest(written.lines) WITH ORDINALITY AS l(line, place) WHERE NOT l.place = ANY (written.told);
    -- A later version that only carries the lines carries on what they replaced; its own edits stand.
    SELECT coalesce(array_agg(gone.line ORDER BY gone.place), '{}') INTO replaced FROM (
      SELECT l.line, l.place, btrim(l.line, E' \t\r') AS said,
             row_number() OVER (PARTITION BY btrim(l.line, E' \t\r') ORDER BY l.place) AS nth
        FROM unnest(CASE WHEN written.added THEN before ELSE replaced END) WITH ORDINALITY AS l(line, place)
    ) AS gone
     WHERE gone.said <> '' AND gone.nth > (SELECT count(*) FROM unnest(kept) AS k(line) WHERE btrim(k.line, E' \t\r') = gone.said);
    room := 8193 - (SELECT coalesce(sum(octet_length(k.line) + 1), 0) FROM unnest(kept) AS k(line));
    back := '{}';
    FOREACH line IN ARRAY replaced LOOP
      IF octet_length(line) < room THEN
        back := array_append(back, line);
        room := room - octet_length(line) - 1;
      END IF;
    END LOOP;
    SELECT coalesce(string_agg(all_of.line, E'\n' ORDER BY all_of.place, all_of.within), '') INTO cleaned FROM (
      SELECT l.line, l.place, 0::bigint AS within FROM unnest(written.lines) WITH ORDINALITY AS l(line, place)
       WHERE NOT l.place = ANY (written.told)
      UNION ALL SELECT b.line, written.told[1], b.within FROM unnest(back) WITH ORDINALITY AS b(line, within)
    ) AS all_of;
    IF btrim(cleaned, E' \t\r\n') = '' THEN cleaned := ''; END IF;
    before := kept || replaced;
    -- One this stretch only follows is cleaned on its own.
    CONTINUE WHEN NOT written.here;
    IF written.until <> 'infinity' THEN
      UPDATE clockgrove.taken_back_rows AS aside
         SET held = aside.held || jsonb_build_object('content', cleaned, 'byte_length', octet_length(cleaned),
             'source_hash', encode(sha256(convert_to(cleaned, 'UTF8')), 'hex'),
             'state', CASE WHEN cleaned = '' THEN 'archived' ELSE aside.held ->> 'state' END)
       WHERE aside.tenant_id = t AND aside.store = 'actor_document_versions' AND aside.line = stretch
         AND aside.held ->> 'document_id' = document AND (aside.held ->> 'version')::integer = written.edition;
      CONTINUE;
    END IF;
    UPDATE clockgrove.actor_document_versions AS v
       SET content = cleaned, byte_length = octet_length(cleaned),
           source_hash = encode(sha256(convert_to(cleaned, 'UTF8')), 'hex'),
           state = CASE WHEN cleaned = '' THEN 'archived' ELSE v.state END
     WHERE v.tenant_id = t AND v.document_id = document AND v.version = written.edition;
    IF cleaned = '' THEN
      UPDATE clockgrove.actor_documents AS d SET state = 'archived'
       WHERE d.tenant_id = t AND d.document_id = document AND d.current_version = written.edition;
    END IF;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION clockgrove.scrub_run_documents(text,text[]) FROM PUBLIC;

-- The runs whose context held a forgotten episode or belief, the other attempts of their turns, and
-- those that read what such a run left behind: a document line it added, in whichever version carries
-- it on, or its reply in the chat, from its context or as what the actor last said (issue 1987). An undo gives
-- a version's number to another, so a run read the one that was in play while its context was made.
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
    WITH carried AS (
      SELECT l.document, l.edition::text AS version, l.made_at, l.until FROM clockgrove.document_lines_of(t, touched) AS l
       WHERE l.here AND l.told <> '{}'
    ), said AS (
      SELECT DISTINCT r.session_id, r.input_message_id || ':reply' AS message_id FROM clockgrove.agent_runs AS r
       WHERE r.tenant_id = t AND r.run_id = ANY (touched)
    ), read AS (
      SELECT m.run_id, m.session_id, entry ->> 'source' AS source, entry ->> 'sourceId' AS source_id,
             entry ->> 'version' AS version, m.created_at, coalesce(r.started_at, m.created_at) AS began
        FROM clockgrove.context_manifests AS m CROSS JOIN LATERAL jsonb_array_elements(m.entries) AS entry
        LEFT JOIN clockgrove.agent_runs AS r USING (tenant_id, run_id)
       WHERE m.tenant_id = t AND m.world_id = w AND NOT m.run_id = ANY (touched)
         AND entry ->> 'decision' = 'included' AND entry ->> 'source' IN ('document', 'message')
    )
    SELECT array_agg(DISTINCT found.run_id) INTO more FROM (
      SELECT read.run_id FROM read JOIN carried ON read.source = 'document'
         AND (read.source_id, read.version) = (carried.document, carried.version)
         AND read.created_at >= carried.made_at AND read.began < carried.until
      UNION ALL SELECT read.run_id FROM read JOIN said ON read.source = 'message'
         AND (read.session_id, read.source_id) = (said.session_id, said.message_id)
      UNION ALL SELECT r.run_id FROM said JOIN clockgrove.conversation_turn_fibers AS turn
          ON turn.tenant_id = t AND (turn.session_id, turn.said_message_id) = (said.session_id, said.message_id)
        JOIN clockgrove.agent_runs AS r
          ON (r.tenant_id, r.session_id, r.input_message_id) = (turn.tenant_id, turn.session_id, turn.message_id)
       WHERE NOT r.run_id = ANY (touched)
      UNION ALL SELECT child.run_id FROM clockgrove.agent_runs AS child
       WHERE child.tenant_id = t AND child.parent_run_id = ANY (touched) AND NOT child.run_id = ANY (touched)
      UNION ALL SELECT again.run_id FROM clockgrove.agent_runs AS r JOIN clockgrove.agent_runs AS again
          ON (again.tenant_id, again.session_id, again.input_message_id) = (r.tenant_id, r.session_id, r.input_message_id)
       WHERE r.tenant_id = t AND r.run_id = ANY (touched) AND NOT again.run_id = ANY (touched)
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
     AND clockgrove.unclaimed_prompt(t, kept.artifact_id)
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
  fresh boolean;
BEGIN
  -- The retrieval cache's lock comes first, as in every write of a character's memory, then the one
  -- a turn's claim shares: its run is either recorded already, or sees the new epoch.
  PERFORM pg_advisory_xact_lock(hashtextextended(t || ':' || w, 740)),
          pg_advisory_xact_lock(hashtextextended('brought-media/' || t || '/' || w, 1930));
  UPDATE clockgrove.media_items AS kept SET state = 'erased', words = NULL, recorded_at = statement_timestamp()
   WHERE (kept.tenant_id, kept.world_id, kept.item_id) = (t, w, item) AND kept.state <> 'erased';
  -- What players wrote on it goes with it (issue 1932).
  DELETE FROM clockgrove.media_writings AS mark WHERE mark.tenant_id = t AND mark.world_id = w AND mark.object_id = gone;
  INSERT INTO clockgrove.media_forgettings (tenant_id, world_id, object_id) VALUES (t, w, gone) ON CONFLICT DO NOTHING;
  fresh := FOUND;
  -- Its events, then what cites them, however far: a perception, its episode, a belief drawn from it. Those
  -- that an undo took back (30_undo.sql) were recalled all the same.
  WITH RECURSIVE cited(event_id) AS (
    SELECT e.event_id FROM clockgrove.journal_events AS e
     WHERE e.tenant_id = t AND e.world_id = w AND e.event_type LIKE 'visitor.%'
       AND clockgrove.event_names_thing(e.payload, gone)
    UNION SELECT own.event_id FROM clockgrove.cognitive_record AS own
     WHERE own.tenant_id = t AND own.world_id = w
       AND (own.payload -> 'participants' ? gone OR own.payload #>> '{perceived,targetId}' = gone)
    UNION SELECT own.event_id FROM cited JOIN clockgrove.cognitive_record AS own
      ON own.tenant_id = t AND own.world_id = w
     AND (own.payload ->> 'sourceEventId' = cited.event_id
       OR own.payload #> '{provenance,sources}' @> jsonb_build_array(jsonb_build_object('id', cited.event_id)))
  ) SELECT coalesce(array_agg(cited.event_id), '{}') INTO about FROM cited;
  SELECT coalesce(array_agg(coalesce(own.payload ->> 'beliefId', own.payload ->> 'episodeId')), '{}') INTO recalled
    FROM clockgrove.cognitive_record AS own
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
  INSERT INTO clockgrove.media_forgotten_runs (tenant_id, world_id, run_id, object_id, marked_at)
    SELECT t, w, run, gone, clock_timestamp() FROM unnest(runs) AS run ON CONFLICT DO NOTHING;
  PERFORM clockgrove.end_forgotten_runs(t, runs, false);
  PERFORM clockgrove.scrub_run_documents(t, runs);
  IF fresh THEN PERFORM clockgrove.erase_unclaimed_prompts(t, w, 'infinity'); END IF;
  RETURN QUERY SELECT kept.storage_key FROM clockgrove.artifact_references AS kept
    WHERE kept.tenant_id = t AND kept.world_id = w AND kept.erased_at IS NOT NULL AND kept.storage_key IS NOT NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.forget_media_thing(text,text,text,text) FROM PUBLIC;

-- The same, to complete a deletion its caller has begun. An item that never became a thing has nothing to
-- forget; one whose deletion they never began is refused, so nothing is taken for done that isn't. The
-- thing is queued to be taken out wherever it stands, for whomever deleted it: the caller's own command
-- reaches only the place they ask from.
CREATE FUNCTION clockgrove.forget_brought_media(t text, w text, item text) RETURNS TABLE(storage_key text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  thing text;
  bringer text;
  deleter text;
BEGIN
  SELECT e.payload ->> 'objectId', e.principal_id INTO thing, bringer FROM clockgrove.journal_events AS e
   WHERE e.tenant_id = t AND e.world_id = w AND e.event_type = 'visitor.brought' AND e.payload ->> 'mediaId' = item LIMIT 1;
  IF thing IS NULL THEN RETURN; END IF;
  deleter := clockgrove.begun_deletion_as(t, w, item, bringer);
  IF deleter IS NULL THEN
    RAISE EXCEPTION 'media deletion not begun' USING ERRCODE = '42501';
  END IF;
  INSERT INTO clockgrove.media_gone AS gone (tenant_id, world_id, item_id, principal_id, deletes_as)
    VALUES (t, w, item, bringer, deleter)
    ON CONFLICT (tenant_id, world_id, item_id) DO UPDATE SET next_at = least(gone.next_at, statement_timestamp());
  RETURN QUERY SELECT erased.storage_key FROM clockgrove.forget_media_thing(t, w, item, thing) AS erased;
END $$;
REVOKE ALL ON FUNCTION clockgrove.forget_brought_media(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.forget_brought_media(text,text,text) TO clockgrove_runtime;

-- What a marked run writes after it was marked is erased as it ends or records a decision.
CREATE FUNCTION clockgrove.scrub_forgotten_run() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM clockgrove.media_forgotten_runs AS f
     WHERE f.tenant_id = NEW.tenant_id AND f.run_id = NEW.run_id) THEN
    PERFORM clockgrove.scrub_run_media(NEW.tenant_id, NEW.run_id),
            clockgrove.scrub_run_documents(NEW.tenant_id, ARRAY[NEW.run_id]);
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

-- An attempt that takes over a marked one's answer or command writes from the same words, so it is
-- marked too. Once the turn is done committing, what its marked attempts stored for that is erased.
CREATE FUNCTION clockgrove.scrub_forgotten_turn() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  attempt text;
BEGIN
  IF NEW.run_id <> OLD.run_id AND NEW.reply_artifact_id IS NOT NULL THEN
    INSERT INTO clockgrove.media_forgotten_runs (tenant_id, world_id, run_id, object_id, marked_at)
      SELECT f.tenant_id, f.world_id, NEW.run_id, f.object_id, clock_timestamp() FROM clockgrove.media_forgotten_runs AS f
       WHERE f.tenant_id = OLD.tenant_id AND f.run_id = OLD.run_id ON CONFLICT DO NOTHING;
  END IF;
  IF OLD.phase = 'committing' AND NEW.phase IN ('finalizing', 'completed', 'rejected', 'cancelled', 'failed', 'abandoned') THEN
    FOR attempt IN SELECT r.run_id FROM clockgrove.agent_runs AS r
      WHERE (r.tenant_id, r.session_id, r.input_message_id) = (NEW.tenant_id, NEW.session_id, NEW.message_id)
        AND EXISTS (SELECT 1 FROM clockgrove.media_forgotten_runs AS f
          WHERE f.tenant_id = r.tenant_id AND f.run_id = r.run_id)
    LOOP
      PERFORM clockgrove.scrub_run_media(NEW.tenant_id, attempt);
    END LOOP;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.scrub_forgotten_turn() FROM PUBLIC;
CREATE TRIGGER conversation_turn_fibers_scrub_media AFTER UPDATE OF phase, run_id ON clockgrove.conversation_turn_fibers
  FOR EACH ROW WHEN (NEW.run_id <> OLD.run_id OR OLD.phase = 'committing' AND NEW.phase <> 'committing')
  EXECUTE FUNCTION clockgrove.scrub_forgotten_turn();

-- The scheduled sweep, which needs nobody to come back. An hour after a forgetting, when no call that
-- was under way then can still be, it erases what was stored late and ends turns whose owner was
-- lost. It answers with up to 100 storage keys of erased artifacts, from any world, still in the bucket.
CREATE FUNCTION clockgrove.sweep_forgotten_media() RETURNS TABLE(storage_key text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  due record;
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
    PERFORM clockgrove.scrub_run_documents(due.t, runs);
    PERFORM clockgrove.erase_unclaimed_prompts(due.t, due.w, statement_timestamp() - interval '15 minutes');
    UPDATE clockgrove.media_forgettings AS f SET swept_at = statement_timestamp()
     WHERE (f.tenant_id, f.world_id, f.object_id) = (due.t, due.w, due.thing);
  END LOOP;
  RETURN QUERY WITH due_objects AS (
    SELECT kept.tenant_id, kept.artifact_id FROM clockgrove.artifact_references AS kept
     WHERE kept.erased_at IS NOT NULL AND kept.storage_key IS NOT NULL
     ORDER BY coalesce(kept.removal_attempted_at, kept.erased_at) LIMIT 100 FOR UPDATE SKIP LOCKED
  )
  UPDATE clockgrove.artifact_references AS kept SET removal_attempted_at = statement_timestamp()
    FROM due_objects AS d WHERE (kept.tenant_id, kept.artifact_id) = (d.tenant_id, d.artifact_id)
    RETURNING kept.storage_key;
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
