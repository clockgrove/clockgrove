-- Issue 486: a turn retrieves the actor's own memories by lexical search, scope first. The search
-- projection holds one full-text row per belief revision and per episode (their version-2 cognitive
-- events), class `private_cognition`, scoped by tenant, world, timeline and actor. The world's own
-- system principal writes it, in the cognition pass's transaction that inserts the event it indexes,
-- as it writes `clockgrove.actor_beliefs` (0095); nobody else writes it. Its text is rendered from the
-- event's payload by one immutable function, so it can be rebuilt from the journal, as the backfill
-- below does. Readers are bound by RLS and by the search's own WHERE clause, both applied before any
-- row is ranked.

-- The searchable text of a version-2 belief revision or episode, from its payload alone.
CREATE FUNCTION clockgrove.cognitive_search_text(row_event_type text, row_payload jsonb)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = pg_catalog
AS $$
  SELECT CASE row_event_type
    WHEN 'BeliefRevised' THEN format(
      'belief %s %s %s (%s, confidence %s)',
      row_payload -> 'proposition' ->> 'subject',
      row_payload -> 'proposition' ->> 'relation',
      row_payload -> 'proposition' ->> 'object',
      row_payload ->> 'status',
      row_payload ->> 'confidence')
    WHEN 'EpisodeRecorded' THEN format(
      'episode %s %s in %s',
      row_payload ->> 'sourceEventType',
      (SELECT string_agg(participant, ' ' ORDER BY ordinal)
         FROM jsonb_array_elements_text(coalesce(row_payload -> 'participants', '[]'::jsonb))
              WITH ORDINALITY AS listed (participant, ordinal)),
      row_payload -> 'place' ->> 'spaceId')
  END
$$;
REVOKE ALL ON FUNCTION clockgrove.cognitive_search_text(text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.cognitive_search_text(text, jsonb) TO clockgrove_runtime;

-- The text's lexemes: every run of characters that are not letters or digits reads as a space, so
-- `fixture.snack-dish` is found by `snack` and by `dish`.
CREATE FUNCTION clockgrove.cognitive_search_vector(row_text text)
RETURNS tsvector
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = pg_catalog
AS $$
  SELECT to_tsvector('pg_catalog.english'::regconfig, regexp_replace(row_text, '[^[:alnum:]]+', ' ', 'g'))
$$;
REVOKE ALL ON FUNCTION clockgrove.cognitive_search_vector(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.cognitive_search_vector(text) TO clockgrove_runtime;

CREATE TABLE clockgrove.cognitive_search (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  actor_id text NOT NULL CHECK (octet_length(actor_id) BETWEEN 1 AND 1024),
  -- The indexed cognitive event.
  event_id text NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('belief', 'episode')),
  -- The belief ID, or the episode ID.
  source_id text NOT NULL CHECK (octet_length(source_id) BETWEEN 1 AND 1024),
  -- A belief's revision; 1 for an episode, which is never revised.
  revision integer NOT NULL CHECK (revision > 0),
  epistemic text NOT NULL CHECK (octet_length(epistemic) BETWEEN 1 AND 64),
  content text NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 16384),
  byte_length integer NOT NULL CHECK (byte_length = octet_length(content)),
  source_hash text NOT NULL CHECK (
    source_hash = encode(sha256(convert_to(content, 'UTF8')), 'hex')
  ),
  search_vector tsvector NOT NULL GENERATED ALWAYS AS (clockgrove.cognitive_search_vector(content)) STORED,
  privacy_class text NOT NULL DEFAULT 'private_cognition' CHECK (privacy_class = 'private_cognition'),
  principal_id text NOT NULL CHECK (octet_length(principal_id) BETWEEN 1 AND 1024),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (tenant_id, event_id),
  FOREIGN KEY (tenant_id, world_id, timeline_id)
    REFERENCES clockgrove.timelines (tenant_id, world_id, timeline_id),
  FOREIGN KEY (tenant_id, event_id)
    REFERENCES clockgrove.cognitive_events (tenant_id, event_id)
);

-- One actor's rows on one timeline, by lexeme.
CREATE INDEX cognitive_search_actor ON clockgrove.cognitive_search
  (tenant_id, world_id, timeline_id, actor_id, source_kind, source_id, revision);
CREATE INDEX cognitive_search_lexemes ON clockgrove.cognitive_search USING gin (search_vector);

-- Rebuilt from the journal: every version-2 belief revision and episode already recorded, attributed
-- to the principal that recorded it. The migrator reads and writes past RLS.
INSERT INTO clockgrove.cognitive_search (
  tenant_id, world_id, timeline_id, actor_id, event_id, source_kind, source_id, revision, epistemic,
  content, byte_length, source_hash, principal_id)
