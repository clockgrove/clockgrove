ALTER TABLE clockgrove.undo_lines DROP CONSTRAINT undo_lines_tenant_id_world_id_key,
  ADD COLUMN branch boolean NOT NULL DEFAULT false,
  ADD COLUMN parent_line bigint;
CREATE UNIQUE INDEX undo_live_world ON clockgrove.undo_lines (tenant_id, world_id) WHERE NOT branch;
INSERT INTO clockgrove.undo_lines (tenant_id, world_id, timeline_id, branch)
  SELECT tenant_id, world_id, timeline_id, true FROM clockgrove.timelines
  WHERE kind = 'branch' AND retired_at IS NULL;

CREATE OR REPLACE FUNCTION clockgrove.record_undo_images() RETURNS trigger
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

CREATE OR REPLACE FUNCTION clockgrove.open_undo_line() RETURNS trigger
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

CREATE OR REPLACE FUNCTION clockgrove.end_undo() RETURNS trigger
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

CREATE OR REPLACE FUNCTION clockgrove.undo_is_everyones(t text, tl text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT FROM clockgrove.undo_lines l JOIN clockgrove_birth.kept_worlds k USING (tenant_id, world_id)
   WHERE (l.tenant_id, l.timeline_id) = (t, tl) AND NOT l.branch AND k.entry = 'anyone')
$$;

CREATE OR REPLACE FUNCTION clockgrove.may_undo(w text, tl text, running boolean) RETURNS boolean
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

CREATE OR REPLACE FUNCTION clockgrove.take_back(p_action jsonb, p_running boolean) RETURNS jsonb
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

CREATE OR REPLACE FUNCTION clockgrove.prompt_epoch(t text, w text) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT clockgrove.media_epoch(t, w) + coalesce((SELECT l.line FROM clockgrove.undo_lines l
    WHERE (l.tenant_id, l.world_id) = (t, w) AND NOT l.branch AND clockgrove.has_runtime_context(t)), 0)
$$;

CREATE OR REPLACE FUNCTION clockgrove.asked_undo(w text, tl text, room text) RETURNS TABLE(undo_id text, asked_by text, needs_you boolean, saved boolean)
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
CREATE OR REPLACE FUNCTION clockgrove.undo_seats(t text, tl text) RETURNS TABLE(player text)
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
CREATE OR REPLACE FUNCTION clockgrove.undo_waiting(origin clockgrove.undo_points, agreed jsonb)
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
