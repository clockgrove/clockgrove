-- Undo in a private world (issue 2172, docs/protocols/undo.md). The journal is never rewritten: an
-- undo puts a stretch of it out of play, restores what the world's other stores held just before the
-- act from the images kept here, and is then an event of its own.
-- Each function here names `pg_temp` last: left out, it is searched first, and a caller's own table or type
-- there would stand in for the catalog's while the function acts as the schema's owner.

-- A world whose acts can be taken back, and how often it went back: `line` tells a rule firing on
-- the new line from the same firing on the one left behind.
CREATE TABLE clockgrove.undo_lines (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  line bigint DEFAULT 0 NOT NULL CHECK (line >= 0),
  -- Ordered pairs of inclusive start and exclusive end for receipts without events.
  out_of_play timestamptz[] DEFAULT '{}' NOT NULL,
  PRIMARY KEY (tenant_id, timeline_id),
  branch boolean NOT NULL DEFAULT false,
  parent_line bigint,
  FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove.worlds (tenant_id, world_id)
);

CREATE UNIQUE INDEX undo_live_world ON clockgrove.undo_lines (tenant_id, world_id) WHERE NOT branch;

-- One player's act, and the moment just before it: `seen` is what had committed by then. A row
-- written later, or by the act's own transaction, is after the point.
CREATE TABLE clockgrove.undo_points (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  point_id bigint GENERATED ALWAYS AS IDENTITY,
  principal_id text NOT NULL,
  persona_id text,
  command_id text,
  -- Coming and going, and what a round did for its player, need their agreement to be taken back, and are no
  -- act to take back.
  entry boolean NOT NULL,
  -- Orders of a sealed round: that this player gave any is theirs alone to know.
  secret boolean DEFAULT false NOT NULL,
  xid xid8 NOT NULL,
  seen pg_snapshot NOT NULL,
  acted_at timestamptz DEFAULT statement_timestamp() NOT NULL,
  saved boolean DEFAULT false NOT NULL,
  replace_id text,
  pending_round jsonb,
  PRIMARY KEY (tenant_id, timeline_id, point_id),
  FOREIGN KEY (tenant_id, timeline_id) REFERENCES clockgrove.undo_lines (tenant_id, timeline_id)
);

CREATE UNIQUE INDEX undo_saved_point ON clockgrove.undo_points (tenant_id, timeline_id, principal_id) WHERE saved;

-- What one row held before a write: nothing, for a row the write added.
CREATE TABLE clockgrove.undo_images (
  tenant_id text NOT NULL,
  timeline_id text NOT NULL,
  image_id bigint GENERATED ALWAYS AS IDENTITY,
  xid xid8 DEFAULT pg_current_xact_id() NOT NULL,
  store text NOT NULL,
  row_key jsonb NOT NULL,
  was jsonb,
  PRIMARY KEY (tenant_id, timeline_id, image_id),
  FOREIGN KEY (tenant_id, timeline_id) REFERENCES clockgrove.undo_lines (tenant_id, timeline_id)
);

-- One open question to the players of a world: may the acts from `point_id` on be taken back?
-- `agreed` holds each player who said yes, with the latest act there was when they did.
CREATE TABLE clockgrove.undo_requests (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  request_id text NOT NULL,
  point_id bigint NOT NULL,
  -- None when the point is orders of a sealed round: that this player gave any is theirs alone to know.
  asked_by text,
  agreed jsonb NOT NULL CHECK (jsonb_typeof(agreed) = 'object'),
  PRIMARY KEY (tenant_id, timeline_id),
  FOREIGN KEY (tenant_id, timeline_id) REFERENCES clockgrove.undo_lines (tenant_id, timeline_id)
);

-- The stretches of a partition's journal that are out of play. Undos in a row share one row.
CREATE TABLE clockgrove.taken_back (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  partition_id text NOT NULL,
  after_sequence bigint NOT NULL,
  through_sequence bigint NOT NULL,
  CHECK (after_sequence >= 0 AND through_sequence > after_sequence),
  PRIMARY KEY (tenant_id, timeline_id, partition_id, through_sequence),
  FOREIGN KEY (tenant_id, timeline_id) REFERENCES clockgrove.undo_lines (tenant_id, timeline_id)
);

-- Rows that taken-back acts had added to records beside the journal, whole and out of play.
CREATE TABLE clockgrove.taken_back_rows (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  entry_id bigint GENERATED ALWAYS AS IDENTITY,
  store text NOT NULL,
  held jsonb NOT NULL,
  line bigint NOT NULL,
  -- Later than all that had read the row in play: an undo waits for those before it writes this.
  taken_back_at timestamptz DEFAULT clock_timestamp() NOT NULL,
  PRIMARY KEY (tenant_id, timeline_id, entry_id),
  FOREIGN KEY (tenant_id, timeline_id) REFERENCES clockgrove.undo_lines (tenant_id, timeline_id)
);

ALTER TABLE clockgrove.undo_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.undo_lines FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.undo_points ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.undo_points FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.undo_images ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.undo_images FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.undo_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.undo_requests FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.taken_back ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.taken_back FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.taken_back_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.taken_back_rows FORCE ROW LEVEL SECURITY;
-- The images, the points and the rows set aside are read by functions alone: a row set aside may be a
-- character's own thoughts, which its store shows to fewer than may read the record. Whoever may read
-- an event may read that it was taken back, so nobody is shown one as in play.
CREATE POLICY undo_lines_tenant ON clockgrove.undo_lines FOR SELECT TO clockgrove_runtime
  USING (clockgrove.has_runtime_context(tenant_id));
CREATE POLICY taken_back_tenant ON clockgrove.taken_back FOR SELECT TO clockgrove_runtime
  USING (clockgrove.has_runtime_context(tenant_id));
GRANT SELECT ON clockgrove.undo_lines, clockgrove.taken_back TO clockgrove_runtime;

-- The journal is `journal_events`. `events` is the journal in play, and every reader and writer uses
-- it; a reader of the whole record names the table.
CREATE VIEW clockgrove.events WITH (security_invoker = true) AS
  SELECT * FROM clockgrove.journal_events AS event
   WHERE (SELECT NOT EXISTS (SELECT FROM clockgrove.taken_back))
      OR NOT EXISTS (
        SELECT FROM clockgrove.taken_back AS gone
         WHERE gone.tenant_id = event.tenant_id AND gone.timeline_id = event.timeline_id
           AND gone.partition_id = event.partition_id
           AND gone.through_sequence >= event.partition_sequence
           AND gone.after_sequence < event.partition_sequence);
GRANT SELECT, INSERT ON clockgrove.events TO clockgrove_runtime;

-- All that a world's characters ever perceived and remembered, taken back or not: what an erasure looks through.
CREATE VIEW clockgrove.cognitive_record WITH (security_invoker = true) AS
  SELECT own.tenant_id, own.world_id, own.event_id, own.event_type, own.payload FROM clockgrove.cognitive_events AS own
  UNION ALL
  SELECT aside.tenant_id, aside.world_id, aside.held ->> 'event_id', aside.held ->> 'event_type', aside.held -> 'payload'
    FROM clockgrove.taken_back_rows AS aside WHERE aside.store = 'cognitive_events';

-- Every version a document ever had and the run that wrote it, taken back or not. `stretch` is the line an undo
-- left it on, and `until` when; one still in play has the greatest there is.
CREATE VIEW clockgrove.document_record WITH (security_invoker = true) AS
  SELECT v.tenant_id, v.document_id, v.version, v.content, made.run_id, v.created_at AS made_at,
         9223372036854775807 AS stretch, 'infinity'::timestamptz AS until
    FROM clockgrove.actor_document_versions AS v JOIN clockgrove.document_change_sets AS made USING (tenant_id, change_set_id)
  UNION ALL
  SELECT aside.tenant_id, aside.held ->> 'document_id', (aside.held ->> 'version')::integer, aside.held ->> 'content',
         coalesce(made.run_id, (SELECT gone.held ->> 'run_id' FROM clockgrove.taken_back_rows AS gone
           WHERE (gone.tenant_id, gone.timeline_id, gone.store) = (aside.tenant_id, aside.timeline_id, 'document_change_sets')
             AND gone.held ->> 'change_set_id' = aside.held ->> 'change_set_id' LIMIT 1)),
         (aside.held ->> 'created_at')::timestamptz, aside.line, aside.taken_back_at
    FROM clockgrove.taken_back_rows AS aside LEFT JOIN clockgrove.document_change_sets AS made
      ON (made.tenant_id, made.change_set_id) = (aside.tenant_id, aside.held ->> 'change_set_id')
   WHERE aside.store = 'actor_document_versions';

-- These documents as they stood on each stretch, version by version. Numbers are used again after an undo, so
-- what a version followed is the one of each lower number that was in play with it: its own stretch's, or else
-- the first that a later undo took back, or the one in play. `own`: the version is of this very stretch.
CREATE FUNCTION clockgrove.document_stretches(t text, documents text[])
RETURNS TABLE(document text, stretch bigint, version integer, content text, run_id text, made_at timestamptz, until timestamptz, own boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  WITH known AS MATERIALIZED (
    SELECT * FROM clockgrove.document_record r WHERE r.tenant_id = t AND r.document_id = ANY (documents)
  ), stood AS (
    SELECT k.document_id, k.stretch, max(k.version) AS latest FROM known k GROUP BY k.document_id, k.stretch
  )
  SELECT DISTINCT ON (s.document_id, s.stretch, k.version)
         s.document_id, s.stretch, k.version, k.content, k.run_id, k.made_at, k.until, k.stretch = s.stretch
    FROM stood s JOIN known k ON k.document_id = s.document_id AND k.stretch >= s.stretch AND k.version <= s.latest
   ORDER BY s.document_id, s.stretch, k.version, k.stretch
$$;
REVOKE ALL ON FUNCTION clockgrove.document_stretches(text,text[]) FROM PUBLIC;

-- The stores an undo restores, each after those its rows refer to, with their primary keys.
CREATE FUNCTION clockgrove.undo_stores() RETURNS TABLE(place bigint, store text, keys text[])
LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
  SELECT named.place, named.store, ARRAY(SELECT a.attname::text FROM pg_catalog.pg_index i
      CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, nth)
      JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
     WHERE i.indrelid = ('clockgrove.' || named.store)::regclass AND i.indisprimary ORDER BY k.nth)
    FROM unnest(ARRAY['partition_states', 'partition_state_rows', 'partition_schedules', 'partition_cognition',
      'document_change_sets', 'actor_documents', 'actor_document_versions', 'actor_policy_bindings', 'actor_policy_retirements',
      'actor_processes', 'actor_process_segments', 'cognitive_events', 'cognitive_search', 'cognitive_embeddings',
      'actor_beliefs', 'actor_relationships', 'consolidation_jobs', 'consolidation_wake_inputs',
      'actor_activation_policies', 'actor_activations', 'graph_nodes', 'graph_edges', 'graph_evidence', 'graph_claims',
      'graph_proposals', 'graph_proposal_decisions', 'perception_cursors', 'rule_firings', 'rule_pass_cursors',
      'media_writings', 'field_guide_operations', 'conversation_sessions', 'player_history']) WITH ORDINALITY AS named(store, place)
$$;
REVOKE ALL ON FUNCTION clockgrove.undo_stores() FROM PUBLIC;

