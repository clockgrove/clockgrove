INSERT INTO clockgrove.event_type_uses (event_type, use) VALUES ('visitor.ended', 'replayed');

CREATE INDEX events_for_good_idx ON clockgrove.journal_events
  (tenant_id,timeline_id,principal_id,journal_position DESC)
  WHERE event_type IN ('VisitorTransition','visitor.ended') AND payload ? 'forGood';

CREATE OR REPLACE FUNCTION clockgrove.end_stay(t text, w text, tl text, person text) RETURNS void
LANGUAGE sql SET search_path TO pg_catalog AS $$
  DELETE FROM clockgrove.media_consents c WHERE (c.tenant_id, c.world_id, c.principal_id) = (t, w, person);
  UPDATE clockgrove.member_feed_cursors c SET guest_assists = true
    WHERE (c.tenant_id, c.world_id, c.timeline_id, c.principal_id) = (t, w, tl, person) AND NOT c.guest_assists;
  DELETE FROM clockgrove.undo_requests r
    WHERE (r.tenant_id, r.timeline_id) = (t, tl) AND r.point_id IN (SELECT p.point_id FROM clockgrove.undo_points p
      WHERE (p.tenant_id, p.timeline_id, p.principal_id) = (t, tl, person) AND p.saved);
  DELETE FROM clockgrove.undo_points p WHERE (p.tenant_id, p.timeline_id, p.principal_id) = (t, tl, person) AND p.saved;
$$;
REVOKE ALL ON FUNCTION clockgrove.end_stay(text,text,text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION clockgrove.copy_town_membership(t text, w text, person text, hold text, recorded text DEFAULT NULL) RETURNS void
LANGUAGE sql SET search_path TO pg_catalog AS $$
  INSERT INTO clockgrove.world_memberships (tenant_id, world_id, timeline_id, space_id, principal_id,
      membership_id, persona_id, roles, grants, privacy_ceiling, committed_at)
    SELECT k.tenant_id, k.world_id, p.timeline_id, p.space_id, m.principal_id,
        -- A stay after one that ended for good is another membership, which knows nothing of the first.
        'membership-' || left(encode(sha256(convert_to(k.world_id || E'\n' || m.principal_id || coalesce(E'\n' || (
            SELECT e.event_id FROM clockgrove.journal_events e
             WHERE (e.tenant_id, e.timeline_id, e.principal_id) = (t, p.timeline_id, m.principal_id)
               AND e.event_type IN ('VisitorTransition', 'visitor.ended') AND e.payload ? 'forGood'
             ORDER BY e.journal_position DESC LIMIT 1), ''), 'UTF8')), 'hex'), 16)
          || '-' || left(encode(sha256(convert_to(p.space_id, 'UTF8')), 'hex'), 8),
        coalesce(recorded, clockgrove.world_player_persona(t, w, person, 'world-guest' = ANY (m.roles))),
        CASE WHEN hold = 'play' THEN m.roles WHEN hold = 'oversee' THEN array_append(m.roles, 'world-overseer')
          WHEN 'world-guest' = ANY (m.roles)
          THEN ARRAY['world-guest', 'world-watcher'] ELSE ARRAY['world-watcher'] END,
        CASE hold WHEN 'watch' THEN ARRAY['runtime:world-observe'] WHEN 'oversee' THEN ARRAY(
            SELECT held FROM unnest(m.grants) AS held
             WHERE held <> ALL ('{runtime:world-command,runtime:world-move-object,runtime:world-repair,runtime:world-purchase}'))
          ELSE CASE WHEN 'runtime:private-world-entry' = ANY (m.grants)
            THEN ARRAY['runtime:world-observe', 'runtime:world-command'] ELSE m.grants END END,
        CASE hold WHEN 'watch' THEN '{"version":1,"allowedCategories":["public_scene"]}'::jsonb ELSE m.privacy_ceiling END,
        now()
      FROM clockgrove_birth.kept_worlds k
      JOIN clockgrove.timeline_partitions p ON p.tenant_id = k.tenant_id AND p.world_id = k.world_id
      JOIN clockgrove.world_memberships m ON m.tenant_id = k.tenant_id AND m.world_id = k.town_world_id AND m.space_id = p.space_id
      JOIN clockgrove.timelines l ON l.tenant_id = m.tenant_id AND l.world_id = m.world_id AND l.timeline_id = m.timeline_id
     WHERE k.tenant_id = t AND k.world_id = w AND m.principal_id = person AND clockgrove.membership_in_force(m)
       AND l.kind = 'live' AND l.state = 'active' AND m.grants && ARRAY['runtime:world-observe', 'runtime:private-world-entry']
       AND NOT ('actor' = ANY (m.roles))
    ON CONFLICT DO NOTHING
$$;

CREATE OR REPLACE FUNCTION clockgrove.remove_player(t text, w text, tl text, s text, persona text, departing text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  caller text := clockgrove.runtime_principal_id();
  is_private boolean;
  player text;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE THEN RETURN NULL; END IF;
  PERFORM FROM clockgrove_birth.kept_worlds k
    WHERE k.tenant_id = t AND k.world_id = w FOR UPDATE;
  is_private := FOUND;
  IF is_private AND NOT EXISTS (
    SELECT FROM clockgrove.world_leader(t,w,tl) leader WHERE leader.self
  ) THEN RETURN NULL; END IF;
  PERFORM FROM clockgrove.world_memberships m
    JOIN clockgrove.timelines l USING (tenant_id, world_id, timeline_id)
    WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.principal_id) = (t,w,tl,s,caller)
      AND l.kind = 'live' AND l.state = 'active' AND clockgrove.membership_in_force(m)
      AND 'runtime:world-command' = ANY (m.grants) AND NOT ('actor' = ANY (m.roles))
      AND caller NOT LIKE 'system:%'
      AND (is_private OR 'owner' = ANY (m.roles))
    FOR UPDATE OF m;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT min(m.principal_id) INTO player FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.persona_id) = (t,w,tl,s,persona)
      AND clockgrove.membership_in_force(m) AND 'runtime:world-command' = ANY (m.grants)
      AND NOT ('actor' = ANY (m.roles)) AND m.principal_id NOT LIKE 'system:%'
      AND NOT ('owner' = ANY (m.roles))
    HAVING count(*) = 1;
  IF player IS NULL OR player = caller THEN RETURN NULL; END IF;
  IF departing IS NULL THEN RETURN player; END IF;
  IF departing <> player THEN RETURN NULL; END IF;
  UPDATE clockgrove.world_memberships m
     SET revoked_at = statement_timestamp(), banned_at = statement_timestamp(),
         roles = array_append(m.roles, 'player-removed')
   WHERE m.tenant_id = t AND m.world_id = w AND m.principal_id = player
     AND clockgrove.membership_in_force(m);
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE clockgrove_birth.world_invitations i SET ended='cancelled'
    WHERE i.tenant_id=t AND i.world_id=w AND i.ended IS NULL
      AND i.issued_at + interval '24 hours' > clock_timestamp();
  PERFORM clockgrove.end_stay(t, w, tl, player);
  RETURN player;