SELECT event.tenant_id, event.world_id, event.timeline_id, event.actor_id, event.event_id,
       CASE event.event_type WHEN 'BeliefRevised' THEN 'belief' ELSE 'episode' END,
       CASE event.event_type WHEN 'BeliefRevised' THEN event.payload ->> 'beliefId'
         ELSE event.payload ->> 'episodeId' END,
       CASE event.event_type WHEN 'BeliefRevised' THEN (event.payload ->> 'revision')::integer ELSE 1 END,
       event.payload -> 'provenance' ->> 'epistemic',
       text.content, octet_length(text.content),
       encode(sha256(convert_to(text.content, 'UTF8')), 'hex'), event.principal_id
  FROM clockgrove.cognitive_events AS event
 CROSS JOIN LATERAL (
   SELECT clockgrove.cognitive_search_text(event.event_type, event.payload)
 ) AS text (content)
 WHERE event.event_type IN ('BeliefRevised', 'EpisodeRecorded') AND event.schema_version = 2;

-- Whether the installed principal participates in a session addressing the actor on this timeline or
-- on a timeline forked from it (a branch inherits its ancestry's cognition up to its fork). It reads
-- past RLS (the migrator's bypass), as runtime_actor_participant (0037) does.
CREATE FUNCTION clockgrove.runtime_actor_memory_reader(
  row_tenant_id text, row_world_id text, row_timeline_id text, row_actor_id text
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, clockgrove
AS $$
  WITH RECURSIVE descendant (timeline_id) AS (
    SELECT row_timeline_id
    UNION
    SELECT child.timeline_id
      FROM clockgrove.timelines AS child
      JOIN descendant ON child.parent_timeline_id = descendant.timeline_id
     WHERE child.tenant_id = row_tenant_id AND child.world_id = row_world_id
  )
  SELECT EXISTS (
    SELECT 1 FROM clockgrove.conversation_sessions AS session
      JOIN clockgrove.conversation_participants AS participant
        ON participant.tenant_id = session.tenant_id AND participant.session_id = session.session_id
     WHERE session.tenant_id = row_tenant_id AND session.world_id = row_world_id
       AND session.timeline_id IN (SELECT timeline_id FROM descendant)
       AND session.actor_id = row_actor_id
       AND session.state <> 'deleted'
       AND participant.principal_id = clockgrove.runtime_principal_id()
  )
$$;
REVOKE ALL ON FUNCTION clockgrove.runtime_actor_memory_reader(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.runtime_actor_memory_reader(text, text, text, text)
  TO clockgrove_runtime;

ALTER TABLE clockgrove.cognitive_search ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.cognitive_search FORCE ROW LEVEL SECURITY;
CREATE POLICY cognitive_search_reader ON clockgrove.cognitive_search FOR SELECT
  USING (clockgrove.runtime_can_access(tenant_id, privacy_class)
         OR (clockgrove.has_runtime_context(tenant_id)
             AND clockgrove.runtime_actor_memory_reader(tenant_id, world_id, timeline_id, actor_id)));
-- Written only by the world's system principal, beside the cognitive event it indexes: that event's
-- row was inserted by this same transaction (its xmin is the low 32 bits of the transaction's ID, as
-- in 0095), and the row is exactly what the journal renders for it.
CREATE POLICY cognitive_search_writer ON clockgrove.cognitive_search FOR INSERT
  WITH CHECK (
    clockgrove.runtime_can_access(tenant_id, privacy_class)
    AND principal_id = clockgrove.runtime_principal_id()
    AND principal_id = 'system:world:' || world_id
    AND EXISTS (
      SELECT 1
        FROM clockgrove.cognitive_events AS event
       WHERE event.tenant_id = cognitive_search.tenant_id
         AND event.event_id = cognitive_search.event_id
         AND event.schema_version = 2
         AND event.world_id = cognitive_search.world_id
         AND event.timeline_id = cognitive_search.timeline_id
         AND event.actor_id = cognitive_search.actor_id
         AND event.principal_id = cognitive_search.principal_id
         AND (
           (event.event_type = 'BeliefRevised' AND cognitive_search.source_kind = 'belief'
             AND event.payload ->> 'beliefId' = cognitive_search.source_id
             AND (event.payload ->> 'revision')::integer = cognitive_search.revision)
           OR (event.event_type = 'EpisodeRecorded' AND cognitive_search.source_kind = 'episode'
             AND event.payload ->> 'episodeId' = cognitive_search.source_id
             AND cognitive_search.revision = 1)
         )
         AND event.payload -> 'provenance' ->> 'epistemic' = cognitive_search.epistemic
         AND clockgrove.cognitive_search_text(event.event_type, event.payload) = cognitive_search.content
         AND event.xmin::text::bigint = pg_current_xact_id()::text::bigint % 4294967296
    )
  );
REVOKE ALL ON clockgrove.cognitive_search FROM PUBLIC, clockgrove_runtime;
GRANT SELECT, INSERT ON clockgrove.cognitive_search TO clockgrove_runtime;
CREATE TRIGGER cognitive_search_no_update BEFORE UPDATE ON clockgrove.cognitive_search
  FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER cognitive_search_no_delete BEFORE DELETE ON clockgrove.cognitive_search
  FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER cognitive_search_no_truncate BEFORE TRUNCATE ON clockgrove.cognitive_search
  FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

-- The retrieval candidates of a session's turn: the session actor's own current belief revisions and
-- `direct` episodes, on the session's timeline and on its fork ancestry (each ancestor only up to the
-- moment its child was forked, so a sibling branch is never read), that match any lexeme of the
-- query; most relevant first, at most 20 (decided, issue 486: about 200 tokens a short item against
-- the 4,096-token budget). It runs as the caller, so RLS and this WHERE clause scope every row before
-- any is ranked. Rank is `ts_rank` in millionths, so no float is recorded; ties by kind, then ID.
CREATE FUNCTION clockgrove.actor_memory_candidates(
  row_tenant_id text, row_session_id text, row_query text
)
RETURNS TABLE (
  source_kind text, source_id text, revision integer, event_id text, content text,
  byte_length integer, source_hash text, rank integer
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, clockgrove
AS $$
  WITH RECURSIVE turn AS (
    SELECT session.tenant_id, session.world_id, session.timeline_id, session.actor_id
      FROM clockgrove.conversation_sessions AS session
     WHERE session.tenant_id = row_tenant_id AND session.session_id = row_session_id
       AND session.state <> 'deleted'
       AND clockgrove.runtime_conversation_participant(row_tenant_id, row_session_id)
  ), ancestry (timeline_id, parent_timeline_id, forked_at) AS (
    SELECT timeline.timeline_id, timeline.parent_timeline_id, 'infinity'::timestamptz
      FROM clockgrove.timelines AS timeline
      JOIN turn ON timeline.tenant_id = turn.tenant_id AND timeline.world_id = turn.world_id
               AND timeline.timeline_id = turn.timeline_id
    UNION
    SELECT parent.timeline_id, parent.parent_timeline_id, least(ancestry.forked_at, child.created_at)
      FROM ancestry
      JOIN clockgrove.timelines AS child
        ON child.tenant_id = row_tenant_id AND child.timeline_id = ancestry.timeline_id
      JOIN clockgrove.timelines AS parent
        ON parent.tenant_id = child.tenant_id AND parent.world_id = child.world_id
       AND parent.timeline_id = child.parent_timeline_id
  ), scope (timeline_id, forked_at) AS (
    SELECT timeline_id, max(forked_at) FROM ancestry GROUP BY timeline_id
  ), visible AS (
    SELECT item.*
      FROM clockgrove.cognitive_search AS item
      JOIN turn ON item.tenant_id = turn.tenant_id AND item.world_id = turn.world_id
               AND item.actor_id = turn.actor_id
      JOIN scope ON item.timeline_id = scope.timeline_id AND item.created_at <= scope.forked_at
  ), query AS (
    SELECT replace(plainto_tsquery('pg_catalog.english'::regconfig,
             regexp_replace(row_query, '[^[:alnum:]]+', ' ', 'g'))::text, ' & ', ' | ')::tsquery
             AS lexemes
  )
  SELECT item.source_kind, item.source_id, item.revision, item.event_id, item.content,
         item.byte_length, item.source_hash,
         round(ts_rank(item.search_vector, query.lexemes) * 1000000)::integer AS rank
    FROM visible AS item, query
   WHERE (item.source_kind = 'episode' AND item.epistemic = 'direct'
          OR item.source_kind = 'belief'
             AND NOT EXISTS (
               SELECT 1 FROM visible AS later
                WHERE later.source_kind = 'belief' AND later.source_id = item.source_id
                  AND later.revision > item.revision))
     AND item.search_vector @@ query.lexemes
   ORDER BY rank DESC, item.source_kind, item.source_id
   LIMIT 20
$$;
REVOKE ALL ON FUNCTION clockgrove.actor_memory_candidates(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.actor_memory_candidates(text, text, text) TO clockgrove_runtime;