-- Every writer of a world that can go back locks its line before anything else: shared, or whole for an
-- act that asks about undo, whose bytes are `said`. Nobody goes from the one to the other, or two undos
-- would wait for each other. Answers the line, and nothing for a world without one.
CREATE FUNCTION clockgrove.lock_undo_line(t text, tl text, said bytea) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  key bigint := hashtextextended('undo/' || t || '/' || tl, 2172);
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE
    OR NOT EXISTS (SELECT FROM clockgrove.undo_lines l WHERE (l.tenant_id, l.timeline_id) = (t, tl)) THEN RETURN NULL; END IF;
  IF convert_from(said, 'UTF8') NOT LIKE '%["action",["record",[["kind",["string","undo%' THEN
    PERFORM pg_advisory_xact_lock_shared(key);
  ELSE
    PERFORM pg_advisory_xact_lock(key);
  END IF;
  RETURN (SELECT l.line FROM clockgrove.undo_lines l WHERE (l.tenant_id, l.timeline_id) = (t, tl));
END $$;
REVOKE ALL ON FUNCTION clockgrove.lock_undo_line(text,text,bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.lock_undo_line(text,text,bytea) TO clockgrove_runtime;

-- Whether a command, by an event of it in play, told another place something whose answer there was
-- taken back and not given since: it is on its way again.
CREATE FUNCTION clockgrove.lost_its_answer(t text, event text) RETURNS boolean
LANGUAGE sql STABLE SET search_path TO pg_catalog AS $$
  SELECT EXISTS (SELECT FROM clockgrove.events one
      JOIN clockgrove.events sent ON (sent.tenant_id, sent.command_id) = (one.tenant_id, one.command_id)
       AND (sent.event_type IN ('place.departed', 'place.refused', 'ClockPolicyChanged', 'weather.changed', 'visitor.ended')
         OR sent.event_type = 'VisitorTransition' AND sent.payload ? 'forGood')
      JOIN clockgrove.journal_events answer ON (answer.tenant_id, answer.causation_id) = (sent.tenant_id, sent.event_id)
       AND answer.partition_id <> sent.partition_id
     WHERE (one.tenant_id, one.event_id) = (t, event)
       AND NOT EXISTS (SELECT FROM clockgrove.events given WHERE (given.tenant_id, given.causation_id, given.partition_id)
         = (sent.tenant_id, sent.event_id, answer.partition_id)))
$$;
REVOKE ALL ON FUNCTION clockgrove.lost_its_answer(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.lost_its_answer(text,text) TO clockgrove_runtime;

-- Keeps what each changed row held, for a world that can go back. A town has no line, and pays the
-- one look for it. The shared lock holds an undo until this transaction has ended.
CREATE FUNCTION clockgrove.record_undo_images() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  lines text[];
BEGIN
  IF NOT EXISTS (SELECT FROM clockgrove.undo_lines) THEN RETURN NULL; END IF;
  IF TG_TABLE_NAME = 'media_writings' THEN
    WITH kept AS (INSERT INTO clockgrove.undo_images (tenant_id, timeline_id, store, row_key, was)
      SELECT l.tenant_id, l.timeline_id, TG_TABLE_NAME,
             (SELECT jsonb_object_agg(k, to_jsonb(c) -> k) FROM unnest(TG_ARGV) AS k), CASE TG_OP WHEN 'INSERT' THEN NULL ELSE to_jsonb(c) END
        FROM changed AS c JOIN clockgrove.undo_lines AS l USING (tenant_id, world_id) WHERE NOT l.branch RETURNING tenant_id, timeline_id)
    SELECT array_agg(DISTINCT tenant_id || '/' || timeline_id) INTO lines FROM kept;
  ELSIF TG_TABLE_NAME = 'actor_process_segments' THEN
    WITH kept AS (INSERT INTO clockgrove.undo_images (tenant_id, timeline_id, store, row_key, was)
      SELECT l.tenant_id, l.timeline_id, TG_TABLE_NAME,
             (SELECT jsonb_object_agg(k, to_jsonb(c) -> k) FROM unnest(TG_ARGV) AS k), CASE TG_OP WHEN 'INSERT' THEN NULL ELSE to_jsonb(c) END
        FROM changed AS c JOIN clockgrove.actor_processes AS p USING (tenant_id, process_id)
        JOIN clockgrove.undo_lines AS l ON (l.tenant_id, l.timeline_id) = (p.tenant_id, p.timeline_id) RETURNING tenant_id, timeline_id)
    SELECT array_agg(DISTINCT tenant_id || '/' || timeline_id) INTO lines FROM kept;
  ELSIF TG_TABLE_NAME = 'field_guide_operations' THEN
    WITH kept AS (INSERT INTO clockgrove.undo_images (tenant_id, timeline_id, store, row_key, was)
      SELECT l.tenant_id, l.timeline_id, TG_TABLE_NAME,
             (SELECT jsonb_object_agg(k, to_jsonb(c) -> k) FROM unnest(TG_ARGV) AS k), CASE TG_OP WHEN 'INSERT' THEN NULL ELSE to_jsonb(c) END
        FROM changed AS c JOIN clockgrove.conversation_sessions AS s USING (tenant_id, session_id)
        JOIN clockgrove.undo_lines AS l ON (l.tenant_id, l.timeline_id) = (s.tenant_id, s.timeline_id) RETURNING tenant_id, timeline_id)
    SELECT array_agg(DISTINCT tenant_id || '/' || timeline_id) INTO lines FROM kept;
  ELSE
    WITH kept AS (INSERT INTO clockgrove.undo_images (tenant_id, timeline_id, store, row_key, was)
      SELECT l.tenant_id, l.timeline_id, TG_TABLE_NAME,
             (SELECT jsonb_object_agg(k, to_jsonb(c) -> k) FROM unnest(TG_ARGV) AS k), CASE TG_OP WHEN 'INSERT' THEN NULL ELSE to_jsonb(c) END
        FROM changed AS c JOIN clockgrove.undo_lines AS l USING (tenant_id, timeline_id) RETURNING tenant_id, timeline_id)
    SELECT array_agg(DISTINCT tenant_id || '/' || timeline_id) INTO lines FROM kept;
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('undo/' || line, 2172)) FROM unnest(lines) AS line ORDER BY line;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.record_undo_images() FROM PUBLIC;

-- A clock's owner marks the state row at every tick; only a change of the world itself is worth keeping.
CREATE FUNCTION clockgrove.record_undo_state() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  lines text[];
BEGIN
  IF NOT EXISTS (SELECT FROM clockgrove.undo_lines) THEN RETURN NULL; END IF;
  WITH kept AS (INSERT INTO clockgrove.undo_images (tenant_id, timeline_id, store, row_key, was)
    SELECT l.tenant_id, l.timeline_id, TG_TABLE_NAME, (SELECT jsonb_object_agg(k, to_jsonb(c) -> k) FROM unnest(TG_ARGV) AS k), to_jsonb(c)
      FROM changed AS c JOIN clockgrove.undo_lines AS l USING (tenant_id, timeline_id)
      JOIN became AS b USING (tenant_id, timeline_id, partition_id)
     WHERE (c.revision, c.state_hash, c.document_hash, c.clock_policy, c.continuation_hash, c.simulation_time)
       IS DISTINCT FROM (b.revision, b.state_hash, b.document_hash, b.clock_policy, b.continuation_hash, b.simulation_time)
    RETURNING tenant_id, timeline_id)
  SELECT array_agg(DISTINCT tenant_id || '/' || timeline_id) INTO lines FROM kept;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('undo/' || line, 2172)) FROM unnest(lines) AS line ORDER BY line;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.record_undo_state() FROM PUBLIC;

-- Each store's writes keep their images. Every other trigger on one steps aside while its rows go back,
-- and one added later must do the same, as `apps/runtime/test/undo-stores.postgres.test.ts` checks.
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.partition_states REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.partition_states REFERENCING OLD TABLE AS changed NEW TABLE AS became FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_state('tenant_id', 'timeline_id', 'partition_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.partition_states REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.partition_state_rows REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id', 'collection', 'row_key');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.partition_state_rows REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id', 'collection', 'row_key');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.partition_state_rows REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id', 'collection', 'row_key');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.partition_schedules REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id', 'schedule_id', 'idempotency_key');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.partition_schedules REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id', 'schedule_id', 'idempotency_key');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.partition_schedules REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id', 'schedule_id', 'idempotency_key');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.partition_cognition REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.partition_cognition REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.partition_cognition REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.document_change_sets REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'change_set_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.document_change_sets REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'change_set_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.document_change_sets REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'change_set_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.actor_documents REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'document_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.actor_documents REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'document_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.actor_documents REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'document_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.actor_document_versions REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'document_id', 'version');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.actor_document_versions REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'document_id', 'version');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.actor_document_versions REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'document_id', 'version');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.actor_policy_bindings REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'binding_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.actor_policy_bindings REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'binding_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.actor_policy_bindings REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'binding_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.actor_policy_retirements REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'binding_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.actor_policy_retirements REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'binding_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.actor_policy_retirements REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'binding_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.actor_processes REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'process_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.actor_processes REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'process_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.actor_processes REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'process_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.actor_process_segments REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'process_id', 'segment');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.actor_process_segments REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'process_id', 'segment');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.actor_process_segments REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'process_id', 'segment');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.cognitive_events REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'event_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.cognitive_events REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'event_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.cognitive_events REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'event_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.cognitive_search REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'event_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.cognitive_search REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'event_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.cognitive_search REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'event_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.cognitive_embeddings REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'source_kind', 'source_id', 'revision', 'chunk_ordinal', 'source_hash', 'alias', 'version');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.cognitive_embeddings REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'source_kind', 'source_id', 'revision', 'chunk_ordinal', 'source_hash', 'alias', 'version');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.cognitive_embeddings REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'source_kind', 'source_id', 'revision', 'chunk_ordinal', 'source_hash', 'alias', 'version');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.actor_beliefs REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'actor_id', 'belief_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.actor_beliefs REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'actor_id', 'belief_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.actor_beliefs REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'actor_id', 'belief_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.actor_relationships REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'actor_id', 'relationship_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.actor_relationships REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'actor_id', 'relationship_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.actor_relationships REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'actor_id', 'relationship_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.consolidation_jobs REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'consolidation_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.consolidation_jobs REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'consolidation_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.consolidation_jobs REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'consolidation_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.consolidation_wake_inputs REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'consolidation_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.consolidation_wake_inputs REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'consolidation_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.consolidation_wake_inputs REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'consolidation_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.actor_activation_policies REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'actor_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.actor_activation_policies REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'actor_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.actor_activation_policies REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'actor_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.actor_activations REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'actor_id', 'causal_root');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.actor_activations REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'actor_id', 'causal_root');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.actor_activations REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'actor_id', 'causal_root');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.graph_nodes REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'node_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.graph_nodes REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'node_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.graph_nodes REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'node_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.graph_edges REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'edge_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.graph_edges REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'edge_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.graph_edges REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'edge_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.graph_evidence REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'edge_id', 'role');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.graph_evidence REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'edge_id', 'role');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.graph_evidence REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'edge_id', 'role');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.graph_claims REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'claim_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.graph_claims REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'claim_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.graph_claims REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'claim_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.graph_proposals REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'source_id', 'proposal_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.graph_proposals REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'source_id', 'proposal_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.graph_proposals REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'source_id', 'proposal_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.graph_proposal_decisions REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'source_id', 'proposal_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.graph_proposal_decisions REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'source_id', 'proposal_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.graph_proposal_decisions REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'timeline_id', 'source_id', 'proposal_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.perception_cursors REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.perception_cursors REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.perception_cursors REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.rule_firings REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'firing_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.rule_firings REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'firing_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.rule_firings REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'firing_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.rule_pass_cursors REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.rule_pass_cursors REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.rule_pass_cursors REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'timeline_id', 'partition_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.media_writings REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'writing_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.media_writings REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'writing_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.media_writings REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'world_id', 'writing_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.field_guide_operations REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'session_id', 'message_id', 'proposal_artifact_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.field_guide_operations REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'session_id', 'message_id', 'proposal_artifact_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.field_guide_operations REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'session_id', 'message_id', 'proposal_artifact_id');
CREATE TRIGGER undo_added AFTER INSERT ON clockgrove.conversation_sessions REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'session_id');
CREATE TRIGGER undo_changed AFTER UPDATE ON clockgrove.conversation_sessions REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'session_id');
CREATE TRIGGER undo_removed AFTER DELETE ON clockgrove.conversation_sessions REFERENCING OLD TABLE AS changed FOR EACH STATEMENT
  WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.record_undo_images('tenant_id', 'session_id');

