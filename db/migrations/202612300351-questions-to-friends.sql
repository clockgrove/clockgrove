-- Friends who are away are told when an undo or a restart waits for their yes, and a restart's question is
-- shown to them. A question open now has no id, so it is shown and not signalled.
DROP FUNCTION clockgrove.hold_member_news(text,text,text,boolean);
CREATE FUNCTION clockgrove.hold_member_news(t text, w text, tl text, opening boolean)
RETURNS TABLE(version integer, agreement jsonb, used integer, for_one boolean, kept boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  person text := clockgrove.runtime_principal_id();
  held clockgrove.member_news;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE THEN RETURN; END IF;
  PERFORM 1 FROM clockgrove.world_memberships m
   WHERE m.tenant_id = t AND m.world_id = w AND m.timeline_id = tl AND m.principal_id = person
     AND clockgrove.membership_in_force(m)
   LIMIT 1 FOR SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  IF opening THEN
    INSERT INTO clockgrove.member_news (tenant_id, world_id, timeline_id, principal_id)
      VALUES (t, w, tl, person) ON CONFLICT ON CONSTRAINT member_news_pkey DO NOTHING;
  END IF;
  SELECT * INTO held FROM clockgrove.member_news n
   WHERE n.tenant_id = t AND n.world_id = w AND n.timeline_id = tl AND n.principal_id = person FOR UPDATE;
  RETURN QUERY SELECT coalesce(held.version, 0), held.agreement,
    (SELECT count(*)::integer FROM clockgrove.member_news_signals s
      WHERE s.tenant_id = t AND s.world_id = w AND s.timeline_id = tl AND s.principal_id = person
        AND s.decision ->> 'status' <> 'rejected'),
    EXISTS (SELECT FROM clockgrove_birth.kept_worlds k WHERE k.tenant_id = t AND k.world_id = w AND k.entry = 'one'),
    EXISTS (SELECT FROM clockgrove_birth.kept_worlds k WHERE k.tenant_id = t AND k.world_id = w);
END $$;
REVOKE ALL ON FUNCTION clockgrove.hold_member_news(text,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.hold_member_news(text,text,text,boolean) TO clockgrove_runtime;

-- Who plays there and how much they have done. Only acts by the players change the question that is
-- bound to it. Clock work can continue.
CREATE FUNCTION clockgrove.kept_world_progress(t text, w text, tl text, keeper text, entry text) RETURNS jsonb
LANGUAGE sql STABLE SET search_path TO pg_catalog AS $$
  WITH playing AS (
    SELECT coalesce(array_agg(DISTINCT m.principal_id ORDER BY m.principal_id), '{}') AS players
      FROM clockgrove.world_memberships m
     WHERE (m.tenant_id,m.world_id,m.timeline_id) = (t,w,tl)
       AND clockgrove.membership_in_force(m) AND 'runtime:world-command' = ANY(m.grants)
       AND NOT ('actor' = ANY(m.roles)) AND m.principal_id NOT LIKE 'system:%'
       AND (m.principal_id = keeper OR NOT ('owner' = ANY(m.roles)) OR entry <> 'anyone'
         OR EXISTS (SELECT FROM clockgrove.authority_decisions d WHERE (d.tenant_id,d.world_id) = (t,w)
           AND d.outcome = 'allow' AND d.inputs ->> 'principalId' = m.principal_id))
  )
  SELECT jsonb_build_array(players,
    (SELECT count(*) FROM clockgrove.authority_decisions d
      WHERE (d.tenant_id,d.world_id) = (t,w) AND d.outcome = 'allow' AND d.inputs ->> 'principalId' = ANY(players)),
    (SELECT count(*) FROM clockgrove.conversation_turn_fibers f
      WHERE (f.tenant_id,f.world_id,f.timeline_id) = (t,w,tl) AND f.principal_id = ANY(players)))
    FROM playing
$$;
REVOKE ALL ON FUNCTION clockgrove.kept_world_progress(text,text,text,text,text) FROM PUBLIC;

-- Leaves a question for each of `players` who agreed to hear that friends wait for them. No event tells of it,
-- so it is put with the news that waits, where a sweep finds it while the world rests. A sweep looking
-- meanwhile loses its lease, as in an undo: what it writes back would drop the question.
CREATE FUNCTION clockgrove.tell_of_question(t text, w text, tl text, question text, players text[]) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  UPDATE clockgrove.member_news_places p SET leased_until = NULL,
         waiting = p.waiting || jsonb_build_object(asked.wait, jsonb_build_object('kind', 'skip', 'wait', asked.wait,
           'eventId', asked.wait, 'happenedAt', statement_timestamp()))
    FROM clockgrove.member_news n, (SELECT encode(sha256(convert_to(question, 'UTF8')), 'hex') AS wait) asked
   WHERE (p.tenant_id, p.world_id, p.timeline_id) = (t, w, tl) AND p.principal_id = ANY (players)
     AND (n.tenant_id, n.world_id, n.timeline_id, n.principal_id) = (p.tenant_id, p.world_id, p.timeline_id, p.principal_id)
     AND n.agreement ->> 'on' = 'true' AND n.agreement -> 'kinds' ? 'skip'
$$;
REVOKE ALL ON FUNCTION clockgrove.tell_of_question(text,text,text,text,text[]) FROM PUBLIC;

CREATE FUNCTION clockgrove.tell_of_undo() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  PERFORM clockgrove.tell_of_question(NEW.tenant_id, NEW.world_id, NEW.timeline_id, 'undo:' || NEW.request_id,
    ARRAY(SELECT waits.player FROM clockgrove.undo_points origin, clockgrove.undo_waiting(origin, NEW.agreed) waits
      WHERE (origin.tenant_id, origin.timeline_id, origin.point_id) = (NEW.tenant_id, NEW.timeline_id, NEW.point_id)));
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.tell_of_undo() FROM PUBLIC;
CREATE TRIGGER undo_asked AFTER INSERT ON clockgrove.undo_requests
  FOR EACH ROW EXECUTE FUNCTION clockgrove.tell_of_undo();
CREATE TRIGGER undo_asked_anew AFTER UPDATE ON clockgrove.undo_requests
  FOR EACH ROW WHEN (OLD.request_id IS DISTINCT FROM NEW.request_id) EXECUTE FUNCTION clockgrove.tell_of_undo();

CREATE OR REPLACE FUNCTION clockgrove.change_kept_world(t text, town text, w text, action text, confirmation text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  who text := clockgrove.runtime_principal_id();
  kept clockgrove_birth.kept_worlds;
  tl text;
  players text[];
  progress jsonb;
  ballot jsonb;
  ticket text;
  result jsonb;
  restart_case text;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE OR action IS NULL OR action NOT IN ('restart','give-up')
    OR NOT EXISTS (SELECT FROM clockgrove.world_memberships m
      JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
      WHERE (m.tenant_id,m.world_id,m.principal_id) = (t,town,who)
        AND l.kind = 'live' AND l.state = 'active' AND clockgrove.membership_in_force(m)
        AND NOT ('actor' = ANY(m.roles))
        AND m.grants && ARRAY['runtime:world-command', 'runtime:private-world-entry'])
  THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('kept-worlds/' || t || '/' || who, 2164));
  -- The replacement owns the receipt, so expiry of the source cannot strand a retry.
  IF action = 'restart' AND confirmation IS NOT NULL THEN
    restart_case := 'world-restart:' || encode(sha256(convert_to(jsonb_build_array(w,confirmation)::text,'UTF8')), 'hex');
    IF EXISTS (SELECT FROM clockgrove_birth.provisioning_cases c
      JOIN clockgrove_birth.kept_worlds k USING (tenant_id,world_id)
      WHERE (c.tenant_id,c.case_id,k.town_world_id,k.person_id) = (t,restart_case,town,who)
        AND NOT k.surrendered FOR UPDATE OF k) THEN
      RETURN jsonb_build_object('status','restarted','caseId',restart_case);
    END IF;
  END IF;
  SELECT l.timeline_id INTO tl FROM clockgrove.timelines l
    WHERE (l.tenant_id,l.world_id) = (t,w) AND l.kind = 'live' AND l.state = 'active';
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('undo/' || t || '/' || tl, 2172));
  SELECT * INTO kept FROM clockgrove_birth.kept_worlds k
    WHERE (k.tenant_id,k.town_world_id,k.world_id) = (t,town,w) AND NOT k.surrendered FOR UPDATE;
  IF NOT FOUND OR (action = 'give-up' AND who <> kept.person_id) THEN RETURN NULL; END IF;
  PERFORM 1 FROM clockgrove.timeline_partitions p WHERE (p.tenant_id,p.world_id) = (t,w)
    ORDER BY p.timeline_id,p.partition_id FOR UPDATE;
  progress := clockgrove.kept_world_progress(t,w,tl,kept.person_id,kept.entry);
  players := ARRAY(SELECT jsonb_array_elements_text(progress -> 0));
  IF (who = ANY(players)) IS NOT TRUE THEN RETURN NULL; END IF;
  ballot := kept.proposal;
  IF confirmation IS NULL THEN
    IF who = kept.person_id THEN
      -- Asked again before anyone answered, it is still the same question, and nobody is told of it twice.
      ballot := jsonb_build_object('action',action,'progress',progress,'tickets','{}'::jsonb,'yes','{}'::jsonb,
        'id', coalesce(CASE WHEN ballot ->> 'action' = action AND ballot -> 'progress' = progress
          AND ballot -> 'yes' = '{}' THEN ballot ->> 'id' END, gen_random_uuid()::text));
    ELSIF ballot ->> 'action' IS DISTINCT FROM action OR ballot -> 'progress' IS DISTINCT FROM progress THEN
      RETURN NULL;
    END IF;
    ticket := gen_random_uuid()::text;
    UPDATE clockgrove_birth.kept_worlds SET proposal = jsonb_set(ballot, ARRAY['tickets',who], to_jsonb(ticket))
      WHERE (tenant_id,world_id) = (t,w);
    IF action = 'restart' AND ballot ->> 'id' IS DISTINCT FROM kept.proposal ->> 'id' THEN
      PERFORM clockgrove.tell_of_question(t, w, tl, 'restart:' || (ballot ->> 'id'), array_remove(players,who));
    END IF;
    RETURN jsonb_build_object('status','confirm','confirmation',ticket);
  END IF;
  IF ballot ->> 'action' IS DISTINCT FROM action OR ballot -> 'progress' IS DISTINCT FROM progress
    OR ballot -> 'tickets' ->> who IS DISTINCT FROM confirmation THEN RETURN NULL; END IF;
  IF who <> kept.person_id THEN
    ballot := jsonb_set(ballot, '{tickets}', (ballot -> 'tickets') - who);
    UPDATE clockgrove_birth.kept_worlds SET proposal = jsonb_set(ballot, ARRAY['yes',who], 'true')
      WHERE (tenant_id,world_id) = (t,w);
    RETURN '{"status":"agreed"}';
  END IF;
  IF action = 'restart' AND NOT (ballot -> 'yes' ?& array_remove(players,who)) THEN
    RETURN '{"status":"waiting"}';
  END IF;
  IF action = 'give-up' THEN
    result := '{"status":"given-up"}';
  ELSE
    SELECT jsonb_build_object('status',action,'caseId',restart_case,'entry',kept.entry,'clock',b.clock_policy,'hash',b.content_hash)
      INTO STRICT result FROM clockgrove_birth.world_birth_states b
      WHERE (b.tenant_id,b.world_id,b.timeline_id) = (t,w,tl);
  END IF;
  -- Expiry retains moderation evidence and owns all physical deletion.
  UPDATE clockgrove_birth.kept_worlds SET surrendered = true, proposal = NULL WHERE (tenant_id,world_id) = (t,w);
  UPDATE clockgrove.worlds SET lifecycle_status = 'archived' WHERE (tenant_id,world_id) = (t,w);
  RETURN result;
END $$;

-- The restart a world's keeper asks for, to each player whose yes it still needs and nobody else. Play since
-- then ends the question.
CREATE FUNCTION clockgrove.asked_restart(w text, tl text, room text) RETURNS TABLE(question text, asked_by text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT k.proposal ->> 'id', clockgrove.undo_persona(k.tenant_id, w, tl, room, k.person_id,
      (SELECT min(m.persona_id) FROM clockgrove.world_memberships m
        WHERE (m.tenant_id, m.world_id, m.timeline_id, m.principal_id) = (k.tenant_id, w, tl, k.person_id)
          AND clockgrove.membership_in_force(m)))
    FROM clockgrove_birth.kept_worlds k
   WHERE (k.tenant_id, k.world_id) = (clockgrove.runtime_tenant_id(), w) AND NOT k.surrendered
     AND k.proposal ->> 'action' = 'restart' AND k.person_id <> clockgrove.runtime_principal_id()
     AND NOT (k.proposal -> 'yes' ? clockgrove.runtime_principal_id())
     AND k.proposal -> 'progress' -> 0 ? clockgrove.runtime_principal_id()
     AND k.proposal -> 'progress' = clockgrove.kept_world_progress(k.tenant_id, w, tl, k.person_id, k.entry)
$$;
REVOKE ALL ON FUNCTION clockgrove.asked_restart(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.asked_restart(text,text,text) TO clockgrove_runtime;

-- The open questions that wait for the caller's yes, as `tell_of_question` keyed them, but for any that a signal of
-- another place already told them of.
CREATE FUNCTION clockgrove.asked_waits(w text, tl text, room text) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT ARRAY(SELECT asked.wait FROM (
      SELECT encode(sha256(convert_to('undo:' || u.undo_id, 'UTF8')), 'hex') AS wait
        FROM clockgrove.asked_undo(w, tl, room) u WHERE u.needs_you
      UNION ALL
      SELECT encode(sha256(convert_to('restart:' || r.question, 'UTF8')), 'hex')
        FROM clockgrove.asked_restart(w, tl, room) r WHERE r.question IS NOT NULL
    ) asked WHERE NOT EXISTS (SELECT FROM clockgrove.member_news_signals s
      WHERE (s.tenant_id, s.world_id, s.timeline_id, s.principal_id)
          = (clockgrove.runtime_tenant_id(), w, tl, clockgrove.runtime_principal_id())
        AND s.space_id <> room AND s.decision ->> 'status' = 'approved' AND s.told ? asked.wait))
$$;
REVOKE ALL ON FUNCTION clockgrove.asked_waits(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.asked_waits(text,text,text) TO clockgrove_runtime;