END $$;

CREATE OR REPLACE FUNCTION clockgrove.give_up_return(t text, w text, tl text, departing boolean) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  person text := clockgrove.runtime_principal_id();
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE THEN RETURN false; END IF;
  PERFORM FROM clockgrove_birth.kept_worlds k
    WHERE k.tenant_id=t AND k.world_id=w AND NOT k.surrendered FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM FROM clockgrove.world_memberships m
    JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
    WHERE (m.tenant_id,m.world_id,m.timeline_id,m.principal_id)=(t,w,tl,person)
      AND l.kind='live' AND l.state='active' AND clockgrove.membership_in_force(m)
      AND 'runtime:world-command'=ANY(m.grants) AND NOT ('actor'=ANY(m.roles))
      AND person NOT LIKE 'system:%'
    FOR UPDATE OF m;
  IF NOT FOUND THEN RETURN false; END IF;
  -- A watcher or a player who can return but has left cannot invite anyone back.
  IF NOT EXISTS (
    SELECT FROM clockgrove.world_leader_candidates(t,w,tl) candidate
    WHERE candidate.principal_id <> person
  ) THEN RETURN false; END IF;
  IF departing THEN
    UPDATE clockgrove.world_memberships m SET revoked_at=clock_timestamp(), banned_at=statement_timestamp(),
           roles=array_append(m.roles,'player-left')
      WHERE (m.tenant_id,m.world_id,m.timeline_id,m.principal_id)=(t,w,tl,person)
        AND clockgrove.membership_in_force(m);
    PERFORM clockgrove.end_stay(t, w, tl, person);
  END IF;
  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION clockgrove.lost_its_answer(t text, event text) RETURNS boolean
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
      SELECT m.tenant_id, m.world_id, m.timeline_id, m.space_id, m.principal_id, m.membership_id, m.persona_id FROM clockgrove.world_memberships m
       WHERE origin.saved AND (m.tenant_id, m.world_id, m.timeline_id) = (origin.tenant_id, origin.world_id, origin.timeline_id)
         AND 'world-member' = ANY(m.roles) AND 'runtime:world-command' = ANY(m.grants)
         AND NOT ('actor' = ANY(m.roles)) AND clockgrove.membership_in_force(m) AND NOT (agreed ? m.principal_id)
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