-- A private world can go back from its first moment, whichever of its two rows is written last.
CREATE FUNCTION clockgrove.open_undo_line() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME = 'timelines' THEN
    IF NEW.kind = 'branch' THEN
      INSERT INTO clockgrove.undo_lines (tenant_id, world_id, timeline_id, branch)
        VALUES (NEW.tenant_id, NEW.world_id, NEW.timeline_id, true);
      RETURN NULL;
    END IF;
  END IF;
  INSERT INTO clockgrove.undo_lines (tenant_id, world_id, timeline_id)
    SELECT k.tenant_id, k.world_id, l.timeline_id FROM clockgrove_birth.kept_worlds k JOIN clockgrove.timelines l USING (tenant_id, world_id)
     WHERE (k.tenant_id, k.world_id) = (NEW.tenant_id, NEW.world_id) AND l.parent_timeline_id IS NULL
    ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.open_undo_line() FROM PUBLIC;
CREATE TRIGGER timelines_undo_line AFTER INSERT ON clockgrove.timelines
  FOR EACH ROW EXECUTE FUNCTION clockgrove.open_undo_line();
CREATE TRIGGER kept_worlds_undo_line AFTER INSERT ON clockgrove_birth.kept_worlds
  FOR EACH ROW EXECUTE FUNCTION clockgrove.open_undo_line();

-- Drops what no kept point needs: `keep` acts stay, the latest, with every entry since the first of them, whose
-- player must agree. While there are fewer nothing goes: an act still being written may come before an entry.
CREATE FUNCTION clockgrove.trim_undo(t text, tl text, keep integer) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  oldest clockgrove.undo_points;
  first_save bigint;
BEGIN
  SELECT min(p.point_id) INTO first_save FROM clockgrove.undo_points p
    WHERE (p.tenant_id, p.timeline_id) = (t, tl) AND p.saved;
  DELETE FROM clockgrove.undo_points p WHERE (p.tenant_id, p.timeline_id) = (t, tl) AND (keep = 0 OR p.point_id < (
    SELECT n.point_id FROM clockgrove.undo_points n WHERE (n.tenant_id, n.timeline_id) = (t, tl) AND NOT n.entry AND NOT n.saved AND n.pending_round IS NULL
       -- Keep the undo window a player had at the earliest save, including the images since.
       AND (first_save IS NULL OR n.point_id < first_save)
     ORDER BY n.point_id DESC OFFSET greatest(keep, 1) - 1 LIMIT 1));
  SELECT * INTO oldest FROM clockgrove.undo_points p WHERE (p.tenant_id, p.timeline_id) = (t, tl) ORDER BY p.point_id LIMIT 1;
  DELETE FROM clockgrove.undo_images i WHERE (i.tenant_id, i.timeline_id) = (t, tl)
    AND (oldest.point_id IS NULL OR i.xid <> oldest.xid AND pg_visible_in_snapshot(i.xid, oldest.seen));
END $$;
REVOKE ALL ON FUNCTION clockgrove.trim_undo(text,text,integer) FROM PUBLIC;

-- The act a turn with a character is part of: the words, or the sound, it answers when a guest's Talk began it,
-- else itself. Only the server makes a turn under a Talk's id, but anyone may send a command under one: the record
-- must hold that the same player, as the same persona, said it to this character, the turn must be in the thread
-- they talk aloud in, and be the first that answers it.
CREATE FUNCTION clockgrove.act_of_turn(turn clockgrove.conversation_turn_fibers) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT coalesce((SELECT said.command_id FROM clockgrove.command_receipts said
      JOIN clockgrove.authority_decisions d ON (d.tenant_id, d.authority_decision_id) = (said.tenant_id, said.authority_decision_id)
      CROSS JOIN LATERAL (SELECT CASE WHEN NOT said.command_sealed THEN convert_from(said.command_bytes, 'UTF8') END AS words) AS sent
     WHERE turn.message_id LIKE 'guest-talk:%'
       AND (said.tenant_id, said.command_id, said.status) = (turn.tenant_id, turn.message_id || ':said', 'committed')
       AND (d.world_id, d.timeline_id, d.inputs ->> 'principalId', d.attribution ->> 'personaId')
         = (turn.world_id, turn.timeline_id, turn.principal_id, turn.persona_id)
       -- The bytes are canonical JSON, where a quotation mark of anyone's own words is escaped.
       AND (said.sealed_undo = 'talk:' || encode(sha256(convert_to(said.command_id || to_jsonb(turn.actor_id)::text, 'UTF8')), 'hex')
         OR strpos(sent.words, '["type",["string","visitor.say"]]') > 0
            AND strpos(sent.words, '["actorId",["string",' || to_jsonb(turn.actor_id)::text || ']]') > 0
         OR strpos(sent.words, '["type",["string","visitor.sound"]]') > 0
            AND strpos(sent.words, '["characterId",["string",' || to_jsonb(turn.actor_id)::text || ']]') > 0)
       AND EXISTS (SELECT FROM clockgrove.channel_bindings b WHERE (b.tenant_id, b.session_id, b.principal_id, b.thread_id)
         = (turn.tenant_id, turn.session_id, turn.principal_id, 'aloud:' || turn.actor_id))
       AND NOT EXISTS (SELECT FROM clockgrove.conversation_turn_fibers other
         WHERE (other.tenant_id, other.world_id, other.principal_id, other.message_id)
             = (turn.tenant_id, turn.world_id, turn.principal_id, turn.message_id)
           AND (other.created_at, other.session_id) < (turn.created_at, turn.session_id))),
    turn.session_id || '/' || turn.message_id)
$$;
REVOKE ALL ON FUNCTION clockgrove.act_of_turn(clockgrove.conversation_turn_fibers) FROM PUBLIC;

-- Marks the moment before a player's act. A decision is written with the place's locks held and
-- before the act's events, so nothing of the act, and all before it, is in the snapshot.
CREATE FUNCTION clockgrove.mark_undo_point() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  line clockgrove.undo_lines;
  said text;
  category text;
  who text;
  persona text;
  acted text;
  begun text;
  acts integer;
  sealed boolean;
BEGIN
  SELECT * INTO line FROM clockgrove.undo_lines l WHERE (l.tenant_id, l.timeline_id) = (NEW.tenant_id, NEW.timeline_id);
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF TG_TABLE_NAME = 'authority_decisions' THEN
    -- The bytes are canonical JSON, where a quotation mark of anyone's own words is escaped.
    SELECT CASE WHEN NOT r.command_sealed THEN convert_from(r.command_bytes, 'UTF8') END, r.sealed_undo
      INTO said, category FROM clockgrove.command_receipts r
     WHERE (r.tenant_id, r.command_id) = (NEW.tenant_id, NEW.command_id) AND r.status <> 'rejected';
    who := NEW.inputs ->> 'principalId';
    persona := NEW.attribution ->> 'personaId';
    acted := NEW.command_id;
    -- Only the runtime sends a `visitor.answer`: the character's words back to those the Talk began with.
    IF category = 'answer' OR said ~ '\["type",\["string","visitor\.answer"\]\]' THEN
      -- `guest-talk:` and a SHA-256 name the Talk.
      begun := CASE WHEN acted ~ '^guest-talk:[0-9a-f]{64}:answer-[0-9]+$' THEN left(acted, 75) || ':said' END;
    END IF;
    IF NEW.outcome <> 'allow' OR (said IS NULL AND category IS NULL) OR category = 'skip' OR NEW.command_id LIKE 'trusted:%'
      OR said LIKE '%["action",["record",[["kind",["string","undo%' THEN
      RETURN NULL;
    END IF;
  ELSE
    who := NEW.principal_id;
    persona := NEW.persona_id;
    acted := NEW.session_id || '/' || NEW.message_id;
    begun := clockgrove.act_of_turn(NEW);
  END IF;
  IF who IS NULL OR who LIKE 'system:%' THEN RETURN NULL; END IF;
  -- Taken before anything is read, so that an undo either finds this act or was done before it.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('undo/' || line.tenant_id || '/' || line.timeline_id, 2172));
  -- A guest's Talk is one act: their words, the turn and the answer said aloud. Anyone may send a
  -- command under an id like a Talk's, so what follows is a part of it only when it is the same player's.
  IF begun <> acted AND EXISTS (SELECT FROM clockgrove.undo_points p
      WHERE (p.tenant_id, p.timeline_id, p.principal_id, p.command_id) = (line.tenant_id, line.timeline_id, who, begun)
        AND p.persona_id IS NOT DISTINCT FROM persona) THEN
    RETURN NULL;
  END IF;
  sealed := coalesce(category = 'secret', said ~ '\["kind",\["string","game-(orders|choose|withdraw)"\]\]', false);
  INSERT INTO clockgrove.undo_points (tenant_id, world_id, timeline_id, principal_id, persona_id, command_id, entry, secret, xid, seen)
    VALUES (line.tenant_id, line.world_id, line.timeline_id, who, persona, acted,
      coalesce(category = 'entry', said ~ '\["type",\["string","visitor\.(join|leave)"\]\]', false),
      sealed, pg_current_xact_id(), pg_current_snapshot());
  -- A secret submission must never trigger trimming, even before its event exists.
  IF sealed THEN RETURN NULL; END IF;
  -- While pinned, another act cannot advance the trim boundary. Avoid scanning the pinned history.
  IF EXISTS (SELECT FROM clockgrove.undo_points p WHERE (p.tenant_id, p.timeline_id) = (line.tenant_id, line.timeline_id) AND p.saved)
    THEN RETURN NULL; END IF;
  SELECT count(*) INTO acts FROM clockgrove.undo_points p WHERE (p.tenant_id, p.timeline_id) = (line.tenant_id, line.timeline_id) AND NOT p.entry AND NOT p.saved AND p.pending_round IS NULL;
  -- A hundred acts back, twice what issue 2172 asks for; trimmed a few at a time.
  IF acts = 1 OR acts > 110 THEN PERFORM clockgrove.trim_undo(line.tenant_id, line.timeline_id, 100); END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.mark_undo_point() FROM PUBLIC;
CREATE TRIGGER authority_decisions_undo_point AFTER INSERT ON clockgrove.authority_decisions
  FOR EACH ROW EXECUTE FUNCTION clockgrove.mark_undo_point();
CREATE TRIGGER conversation_turn_fibers_undo_point AFTER INSERT ON clockgrove.conversation_turn_fibers
  FOR EACH ROW EXECUTE FUNCTION clockgrove.mark_undo_point();

