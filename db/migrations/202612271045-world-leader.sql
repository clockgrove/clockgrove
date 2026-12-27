-- The current stay starts at the last actual join, across all places. Moving,
-- stepping out and resuming do not start a stay. As in player_worlds, permission
-- to return alone does not count. The keeper can issue the first invitation
-- before visitor.join, but never gets this precedence back after leaving.
CREATE INDEX events_player_join_idx ON clockgrove.journal_events
  (tenant_id,timeline_id,principal_id,journal_position)
  WHERE event_type='VisitorTransition' AND payload->>'kind'='joined';

CREATE FUNCTION clockgrove.world_leader(t text, w text, tl text)
RETURNS TABLE(id text, name text, self boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH members AS (
    SELECT m.tenant_id, m.world_id, m.timeline_id, m.space_id,
           m.principal_id, m.membership_id, m.persona_id
    FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.timeline_id)=(t,w,tl)
      AND clockgrove.membership_in_force(m)
      AND 'runtime:world-command'=ANY(m.grants) AND NOT ('actor'=ANY(m.roles))
      AND m.principal_id NOT LIKE 'system:%'
  ), placements AS (
    -- Each place keeps its own body. Only the latest placement can be an
    -- unfinished crossing, even when the player later leaves in another place.
    SELECT DISTINCT ON (body.identity->>0) body.identity, body.partition_id, body.value,
           e.payload->>'crossing'='departs' AS crossing
    FROM (
      SELECT partition_id, value, CASE WHEN collection='visitor' THEN row_key::jsonb END AS identity
      FROM clockgrove.partition_state_rows
      WHERE tenant_id=t AND timeline_id=tl AND collection='visitor'
    ) body
    JOIN clockgrove.events e ON e.tenant_id=t AND e.timeline_id=tl
      AND e.event_id=(SELECT field->1->>1 FROM jsonb_array_elements(body.value->1) field WHERE field->>0='placedBy')
    ORDER BY body.identity->>0, e.journal_position DESC
  ), players AS MATERIALIZED (
    SELECT m.principal_id, m.persona_id,
      (SELECT field->1->>1 FROM jsonb_array_elements(b.value->1) field WHERE field->>0='playerName') AS player_name,
      m.principal_id=k.person_id AND arrival.first IS NOT DISTINCT FROM arrival.latest AS starter,
      arrival.latest
    FROM clockgrove_birth.kept_worlds k
    JOIN clockgrove.timelines l USING (tenant_id,world_id)
    JOIN members m USING (tenant_id,world_id,timeline_id)
    JOIN clockgrove.timeline_partitions p USING (tenant_id,world_id,timeline_id,space_id)
    LEFT JOIN placements b ON b.partition_id=p.partition_id
      AND b.identity=jsonb_build_array(m.principal_id,m.membership_id,m.persona_id)
    CROSS JOIN LATERAL (
      SELECT min(e.journal_position) AS first, max(e.journal_position) AS latest FROM clockgrove.events e
      WHERE (e.tenant_id,e.timeline_id,e.principal_id)=(t,tl,m.principal_id)
        AND e.event_type='VisitorTransition' AND e.payload->>'kind'='joined'
    ) arrival
    WHERE clockgrove.has_runtime_context(t) AND k.tenant_id=t AND k.world_id=w AND l.timeline_id=tl AND NOT k.surrendered
      AND l.kind='live' AND l.state='active'
      AND ((m.principal_id=k.person_id AND arrival.latest IS NULL) OR b.crossing
        OR EXISTS (SELECT FROM jsonb_array_elements(b.value->1) field
          WHERE (field->>0='spaceId' AND field->1->>0='string') OR field->>0='steppedOut'))
  )
  -- Only players learn the leader's public identity. Never return the roster.
  SELECT persona_id, coalesce(player_name,persona_id), principal_id=clockgrove.runtime_principal_id()
    FROM players
    WHERE EXISTS (SELECT FROM players WHERE principal_id=clockgrove.runtime_principal_id())
    ORDER BY starter DESC, latest, principal_id COLLATE "C" LIMIT 1
$$;
REVOKE ALL ON FUNCTION clockgrove.world_leader(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.world_leader(text,text,text) TO clockgrove_runtime;

-- The leader replaces the invitation under the same lock as entry and removal.
CREATE OR REPLACE FUNCTION clockgrove.invite_to_world(t text, w text, invitation_kind text, words text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  who text;
BEGIN
  SELECT k.entry INTO who FROM clockgrove_birth.kept_worlds k
   WHERE clockgrove.has_runtime_context(t) AND k.tenant_id = t AND k.world_id = w
     AND NOT k.surrendered
   FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (
    SELECT FROM clockgrove.timelines l
    CROSS JOIN LATERAL clockgrove.world_leader(t,w,l.timeline_id) leader
    WHERE l.tenant_id=t AND l.world_id=w AND l.kind='live' AND leader.self
  ) THEN RETURN 'refused'; END IF;
  IF who = 'one' THEN RETURN 'one'; END IF;
  INSERT INTO clockgrove_birth.world_invitations (tenant_id, world_id, kind, digest)
    VALUES (t, w, invitation_kind, words)
    ON CONFLICT ON CONSTRAINT world_invitations_pkey DO UPDATE SET digest = excluded.digest;
  RETURN 'invited';
END $$;
REVOKE ALL ON FUNCTION clockgrove.invite_to_world(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.invite_to_world(text,text,text,text) TO clockgrove_runtime;

-- Resolve a look's persona only for the current leader (in a town, the owner). The
-- leave journal repeats this check with the departing principal before committing.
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
  DELETE FROM clockgrove_birth.world_invitations i WHERE i.tenant_id = t AND i.world_id = w;
  RETURN player;
END $$;
REVOKE ALL ON FUNCTION clockgrove.remove_player(text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.remove_player(text,text,text,text,text,text) TO clockgrove_runtime;