-- append_command writes the decision first. A place batch writes both rows in
-- one statement, so either AFTER trigger can run first. Only the first match
-- claims the point, keeping its original pre-act snapshot.
CREATE FUNCTION clockgrove.link_undo_order() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  edit clockgrove.undo_points;
BEGIN
  UPDATE clockgrove.undo_points p
     SET pending_round = jsonb_build_array(e.partition_id, e.payload #> '{fact,gameId}', e.payload #> '{fact,round}')
    FROM clockgrove.journal_events e
   WHERE (p.tenant_id,p.timeline_id,p.command_id) = (NEW.tenant_id,NEW.timeline_id,NEW.command_id)
     AND p.secret AND NOT p.entry AND p.pending_round IS NULL
     AND (e.tenant_id,e.timeline_id,e.command_id) = (p.tenant_id,p.timeline_id,p.command_id)
     AND e.event_type = 'visitor.commons' AND e.payload #>> '{fact,action}' = 'game-orders'
  RETURNING p.* INTO edit;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- Preserve the snapshot of an outstanding question, but never offer it again.
  UPDATE clockgrove.undo_points p SET entry = true
    FROM clockgrove.undo_requests r
   WHERE (p.tenant_id,p.timeline_id,p.principal_id,p.pending_round) =
         (edit.tenant_id,edit.timeline_id,edit.principal_id,edit.pending_round)
     AND p.point_id < edit.point_id
     AND (r.tenant_id,r.timeline_id,r.point_id) = (p.tenant_id,p.timeline_id,p.point_id);
  DELETE FROM clockgrove.undo_points p
   WHERE (p.tenant_id,p.timeline_id,p.principal_id,p.pending_round) =
         (edit.tenant_id,edit.timeline_id,edit.principal_id,edit.pending_round)
     AND p.point_id < edit.point_id AND NOT p.entry;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.link_undo_order() FROM PUBLIC;
CREATE TRIGGER points_link_undo_order AFTER INSERT ON clockgrove.undo_points
  FOR EACH ROW WHEN (NEW.secret AND NOT NEW.entry) EXECUTE FUNCTION clockgrove.link_undo_order();
CREATE TRIGGER events_link_undo_order AFTER INSERT ON clockgrove.journal_events
  FOR EACH ROW WHEN (NEW.event_type = 'visitor.commons' AND NEW.payload #>> '{fact,action}' = 'game-orders')
  EXECUTE FUNCTION clockgrove.link_undo_order();

-- The last edit of each seat counts toward history retention only once the round closes.
CREATE FUNCTION clockgrove.close_undo_round() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  UPDATE clockgrove.undo_points p SET pending_round = NULL
    WHERE (p.tenant_id,p.timeline_id) = (NEW.tenant_id,NEW.timeline_id)
      AND pending_round = jsonb_build_array(NEW.partition_id, NEW.payload #> '{fact,gameId}', NEW.payload #> '{fact,round}');
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.close_undo_round() FROM PUBLIC;
CREATE TRIGGER events_close_undo_round AFTER INSERT ON clockgrove.journal_events
  FOR EACH ROW WHEN (NEW.event_type = 'visitor.commons' AND NEW.payload #>> '{fact,action}' = 'game-closed')
  EXECUTE FUNCTION clockgrove.close_undo_round();

-- Settling a sealed round does what each player had ordered as an act of their own, by the world's command. So
-- whoever had given something must agree before the round goes back. A player never learns who that was.
CREATE FUNCTION clockgrove.mark_settled_orders() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  IF NOT jsonb_path_exists(NEW.payload, '$.told.outcomes[*] ? (@.result != "none")')
    OR NOT EXISTS (SELECT FROM clockgrove.undo_lines l WHERE (l.tenant_id, l.timeline_id) = (NEW.tenant_id, NEW.timeline_id)) THEN
    RETURN NULL;
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('undo/' || NEW.tenant_id || '/' || NEW.timeline_id, 2172));
  INSERT INTO clockgrove.undo_points (tenant_id, world_id, timeline_id, principal_id, persona_id, command_id, entry, secret, xid, seen)
    VALUES (NEW.tenant_id, NEW.world_id, NEW.timeline_id, NEW.payload #>> '{told,principalId}', NEW.payload #>> '{told,personaId}',
      NEW.command_id, true, true, pg_current_xact_id(), pg_current_snapshot());
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.mark_settled_orders() FROM PUBLIC;
CREATE TRIGGER events_settled_orders_undo_point AFTER INSERT ON clockgrove.journal_events
  FOR EACH ROW WHEN (NEW.event_type = 'visitor.holding' AND NEW.payload ->> 'action' = 'round-told') EXECUTE FUNCTION clockgrove.mark_settled_orders();

-- An act that was refused changed nothing, so there is nothing of it to take back.
CREATE FUNCTION clockgrove.drop_undo_point() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  DELETE FROM clockgrove.undo_points p WHERE (p.tenant_id, p.timeline_id, p.command_id) = (NEW.tenant_id, NEW.target_address ->> 'timelineId', NEW.command_id);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.drop_undo_point() FROM PUBLIC;
CREATE TRIGGER command_receipts_undo_point AFTER UPDATE ON clockgrove.command_receipts
  FOR EACH ROW WHEN (NEW.status = 'rejected') EXECUTE FUNCTION clockgrove.drop_undo_point();

-- Erased words never come back: undo ends at what a deletion of media wrote, from the moment the world is
-- to erase the file until the thing is out of the world.
CREATE FUNCTION clockgrove.end_undo() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  gone text;
BEGIN
  -- Media erasure applies across the world. A death belongs only to its event timeline.
  FOR gone IN SELECT l.timeline_id FROM clockgrove.undo_lines l
      WHERE (l.tenant_id, l.world_id) = (NEW.tenant_id, NEW.world_id) ORDER BY l.timeline_id LOOP
    IF TG_ARGV[0] = 'timeline' THEN
      CONTINUE WHEN gone IS DISTINCT FROM NEW.timeline_id;
    END IF;
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('undo/' || NEW.tenant_id || '/' || gone, 2172));
    PERFORM clockgrove.trim_undo(NEW.tenant_id, gone, 0);
  END LOOP;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.end_undo() FROM PUBLIC;
-- Deferred, so that it follows everything the deletion wrote.
CREATE CONSTRAINT TRIGGER media_gone_ends_undo AFTER INSERT ON clockgrove.media_gone
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION clockgrove.end_undo();
CREATE CONSTRAINT TRIGGER media_items_end_undo AFTER UPDATE ON clockgrove.media_items
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.state = 'erased') EXECUTE FUNCTION clockgrove.end_undo();
CREATE CONSTRAINT TRIGGER media_forgettings_end_undo AFTER INSERT OR UPDATE ON clockgrove.media_forgettings
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION clockgrove.end_undo();
CREATE CONSTRAINT TRIGGER final_death_ends_undo AFTER INSERT ON clockgrove.journal_events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.event_type = 'visitor.care' AND NEW.payload @> '{"action":{"kind":"fatal"},"finalDeath":true}'::jsonb)
  EXECUTE FUNCTION clockgrove.end_undo('timeline');
CREATE CONSTRAINT TRIGGER irreversible_use_ends_undo AFTER INSERT ON clockgrove.journal_events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.event_type = 'visitor.use' AND NEW.payload @> '{"confirmed":true,"irreversible":true}'::jsonb)
  EXECUTE FUNCTION clockgrove.end_undo('timeline');
CREATE CONSTRAINT TRIGGER media_withdrawn_ends_undo AFTER INSERT ON clockgrove.journal_events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.event_type = 'visitor.withdrawn') EXECUTE FUNCTION clockgrove.end_undo();

-- What was set aside of a forgotten thing goes with it: what was written on it, what characters perceived
-- of it and drew from that, however far, and each line its runs added to a document. All else set aside stays.
CREATE FUNCTION clockgrove.forget_taken_back() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  about text[];
BEGIN
  IF NOT EXISTS (SELECT FROM clockgrove.taken_back_rows r WHERE (r.tenant_id, r.world_id) = (NEW.tenant_id, NEW.world_id)) THEN
    RETURN NULL;
  END IF;
  WITH RECURSIVE cited(event_id) AS (
    SELECT e.event_id FROM clockgrove.journal_events e
     WHERE e.tenant_id = NEW.tenant_id AND e.world_id = NEW.world_id AND e.event_type LIKE 'visitor.%'
       AND clockgrove.event_names_thing(e.payload, NEW.object_id)
    UNION SELECT own.event_id FROM clockgrove.cognitive_record own
     WHERE own.tenant_id = NEW.tenant_id AND own.world_id = NEW.world_id
       AND (own.payload -> 'participants' ? NEW.object_id OR own.payload #>> '{perceived,targetId}' = NEW.object_id)
    UNION SELECT own.event_id FROM cited JOIN clockgrove.cognitive_record own
      ON own.tenant_id = NEW.tenant_id AND own.world_id = NEW.world_id
     AND (own.payload ->> 'sourceEventId' = cited.event_id
       OR own.payload #> '{provenance,sources}' @> jsonb_build_array(jsonb_build_object('id', cited.event_id)))
  ) SELECT coalesce(array_agg(cited.event_id), '{}') INTO about FROM cited;
  -- An undo that ended since the runs' lines were taken out of the documents may have set some aside unread.
  PERFORM clockgrove.scrub_run_documents(NEW.tenant_id, ARRAY(SELECT f.run_id FROM clockgrove.media_forgotten_runs f
    WHERE (f.tenant_id, f.world_id, f.object_id) = (NEW.tenant_id, NEW.world_id, NEW.object_id)));
  DELETE FROM clockgrove.taken_back_rows r WHERE (r.tenant_id, r.world_id) = (NEW.tenant_id, NEW.world_id) AND CASE r.store
    WHEN 'media_writings' THEN r.held ->> 'object_id' = NEW.object_id
    WHEN 'cognitive_events' THEN r.held ->> 'event_id' = ANY (about)
    -- These hold what they were made from, by its id.
    WHEN 'consolidation_jobs' THEN EXISTS (SELECT FROM (SELECT NEW.object_id UNION ALL SELECT unnest(about)
        UNION ALL SELECT coalesce(own.payload ->> 'beliefId', own.payload ->> 'episodeId') FROM clockgrove.cognitive_record own
         WHERE own.tenant_id = NEW.tenant_id AND own.world_id = NEW.world_id AND own.event_id = ANY (about)) AS named(id)
      WHERE r.held::text LIKE '%' || to_jsonb(named.id)::text || '%')
    WHEN 'rule_firings' THEN EXISTS (SELECT FROM (SELECT NEW.object_id UNION ALL SELECT unnest(about)) AS named(id)
      WHERE r.held::text LIKE '%' || named.id || '%')
    ELSE false END;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.forget_taken_back() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER media_forgettings_forget_taken_back AFTER INSERT OR UPDATE ON clockgrove.media_forgettings
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION clockgrove.forget_taken_back();

-- What of `news` is still so: each kind of it but those whose event was taken back. A claim's warning is no
-- event, and is worked out again whenever it is told.
CREATE FUNCTION clockgrove.news_in_play(t text, tl text, news jsonb) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT coalesce(jsonb_object_agg(one.kind, one.told), '{}') FROM jsonb_each(news) AS one(kind, told)
   WHERE NOT EXISTS (SELECT FROM clockgrove.journal_events e JOIN clockgrove.taken_back gone USING (tenant_id, timeline_id, partition_id)
     WHERE (e.tenant_id, e.timeline_id, e.event_id) = (t, tl, one.told ->> 'eventId')
       AND e.partition_sequence > gone.after_sequence AND e.partition_sequence <= gone.through_sequence)
$$;
REVOKE ALL ON FUNCTION clockgrove.news_in_play(text,text,jsonb) FROM PUBLIC;

-- Lets go of news that waits to be told and was taken back. A signal no post of which is recorded as delivered
-- is unmade, so that it uses up nothing, and what else it told waits again; a delivered one stays, and is sent
-- to no other address when none of its news is left. Whoever loses news so is looked at again from their last act on,
-- or from what they were told since, for what is left may stand behind it. A sweep that was looking
-- meanwhile (30_news_signals.sql) keeps nothing of what it found.
CREATE FUNCTION clockgrove.reconcile_news(t text, w text, tl text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  place record;
  signal clockgrove.member_news_signals;
  left_over jsonb;
  waits jsonb;
  told_through bigint;
  lost boolean;
BEGIN
  FOR place IN SELECT p.principal_id, p.space_id, p.acted_at, p.waiting, s.partition_id FROM clockgrove.member_news_places p
      JOIN clockgrove.partition_states s USING (tenant_id, world_id, timeline_id, space_id)
     WHERE (p.tenant_id, p.world_id, p.timeline_id) = (t, w, tl) ORDER BY p.principal_id, p.space_id FOR UPDATE OF p LOOP
    waits := clockgrove.news_in_play(t, tl, place.waiting);
    lost := waits <> place.waiting;
    told_through := 0;
    FOR signal IN SELECT * FROM clockgrove.member_news_signals g WHERE (g.tenant_id, g.world_id, g.timeline_id, g.principal_id, g.space_id)
        = (t, w, tl, place.principal_id, place.space_id) AND g.decision ->> 'status' <> 'rejected' LOOP
      left_over := clockgrove.news_in_play(t, tl, signal.told);
      IF left_over <> signal.told AND signal.delivered_at IS NULL THEN
        lost := true;
        waits := left_over || waits;
        DELETE FROM clockgrove.member_news_signals g WHERE (g.tenant_id, g.world_id, g.timeline_id, g.principal_id, g.event_id)
          = (t, w, tl, place.principal_id, signal.event_id);
        left_over := '{}';
      ELSE
        told_through := greatest(told_through, (SELECT max(e.partition_sequence) FROM jsonb_each(signal.told) AS one(kind, told)
          JOIN clockgrove.journal_events e ON (e.tenant_id, e.event_id) = (t, one.told ->> 'eventId')
         WHERE (e.timeline_id, e.partition_id) = (tl, place.partition_id)));
      END IF;
      IF left_over = '{}' THEN
        UPDATE clockgrove.member_news_addresses a SET signal_id = NULL, attempt_at = NULL, attempts = 0
         WHERE (a.tenant_id, a.world_id, a.timeline_id, a.principal_id, a.space_id, a.signal_id)
           = (t, w, tl, place.principal_id, place.space_id, signal.event_id);
      END IF;
    END LOOP;
    UPDATE clockgrove.member_news_places p SET leased_until = NULL, waiting = waits,
        looked_through = CASE WHEN lost THEN least(p.looked_through, greatest(told_through, (SELECT max(e.partition_sequence)
          FROM clockgrove.events e WHERE (e.tenant_id, e.timeline_id, e.partition_id) = (t, tl, place.partition_id)
           AND e.recorded_at <= place.acted_at), 0)) ELSE p.looked_through END
     WHERE (p.tenant_id, p.world_id, p.timeline_id, p.principal_id, p.space_id) = (t, w, tl, place.principal_id, place.space_id);
  END LOOP;
  -- Where nothing is registered any more, as when the last address was gone, nobody is left to tell the rest.
  DELETE FROM clockgrove.member_news_signals g WHERE (g.tenant_id, g.world_id, g.timeline_id) = (t, w, tl)
    AND g.decision ->> 'status' <> 'rejected' AND g.delivered_at IS NULL AND clockgrove.news_in_play(t, tl, g.told) <> g.told
    AND NOT EXISTS (SELECT FROM clockgrove.member_news_places p WHERE (p.tenant_id, p.world_id, p.timeline_id, p.principal_id, p.space_id)
      = (g.tenant_id, g.world_id, g.timeline_id, g.principal_id, g.space_id));
END $$;
REVOKE ALL ON FUNCTION clockgrove.reconcile_news(text,text,text) FROM PUBLIC;

-- What the engine spent and sent in a world since a moment, which no undo gets back: calls to a model, those
-- under way too, and what went outside the world: what characters began to do there, whenever it was asked for,
-- and news delivered to a player's storyteller, which stays counted. A reply is told in the world, and is not that.
CREATE FUNCTION clockgrove.spent_since(t text, w text, tl text, since timestamptz) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT jsonb_build_object(
    'modelCalls', (SELECT coalesce(sum(coalesce((u.quantities ->> 'calls')::bigint, 1)), 0) FROM clockgrove.usage_events u
        WHERE (u.tenant_id, u.world_id, u.timeline_id) = (t, w, tl) AND u.category = 'model_call' AND u.occurred_at >= since)
      + (SELECT coalesce(sum(r.calls), 0) FROM clockgrove.usage_reservations r
        WHERE (r.tenant_id, r.world_id, r.timeline_id) = (t, w, tl) AND r.category = 'model_call' AND r.expires_at > statement_timestamp()),
    'sent', (SELECT count(*) FROM clockgrove.effect_attempts a WHERE (a.tenant_id, a.world_id, a.timeline_id) = (t, w, tl)
        AND a.started_at >= since)
      + (SELECT count(*) FROM clockgrove.member_news_signals g WHERE (g.tenant_id, g.world_id, g.timeline_id) = (t, w, tl)
        AND g.delivered_at >= since))
$$;
REVOKE ALL ON FUNCTION clockgrove.spent_since(text,text,text,timestamptz) FROM PUBLIC;

-- Whether anyone may come in: then time that runs on its own is everyone's, and nobody takes it back.
CREATE FUNCTION clockgrove.undo_is_everyones(t text, tl text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT FROM clockgrove.undo_lines l JOIN clockgrove_birth.kept_worlds k USING (tenant_id, world_id)
   WHERE (l.tenant_id, l.timeline_id) = (t, tl) AND NOT l.branch AND k.entry = 'anyone')
$$;
REVOKE ALL ON FUNCTION clockgrove.undo_is_everyones(text,text) FROM PUBLIC;

-- Whether the caller has an act to take back in this world now: `take_back` then does it, or asks whoever
-- has acted since. It answers a member about themselves alone, and is false for anyone else.
CREATE FUNCTION clockgrove.may_undo(w text, tl text, running boolean) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT FROM clockgrove.world_memberships m
     WHERE (m.tenant_id, m.world_id, m.principal_id) = (clockgrove.runtime_tenant_id(), w, clockgrove.runtime_principal_id())
       AND clockgrove.membership_in_force(m) AND (m.timeline_id = tl OR
         clockgrove.physical_branch_member(m.tenant_id, w, tl, m.space_id, m.principal_id) IS NOT NULL))
     AND NOT (running AND clockgrove.undo_is_everyones(clockgrove.runtime_tenant_id(), tl))
     AND EXISTS (SELECT FROM clockgrove.undo_points p
        WHERE (p.tenant_id, p.world_id, p.timeline_id, p.principal_id) = (clockgrove.runtime_tenant_id(), w, tl, clockgrove.runtime_principal_id())
          AND NOT p.entry AND NOT p.saved)
$$;
REVOKE ALL ON FUNCTION clockgrove.may_undo(text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.may_undo(text,text,boolean) TO clockgrove_runtime;

-- A firing that waits again though its command was decided after the point: that receipt is of the line left
-- behind. The firing is set aside with it, and waits under an id of its own, so that its command runs anew. One
-- whose command was decided before the point keeps its receipt, and is settled from it.
CREATE FUNCTION clockgrove.renew_firings(t text, tl text, since timestamptz, went bigint) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  firing clockgrove.rule_firings;
  was jsonb;
  anew text;
  bounds timestamptz[];
  n integer;
  rewind_from timestamptz := since;
BEGIN
  -- Eventless decisions follow waiting acts. A deeper rewind subsumes any later intervals.
  SELECT l.out_of_play INTO bounds FROM clockgrove.undo_lines l
    WHERE (l.tenant_id, l.timeline_id) = (t, tl);
  n := cardinality(bounds);
  WHILE n > 0 AND bounds[n] >= rewind_from LOOP
    rewind_from := least(rewind_from, bounds[n - 1]);
    n := n - 2;
  END LOOP;
  UPDATE clockgrove.undo_lines l
    SET out_of_play = ARRAY(SELECT bounds[i] FROM generate_series(1, n) AS kept(i) ORDER BY i)
                      || ARRAY[rewind_from, statement_timestamp()]
    WHERE (l.tenant_id, l.timeline_id) = (t, tl);

  FOR firing IN SELECT f.* FROM clockgrove.rule_firings f JOIN clockgrove.command_receipts r ON (r.tenant_id, r.command_id) = (f.tenant_id, f.command_id)
     WHERE (f.tenant_id, f.timeline_id, f.disposition) = (t, tl, 'pending')
       AND CASE WHEN r.status = 'committed' AND r.canonical_event_ids <> '{}' THEN EXISTS (
           SELECT FROM clockgrove.journal_events e JOIN clockgrove.taken_back gone USING (tenant_id, timeline_id, partition_id)
            WHERE (e.tenant_id, e.timeline_id, e.command_id) = (t, tl, f.command_id)
              AND e.partition_sequence > gone.after_sequence AND e.partition_sequence <= gone.through_sequence)
         -- One that changed nothing left no event to go by.
         ELSE r.status IN ('committed', 'rejected') AND r.committed_at >= since END LOOP
    was := to_jsonb(firing);
    anew := encode(sha256(convert_to(firing.firing_id || '/line/' || went, 'UTF8')), 'hex');
    DELETE FROM clockgrove.rule_firings f WHERE (f.tenant_id, f.firing_id) = (t, firing.firing_id);
    INSERT INTO clockgrove.taken_back_rows (tenant_id, world_id, timeline_id, store, held, line)
      VALUES (t, firing.world_id, tl, 'rule_firings', was, went - 1);
    -- An undo to an earlier point finds the firing as it was.
    INSERT INTO clockgrove.undo_images (tenant_id, timeline_id, store, row_key, was)
      VALUES (t, tl, 'rule_firings', jsonb_build_object('tenant_id', t, 'firing_id', firing.firing_id), was),
             (t, tl, 'rule_firings', jsonb_build_object('tenant_id', t, 'firing_id', 'rule-firing:' || anew), NULL);
    -- Restoration skips fork triggers, but renewal creates a key absent at earlier points.
    INSERT INTO clockgrove.fork_row_changes (tenant_id, timeline_id, partition_id, collection, store, row_key, was)
      VALUES (t, tl, '', '', 'rule_firings', jsonb_build_array(firing.firing_id)::text,
                jsonb_build_object('firing_id', firing.firing_id, 'partition_id', firing.partition_id,
                                   'disposition', firing.disposition)),
             (t, tl, '', '', 'rule_firings', jsonb_build_array('rule-firing:' || anew)::text, NULL);
    firing.firing_id := 'rule-firing:' || anew;
    firing.command_id := 'trusted:rule:' || anew;
    INSERT INTO clockgrove.rule_firings SELECT firing.*;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION clockgrove.renew_firings(text,text,timestamptz,bigint) FROM PUBLIC;

-- Restores the world of the open command to just before its caller's last act, or says why not:
-- A player may have acted under several names. Prefer the name in the room of the reply.
CREATE FUNCTION clockgrove.undo_persona(t text, w text, tl text, room text, player text, fallback text)
RETURNS text LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
  SELECT coalesce((SELECT m.persona_id FROM clockgrove.world_memberships m
    WHERE (m.tenant_id, m.world_id, m.timeline_id, m.space_id, m.principal_id) = (t, w, tl, room, player)
      AND clockgrove.membership_in_force(m)
      AND EXISTS (SELECT FROM clockgrove.world_memberships caller
        WHERE (caller.tenant_id, caller.world_id, caller.timeline_id, caller.space_id, caller.principal_id)
          = (t, w, tl, room, clockgrove.runtime_principal_id()) AND clockgrove.membership_in_force(caller))), fallback)
$$;
REVOKE ALL ON FUNCTION clockgrove.undo_persona(text,text,text,text,text,text) FROM PUBLIC;

-- physical_branch_member is caller-only. A ballot needs every human who
-- still holds the same command membership captured at the cut.
CREATE FUNCTION clockgrove.undo_members(t text, tl text)
RETURNS TABLE(tenant_id text, world_id text, timeline_id text, space_id text,
              principal_id text, membership_id text, persona_id text)
LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
  SELECT m.tenant_id, m.world_id, tl, m.space_id, m.principal_id, m.membership_id, m.persona_id
    FROM clockgrove.timelines l
    LEFT JOIN clockgrove.fork_manifests f ON (f.tenant_id,f.branch_timeline_id) = (l.tenant_id,l.timeline_id)
    JOIN clockgrove.world_memberships m ON (m.tenant_id,m.world_id,m.timeline_id) =
      (l.tenant_id,l.world_id,coalesce(f.parent_timeline_id,tl))
    CROSS JOIN LATERAL (SELECT f.physical_members #> ARRAY[m.space_id,m.principal_id] AS facts,
      clockgrove.branch_membership_revoked(t,m.world_id,tl,m.space_id,m.principal_id) AS revoked) pinned
   WHERE (l.tenant_id,l.timeline_id) = (t,tl) AND l.retired_at IS NULL
     AND 'world-member' = ANY(m.roles) AND 'runtime:world-command' = ANY(m.grants)
     AND NOT ('actor' = ANY(m.roles)) AND clockgrove.membership_in_force(m)
     AND (l.parent_timeline_id IS NULL OR (
       facts->>'membership' = m.membership_id AND facts->>'persona' = m.persona_id
       AND facts->'roles' ? 'world-member' AND facts->'grants' ? 'runtime:world-command'
       AND m.privacy_ceiling->'allowedCategories' ? 'public_scene'
       AND NOT pinned.revoked))
$$;
REVOKE ALL ON FUNCTION clockgrove.undo_members(text,text) FROM PUBLIC;

-- The same electorate before the first order and after the last edit. Only human
-- members can answer. The document holds canonical nodes, as in expire_idle_worlds.
CREATE FUNCTION clockgrove.undo_seats(t text, tl text) RETURNS TABLE(player text)
LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
  SELECT DISTINCT member.principal_id FROM clockgrove.undo_members(t,tl) member
  JOIN clockgrove.partition_states s ON (s.tenant_id,s.timeline_id) = (t,tl)
   WHERE jsonb_path_exists(s.document,
      'strict $[1][*] ? (@[0] == "header")[1][1][*]
        ? (@[0] == "state")[1][1][*]
        ? (@[0] == "games")[1][1][*]
        ? (@[0] == "open")[1][1][*][1][*] ? (@[0] == "turn")[1][1]
        ? (exists (@[*] ? (@[0] == "waits")))[*]
        ? (@[0] == "seats")[1][1][*][1][*] ? (@[0] == "principalId")[1][1] ? (@ == $who)',
       jsonb_build_object('who', member.principal_id), true)
$$;
REVOKE ALL ON FUNCTION clockgrove.undo_seats(text,text) FROM PUBLIC;

-- A return also waits for friends who were already here and have done nothing since the save.
-- Both the question and the final vote use the same electorate.
CREATE FUNCTION clockgrove.undo_waiting(origin clockgrove.undo_points, agreed jsonb)
RETURNS TABLE(player text, persona text) LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
  SELECT principal_id, min(persona_id) FROM (
    SELECT p.principal_id, CASE WHEN NOT p.secret THEN p.persona_id END AS persona_id
      FROM clockgrove.undo_points p
     WHERE (p.tenant_id, p.timeline_id) = (origin.tenant_id, origin.timeline_id) AND p.point_id >= origin.point_id
       AND p.point_id > coalesce((agreed ->> p.principal_id)::bigint, 0)
       -- An agreement covers edits to pending orders. Settlement (entry) needs a fresh yes.
       AND NOT (p.secret AND NOT p.entry AND agreed ? p.principal_id)
       -- Whoever left for good has no more say in what they did before.
       AND NOT EXISTS (SELECT FROM clockgrove.journal_events gone
         WHERE (gone.tenant_id, gone.timeline_id, gone.principal_id) = (p.tenant_id, p.timeline_id, p.principal_id)
           AND gone.event_type IN ('VisitorTransition', 'visitor.ended') AND gone.payload ? 'forGood'
           AND gone.transaction_id >= p.xid)
    UNION ALL
    SELECT seat.player, NULL FROM clockgrove.undo_seats(origin.tenant_id, origin.timeline_id) seat
      WHERE NOT (agreed ? seat.player)
    UNION ALL
    SELECT m.principal_id, m.persona_id FROM (
      SELECT * FROM clockgrove.undo_members(origin.tenant_id, origin.timeline_id) m
       WHERE origin.saved AND NOT (agreed ? m.principal_id)
    ) m
     -- As in player_worlds, leaving keeps membership but ends play. A later leave
     -- still needs consent through the undo_points branch above.
     WHERE EXISTS (
       SELECT FROM clockgrove.timeline_partitions h
       JOIN clockgrove.partition_state_rows b USING (tenant_id,timeline_id,partition_id)
       WHERE (h.tenant_id,h.world_id,h.timeline_id,h.space_id) = (m.tenant_id,m.world_id,m.timeline_id,m.space_id)
         AND b.collection='visitor'
         AND CASE WHEN b.collection='visitor' THEN b.row_key::jsonb END
           = jsonb_build_array(m.principal_id,m.membership_id,m.persona_id)
         AND EXISTS (SELECT FROM jsonb_array_elements(b.value->1) field
           WHERE (field->>0='spaceId' AND field->1->>0='string') OR field->>0='steppedOut')
     )
  ) voters GROUP BY principal_id
$$;
REVOKE ALL ON FUNCTION clockgrove.undo_waiting(clockgrove.undo_points,jsonb) FROM PUBLIC;

-- `refused` is a code, and `waiting` names the players who have yet to agree, but for any who only gave
-- orders in secret. The caller then writes the undo as an event. `p_action` is the act's: undo, undo-agree or undo-decline; `p_running`, whether
-- time runs on its own.
CREATE FUNCTION clockgrove.take_back(p_action jsonb, p_running boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  t text := clockgrove.runtime_tenant_id();
  who text := clockgrove.runtime_principal_id();
  opened jsonb := nullif(current_setting('app.journal_command', true), '')::jsonb;
  tl text := opened ->> 'timelineId';
  part text := opened #>> '{route,partitionId}';
  line clockgrove.undo_lines;
  asked clockgrove.undo_requests;
  point clockgrove.undo_points;
  latest bigint;
  waiting jsonb;
  taken jsonb;
  held record;
  named text;
  made text;
  target text;
  setting text;
  matching text;
  facts jsonb := '{}';
  room text := coalesce(p_action ->> 'memberRoom', opened #>> '{route,spaceId}');
  -- What each changed row held at the point. No temporary table: a caller could have made one of its name, whose
  -- triggers would run as the schema's owner.
  firsts clockgrove.undo_images[];
  changed clockgrove.undo_images[];
  -- The conversations where a turn that is taken back is still being answered.
  answering text[];
  went bigint;
  state clockgrove.partition_states;
BEGIN
  IF t IS NULL OR who IS NULL OR opened ->> 'tenantId' IS DISTINCT FROM t THEN
    RAISE EXCEPTION 'no journal command is open for this request' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('undo/' || t || '/' || tl, 2172));
  SELECT * INTO line FROM clockgrove.undo_lines l WHERE (l.tenant_id, l.timeline_id) = (t, tl);
  IF NOT FOUND THEN RETURN '{"refused": "not-private"}'; END IF;
  IF p_running AND clockgrove.undo_is_everyones(t, tl) THEN RETURN '{"refused": "world-goes-on"}'; END IF;
  SELECT * INTO asked FROM clockgrove.undo_requests r WHERE (r.tenant_id, r.timeline_id) = (t, tl);
  SELECT max(p.point_id) INTO latest FROM clockgrove.undo_points p WHERE (p.tenant_id, p.timeline_id) = (t, tl);
  IF p_action ->> 'kind' IN ('undo-save', 'undo-replace') THEN
    SELECT * INTO point FROM clockgrove.undo_points p
      WHERE (p.tenant_id, p.timeline_id, p.principal_id) = (t, tl, who) AND p.saved;
    IF p_action ->> 'kind' = 'undo-replace' THEN
      IF point.replace_id IS NULL OR point.replace_id IS DISTINCT FROM p_action ->> 'undoId' THEN
        RETURN '{"refused": "no-such-replacement"}';
      END IF;
      DELETE FROM clockgrove.undo_requests r WHERE (r.tenant_id, r.timeline_id, r.point_id) = (t, tl, point.point_id);
      DELETE FROM clockgrove.undo_points p WHERE (p.tenant_id, p.timeline_id, p.point_id) = (t, tl, point.point_id);
    ELSIF point.saved THEN
      UPDATE clockgrove.undo_points p SET replace_id = opened ->> 'commandId'
        WHERE (p.tenant_id, p.timeline_id, p.point_id) = (t, tl, point.point_id);
      RETURN jsonb_build_object('refused', 'replace-saved-point', 'undoId', opened ->> 'commandId');
    END IF;
    INSERT INTO clockgrove.undo_points (tenant_id, world_id, timeline_id, principal_id, persona_id, command_id, entry, saved, xid, seen)
      VALUES (t, line.world_id, tl, who, clockgrove.undo_persona(t, line.world_id, tl, room, who, NULL),
        opened ->> 'commandId', false, true, pg_current_xact_id(), pg_current_snapshot());
    RETURN '{"saved": true}';
  END IF;
  IF p_action ->> 'kind' IN ('undo', 'undo-return') THEN
    SELECT * INTO point FROM clockgrove.undo_points p
     WHERE (p.tenant_id, p.timeline_id, p.principal_id) = (t, tl, who) AND NOT p.entry
       AND p.saved = (p_action ->> 'kind' = 'undo-return') ORDER BY p.point_id DESC LIMIT 1;
    IF NOT FOUND THEN
      IF p_action ->> 'kind' = 'undo-return' THEN RETURN '{"refused": "no-saved-point"}'; END IF;
      RETURN '{"refused": "nothing-to-undo"}';
    END IF;
    IF asked.point_id IS DISTINCT FROM point.point_id THEN
      asked := ROW(t, line.world_id, tl, opened ->> 'commandId', point.point_id,
        CASE WHEN NOT point.secret AND NOT EXISTS (
          SELECT FROM clockgrove.undo_seats(t,tl) seat WHERE seat.player = who)
          THEN coalesce(point.persona_id, who) END, '{}'::jsonb);
    END IF;
  ELSE
    SELECT * INTO point FROM clockgrove.undo_points p WHERE (p.tenant_id, p.timeline_id, p.point_id) = (t, tl, asked.point_id);
    IF NOT FOUND OR asked.request_id IS DISTINCT FROM p_action ->> 'undoId' THEN RETURN '{"refused": "no-such-undo"}'; END IF;
    IF p_action ->> 'kind' = 'undo-decline' THEN
      DELETE FROM clockgrove.undo_requests r WHERE (r.tenant_id, r.timeline_id) = (t, tl);
      RETURN '{"refused": "undo-declined"}';
    END IF;
  END IF;
  -- A yes covers what had been done when it was said: whoever has acted since must say it again.
  asked.agreed := asked.agreed || jsonb_build_object(who, latest);
  -- One who has only given orders in secret is waited for, and not named.
  SELECT CASE WHEN count(*) > 0 THEN coalesce(jsonb_agg(clockgrove.undo_persona(t, line.world_id, tl, room,
      player, persona) ORDER BY player) FILTER (WHERE persona IS NOT NULL), '[]') END INTO waiting
    FROM clockgrove.undo_waiting(point, asked.agreed);
  IF waiting IS NOT NULL THEN
    INSERT INTO clockgrove.undo_requests SELECT asked.*
      ON CONFLICT (tenant_id, timeline_id) DO UPDATE SET request_id = EXCLUDED.request_id,
        point_id = EXCLUDED.point_id, asked_by = EXCLUDED.asked_by, agreed = EXCLUDED.agreed;
    RETURN jsonb_build_object('refused', 'agreement-needed', 'waiting', waiting, 'undoId', asked.request_id);
  END IF;
  SELECT jsonb_build_object('acts', coalesce(sum(acts), 0), 'players', coalesce(jsonb_agg(clockgrove.undo_persona(
      t, line.world_id, tl, room, player, persona) ORDER BY player) FILTER (WHERE persona IS NOT NULL), '[]')) INTO taken
    FROM (SELECT p.principal_id AS player, count(*) FILTER (WHERE NOT p.secret) AS acts, min(p.persona_id) FILTER (WHERE NOT p.secret) AS persona
      FROM clockgrove.undo_points p WHERE (p.tenant_id, p.timeline_id) = (t, tl)
       AND p.point_id >= point.point_id AND NOT p.entry AND NOT p.saved GROUP BY p.principal_id) players;
  PERFORM set_config('app.taking_back', pg_current_xact_id()::text, true);
  PERFORM 1 FROM clockgrove.timeline_partitions h WHERE (h.tenant_id, h.timeline_id) = (t, tl) ORDER BY h.partition_id FOR UPDATE;

  -- The first image after the point is what each row held at it.
  firsts := ARRAY(SELECT DISTINCT ON (i.store, i.row_key) i FROM clockgrove.undo_images i
   WHERE (i.tenant_id, i.timeline_id) = (t, tl) AND (i.xid = point.xid OR NOT pg_visible_in_snapshot(i.xid, point.seen))
   ORDER BY i.store, i.row_key, i.image_id);

  -- What the journal gained since goes out of play, with the stretches it holds already.
  FOR held IN SELECT e.partition_id, min(e.partition_sequence) - 1 AS after, h.head_sequence AS through
      FROM clockgrove.journal_events e JOIN clockgrove.timeline_partitions h USING (tenant_id, timeline_id, partition_id)
     WHERE e.tenant_id = t AND e.world_id = line.world_id AND e.timeline_id = tl
       AND e.transaction_id >= pg_snapshot_xmin(point.seen)
       AND (e.transaction_id = point.xid OR NOT pg_visible_in_snapshot(e.transaction_id, point.seen))
     GROUP BY e.partition_id, h.head_sequence LOOP
    -- Game ids are local. A previous undo in a sibling place recorded its kept points with its clock.
    facts := facts || jsonb_build_object(held.partition_id, (SELECT coalesce(jsonb_agg(e.payload -> 'fact'
      ORDER BY e.partition_sequence), '[]') FROM clockgrove.events e
      WHERE (e.tenant_id, e.timeline_id, e.partition_id) = (t, tl, held.partition_id) AND e.partition_sequence > held.after
        AND e.event_type IN ('visitor.commons', 'ClockPolicyChanged')
        AND e.payload #>> '{fact,action}' IN ('game-start', 'game-points', 'game-orders', 'game-closed', 'undone')));
    -- Reopen any surviving targets whose closing event goes back with this undo.
    IF (facts -> held.partition_id) @> '[{"action":"game-closed"}]' THEN
      UPDATE clockgrove.undo_points p
         SET pending_round = jsonb_build_array(held.partition_id, e.payload #> '{fact,gameId}', e.payload #> '{fact,round}')
        FROM clockgrove.journal_events e
       WHERE (p.tenant_id,p.timeline_id) = (t,tl) AND p.secret AND NOT p.entry AND p.point_id < point.point_id
         AND (e.tenant_id,e.command_id,e.partition_id) = (t,p.command_id,held.partition_id)
         AND e.event_type = 'visitor.commons' AND e.payload #>> '{fact,action}' = 'game-orders'
         AND (facts -> held.partition_id) @> jsonb_build_array(jsonb_build_object(
           'action','game-closed','gameId',e.payload #> '{fact,gameId}','round',e.payload #> '{fact,round}'));
    END IF;
    WITH joined AS (DELETE FROM clockgrove.taken_back b WHERE (b.tenant_id, b.timeline_id, b.partition_id) = (t, tl, held.partition_id)
      AND b.through_sequence >= held.after
      AND (NOT line.branch OR b.through_sequence > (SELECT s.fork_head_sequence FROM clockgrove.partition_states s
        WHERE (s.tenant_id,s.timeline_id,s.partition_id) = (t,tl,held.partition_id))) RETURNING b.after_sequence)
    INSERT INTO clockgrove.taken_back SELECT t, line.world_id, tl, held.partition_id,
      least(held.after, (SELECT min(after_sequence) FROM joined)), held.through;
    -- A snapshot that holds any of it is of the line left behind, and nothing waits to be told of it.
    DELETE FROM clockgrove.snapshots s WHERE (s.tenant_id, s.timeline_id, s.partition_id) = (t, tl, held.partition_id)
      AND s.covered_partition_sequence > held.after
      AND NOT EXISTS (SELECT FROM clockgrove.fork_manifests m
        WHERE (m.tenant_id, m.world_id, m.parent_timeline_id) = (t, line.world_id, tl)
          AND m.manifest->'baseSnapshots' @> jsonb_build_array(jsonb_build_object('snapshotId', s.snapshot_id)));
    UPDATE clockgrove.event_dispatches d SET status = 'delivered', settled_at = statement_timestamp()
      FROM clockgrove.journal_events e WHERE (e.tenant_id, e.event_id) = (d.tenant_id, d.event_id)
       AND (e.tenant_id, e.timeline_id, e.partition_id) = (t, tl, held.partition_id) AND e.partition_sequence > held.after
       AND d.status IN ('pending', 'leased');
  END LOOP;

  -- What another place answered since, though it was sent before, is on its way again.
  UPDATE clockgrove.event_dispatches d SET status = 'pending', lease_owner = NULL, settled_at = NULL,
      next_attempt_at = statement_timestamp(), consumed_at = NULL, consumed_principal_id = NULL
   WHERE d.tenant_id = t AND d.dispatch_id IN (SELECT sent.command_id || ':dispatch:world-reactions'
       FROM clockgrove.journal_events e JOIN clockgrove.taken_back gone USING (tenant_id, timeline_id, partition_id)
       JOIN clockgrove.events sent ON (sent.tenant_id, sent.event_id) = (e.tenant_id, e.causation_id)
      WHERE e.tenant_id = t AND e.world_id = line.world_id AND e.timeline_id = tl AND sent.partition_id <> e.partition_id
        AND e.transaction_id >= pg_snapshot_xmin(point.seen)
        AND (e.transaction_id = point.xid OR NOT pg_visible_in_snapshot(e.transaction_id, point.seen))
        AND e.partition_sequence > gone.after_sequence AND e.partition_sequence <= gone.through_sequence)
     AND clockgrove.lost_its_answer(d.tenant_id, d.event_id);

  -- A turn still being answered has not touched its conversation yet, which is reached into all the same.
  answering := ARRAY(SELECT DISTINCT f.session_id
    FROM clockgrove.undo_points p JOIN clockgrove.conversation_turn_fibers f ON (f.tenant_id, f.timeline_id) = (p.tenant_id, p.timeline_id)
     AND p.principal_id = f.principal_id AND p.command_id = clockgrove.act_of_turn(f)
   WHERE (p.tenant_id, p.timeline_id) = (t, tl) AND p.point_id >= point.point_id
     AND f.phase NOT IN ('completed', 'rejected', 'cancelled', 'failed', 'abandoned'));
  firsts := firsts || ARRAY(SELECT ROW(t, tl, 0, point.xid, 'conversation_sessions',
      jsonb_build_object('session_id', s.session_id), to_jsonb(s))::clockgrove.undo_images
    FROM clockgrove.conversation_sessions s WHERE s.tenant_id = t AND s.session_id = ANY (answering)
     AND NOT EXISTS (SELECT FROM unnest(firsts) AS u WHERE u.store = 'conversation_sessions' AND u.row_key ->> 'session_id' = s.session_id));

  -- A conversation it reaches into is over; its words stay where they are, marked by their entry here.
  -- Its thread goes by a new name from now on, so that the next Talk there opens another. A caller may have given
  -- any name to a thread, a session's id too, so this one is made here.
  -- One its player had archived already is marked too, when words in it are taken back or still being answered.
  WITH ended AS (UPDATE clockgrove.conversation_sessions s SET state = 'archived', updated_at = statement_timestamp()
      FROM unnest(firsts) AS f WHERE f.store = 'conversation_sessions' AND (s.tenant_id, s.session_id) = (t, f.row_key ->> 'session_id')
       AND (s.state = 'active' OR s.state = 'archived' AND (s.session_id = ANY (answering)
         OR s.message_count > coalesce((f.was ->> 'message_count')::bigint, 0)))
      RETURNING s.session_id, coalesce((f.was ->> 'message_count')::bigint, 0) AS said),
    freed AS (UPDATE clockgrove.channel_bindings b SET thread_id = 'taken-back:' || gen_random_uuid() FROM ended e WHERE (b.tenant_id, b.session_id) = (t, e.session_id))
  INSERT INTO clockgrove.taken_back_rows (tenant_id, world_id, timeline_id, store, held, line)
    SELECT t, line.world_id, tl, 'conversation_sessions', jsonb_build_object('session_id', e.session_id, 'after_message', e.said), line.line FROM ended e;

  -- First the rows that may now name an added one go back. Then added rows go, those that refer to
  -- others before them, so that what they had taken the place of can return after. What was a record is
  -- set aside whole; the rest can be made again.
  FOR held IN SELECT s.*, step.n AS step FROM clockgrove.undo_stores() s CROSS JOIN (VALUES (1), (2), (3)) AS step(n)
     WHERE CASE step.n WHEN 2 THEN true ELSE (step.n = 1) = (s.store IN ('graph_nodes', 'graph_edges', 'actor_beliefs', 'actor_relationships')) END
       AND s.store <> 'conversation_sessions' AND EXISTS (SELECT FROM unnest(firsts) AS f WHERE f.store = s.store)
     ORDER BY step.n, CASE step.n WHEN 2 THEN -s.place ELSE s.place END LOOP
    changed := ARRAY(SELECT f FROM unnest(firsts) AS f WHERE f.store = held.store);
    IF held.step = 2 THEN
      SELECT string_agg(format('gone.%1$I = keyed.%1$I', k), ' AND ') INTO matching FROM unnest(held.keys) AS k;
      -- One schedule may wait where another did, so all that changed make way for what was.
      EXECUTE format('WITH gone AS (DELETE FROM clockgrove.%1$I AS gone USING unnest($5) AS f
          CROSS JOIN LATERAL jsonb_populate_record(NULL::clockgrove.%1$I, f.row_key) AS keyed
          WHERE (f.was IS NULL OR %4$L) AND %2$s RETURNING to_jsonb(gone) AS held)
        INSERT INTO clockgrove.taken_back_rows (tenant_id, world_id, timeline_id, store, held, line)
        SELECT $1, $2, $3, %1$L, gone.held, $4 FROM gone WHERE %3$L', held.store, matching,
        held.store IN ('cognitive_events', 'actor_documents', 'actor_document_versions', 'document_change_sets', 'actor_policy_bindings',
          'consolidation_jobs', 'rule_firings', 'media_writings', 'field_guide_operations'), held.store = 'partition_schedules') USING t, line.world_id, tl, line.line, changed;
      CONTINUE;
    END IF;
    SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum), string_agg('made.' || quote_ident(a.attname), ', ' ORDER BY a.attnum),
           string_agg(format('%1$I = EXCLUDED.%1$I', a.attname), ', ' ORDER BY a.attnum) FILTER (WHERE a.attname <> ALL (held.keys)
             AND NOT (held.store = 'partition_states' AND a.attname = ANY ('{covered_head_sequence,clock_owner_generation,clock_owner_id,catch_up_run_id,catch_up_owner_generation,catch_up_policy_version,catch_up_wall_time,catch_up_step,catch_up_reconcile_attempted_at,snapshot_attempted_at}'))),
           (SELECT string_agg(quote_ident(k), ', ') FROM unnest(held.keys) AS k)
      INTO named, made, setting, target
      FROM pg_catalog.pg_attribute a WHERE a.attrelid = ('clockgrove.' || held.store)::regclass AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '';
    EXECUTE format('INSERT INTO clockgrove.%1$I (%2$s) SELECT %5$s FROM unnest($1) AS f
      CROSS JOIN LATERAL jsonb_populate_record(NULL::clockgrove.%1$I, f.was) AS made WHERE f.was IS NOT NULL
      ON CONFLICT (%3$s) DO %4$s', held.store, named, target, coalesce('UPDATE SET ' || setting, 'NOTHING'), made) USING changed;
  END LOOP;
  DELETE FROM clockgrove.retrieval_cache c WHERE (c.tenant_id, c.world_id, c.timeline_id) = (t, line.world_id, tl);

  -- What anyone sent to be done after the act now taken back is never done, whether or not they have acted since,
  -- and is off their list if it was. What they had sent before it still waits, as it did then.
  UPDATE clockgrove.waiting_acts w SET request = NULL, settled_at = statement_timestamp(),
      refusal = '{"code": "taken-back", "reason": "It was taken back before its time came. Nothing happened."}'
   WHERE (w.tenant_id, w.world_id, w.timeline_id) = (t, line.world_id, tl) AND w.settled_at IS NULL
     AND w.asked_at >= point.acted_at;
  DELETE FROM clockgrove.waiting_acts w USING clockgrove.undo_points p
   WHERE (w.tenant_id, w.world_id, w.timeline_id) = (t, line.world_id, tl) AND w.refusal IS NULL AND w.settled_at IS NOT NULL
     AND (p.tenant_id, p.timeline_id, p.command_id) = (t, tl, w.command_id) AND p.point_id >= point.point_id;

  PERFORM clockgrove.reconcile_news(t, line.world_id, tl);
  DELETE FROM clockgrove.undo_requests r WHERE (r.tenant_id, r.timeline_id) = (t, tl);
  DELETE FROM clockgrove.undo_points p WHERE (p.tenant_id, p.timeline_id) = (t, tl) AND (p.point_id > point.point_id OR (NOT point.saved AND p.point_id = point.point_id));
  DELETE FROM clockgrove.undo_images i WHERE (i.tenant_id, i.timeline_id) = (t, tl)
    AND (i.xid = point.xid OR NOT pg_visible_in_snapshot(i.xid, point.seen));
  UPDATE clockgrove.undo_lines l SET line = l.line + 1 WHERE (l.tenant_id, l.timeline_id) = (t, tl) RETURNING l.line INTO went;
  PERFORM clockgrove.renew_firings(t, tl, point.acted_at, went);
  PERFORM set_config('app.taking_back', '', true);

  SELECT * INTO STRICT state FROM clockgrove.partition_states s WHERE (s.tenant_id, s.timeline_id, s.partition_id) = (t, tl, part);
  PERFORM set_config('app.journal_command', jsonb_set(opened, '{basisRevision}', to_jsonb(state.revision::text))::text, true);
  RETURN taken || jsonb_build_object('facts', coalesce(facts -> part, '[]'), 'elsewhere', facts - part,
    'engine', clockgrove.spent_since(t, line.world_id, tl, point.acted_at),
    'wallTime', floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint::text, 'aggregate', jsonb_build_object(
    'revision', state.revision::text, 'coveredHeadSequence', state.covered_head_sequence::text,
    'simulationTime', state.simulation_time::text, 'documentVersion', state.document_version, 'document', state.document,
    'rows', clockgrove.read_partition_rows(t, tl, part), 'documentHash', state.document_hash, 'stateHash', state.state_hash,
    'packContentHash', (SELECT i.content_hash FROM clockgrove_birth.pack_installations i WHERE (i.tenant_id, i.world_id) = (t, line.world_id))));
END $$;
REVOKE ALL ON FUNCTION clockgrove.take_back(jsonb,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.take_back(jsonb,boolean) TO clockgrove_runtime;

-- What a prompt's context is read under: it grows with each thing the world forgets and with each undo, so a
-- context read before either is made again (26_media_deletion.sql, `prompt_outdated`).
CREATE FUNCTION clockgrove.prompt_epoch(t text, w text) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT clockgrove.media_epoch(t, w) + coalesce((SELECT l.line FROM clockgrove.undo_lines l
    WHERE (l.tenant_id, l.world_id) = (t, w) AND NOT l.branch AND clockgrove.has_runtime_context(t)), 0)
$$;
REVOKE ALL ON FUNCTION clockgrove.prompt_epoch(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.prompt_epoch(text,text) TO clockgrove_runtime;

-- The line a timeline is on, which stays so until the caller's transaction ends: no undo runs meanwhile. Work
-- done outside a command from what it read of the world asks one of these three before it writes. Each looks
-- in a statement of its own after the lock, so it sees an undo that it waited for. A town is always on 0.
CREATE FUNCTION clockgrove.hold_line(t text, tl text) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE THEN RETURN NULL; END IF;
  IF NOT EXISTS (SELECT FROM clockgrove.undo_lines l WHERE (l.tenant_id, l.timeline_id) = (t, tl)) THEN RETURN 0; END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('undo/' || t || '/' || tl, 2172));
  RETURN (SELECT l.line FROM clockgrove.undo_lines l WHERE (l.tenant_id, l.timeline_id) = (t, tl));
END $$;
REVOKE ALL ON FUNCTION clockgrove.hold_line(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.hold_line(text,text) TO clockgrove_runtime;

-- Whether nothing these commands did was taken back.
CREATE FUNCTION clockgrove.commands_in_play(t text, tl text, commands text[]) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  held bigint := clockgrove.hold_line(t, tl);
BEGIN
  -- None: the caller may not ask. The first line: nothing was ever taken back.
  IF held IS NULL OR held = 0 THEN RETURN held IS NOT NULL; END IF;
  RETURN NOT EXISTS (SELECT FROM clockgrove.journal_events e JOIN clockgrove.taken_back gone USING (tenant_id, timeline_id, partition_id)
    WHERE e.tenant_id = t AND e.timeline_id = tl AND e.command_id = ANY (commands)
      AND e.partition_sequence > gone.after_sequence AND e.partition_sequence <= gone.through_sequence);
END $$;
REVOKE ALL ON FUNCTION clockgrove.commands_in_play(text,text,text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.commands_in_play(text,text,text[]) TO clockgrove_runtime;

-- Whether a rule firing is still to be acted on: an undo sets aside those made after its point.
CREATE FUNCTION clockgrove.firing_in_play(t text, tl text, firing text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  held bigint := clockgrove.hold_line(t, tl);
BEGIN
  -- None: the caller may not ask. The first line: nothing was ever taken back.
  IF held IS NULL OR held = 0 THEN RETURN held IS NOT NULL; END IF;
  RETURN EXISTS (SELECT FROM clockgrove.rule_firings f WHERE (f.tenant_id, f.timeline_id, f.firing_id) = (t, tl, firing));
END $$;
REVOKE ALL ON FUNCTION clockgrove.firing_in_play(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.firing_in_play(text,text,text) TO clockgrove_runtime;

-- Whether the words a guest's Talk began with are out of play: then nobody answers them any more. `part`
-- is the Talk's id, or that of any command of it.
CREATE FUNCTION clockgrove.talk_taken_back(t text, part text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT clockgrove.has_runtime_context(t) AND part LIKE 'guest-talk:%' AND EXISTS (
    SELECT FROM clockgrove.journal_events said JOIN clockgrove.taken_back gone USING (tenant_id, timeline_id, partition_id)
     WHERE (said.tenant_id, said.command_id, said.principal_id) = (t, left(part, 75) || ':said', clockgrove.runtime_principal_id())
       AND said.partition_sequence > gone.after_sequence AND said.partition_sequence <= gone.through_sequence)
$$;
REVOKE ALL ON FUNCTION clockgrove.talk_taken_back(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.talk_taken_back(text,text) TO clockgrove_runtime;

-- Whether an undo ended this conversation: it is not opened again, and no turn there does anything more. Only its
-- participants are told, so to anyone else it is like one that never was.
CREATE FUNCTION clockgrove.conversation_taken_back(t text, tl text, s text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT clockgrove.runtime_can_access(t, 'conversation') AND clockgrove.runtime_conversation_participant(t, s)
    AND EXISTS (SELECT FROM clockgrove.taken_back_rows gone WHERE (gone.tenant_id, gone.timeline_id, gone.store) = (t, tl, 'conversation_sessions') AND gone.held ->> 'session_id' = s)
$$;
REVOKE ALL ON FUNCTION clockgrove.conversation_taken_back(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.conversation_taken_back(text,text,text) TO clockgrove_runtime;

-- The question open in a world, as its caller may see it: what to agree to, whose act it is about unless that
-- was given in secret, and whether it waits for them.
CREATE FUNCTION clockgrove.asked_undo(w text, tl text, room text) RETURNS TABLE(undo_id text, asked_by text, needs_you boolean, saved boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT r.request_id, CASE WHEN r.asked_by IS NOT NULL THEN
    clockgrove.undo_persona(r.tenant_id, w, tl, room, origin.principal_id, r.asked_by) END,
    EXISTS (SELECT FROM clockgrove.undo_waiting(origin, r.agreed) WHERE player = clockgrove.runtime_principal_id()), origin.saved
    FROM clockgrove.undo_requests r JOIN clockgrove.undo_points origin USING (tenant_id, timeline_id, point_id)
   WHERE (r.tenant_id, r.world_id, r.timeline_id) = (clockgrove.runtime_tenant_id(), w, tl)
     AND (clockgrove.physical_branch_member(r.tenant_id, w, tl, room, clockgrove.runtime_principal_id()) IS NOT NULL
       OR EXISTS (SELECT FROM clockgrove.world_memberships m WHERE (m.tenant_id, m.world_id, m.timeline_id, m.principal_id)
         = (r.tenant_id, r.world_id, r.timeline_id, clockgrove.runtime_principal_id()) AND clockgrove.membership_in_force(m)))
$$;
REVOKE ALL ON FUNCTION clockgrove.asked_undo(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.asked_undo(text,text,text) TO clockgrove_runtime;

-- Once the branch can no longer be opened its private before-images have no reader.
CREATE FUNCTION clockgrove.retire_undo_line() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  DELETE FROM clockgrove.undo_requests WHERE (tenant_id, timeline_id) = (NEW.tenant_id, NEW.timeline_id);
  PERFORM clockgrove.trim_undo(NEW.tenant_id, NEW.timeline_id, 0);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.retire_undo_line() FROM PUBLIC;
CREATE TRIGGER timelines_retire_undo AFTER UPDATE OF retired_at ON clockgrove.timelines
  FOR EACH ROW WHEN (NEW.retired_at IS NOT NULL) EXECUTE FUNCTION clockgrove.retire_undo_line();
