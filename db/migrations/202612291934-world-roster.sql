CREATE FUNCTION clockgrove.world_players(t text, w text, tl text, person text)
RETURNS TABLE(principal_id text, persona_id text, player_name text, starter boolean, latest bigint)
LANGUAGE sql STABLE SET search_path TO pg_catalog AS $$
  WITH members AS (
    SELECT m.tenant_id, m.world_id, m.timeline_id, m.space_id,
           m.principal_id, m.membership_id, m.persona_id
    FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.timeline_id)=(t,w,tl)
      AND (person IS NULL OR m.principal_id=person) AND clockgrove.membership_in_force(m)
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
        AND (person IS NULL OR CASE WHEN collection='visitor' THEN row_key::jsonb->>0 END=person)
    ) body
    -- OFFSET 0 keeps this one lookup by id: joined freely, it reads every event of the tenant.
    CROSS JOIN LATERAL (
      SELECT placed.payload, placed.journal_position FROM clockgrove.events placed
      WHERE placed.tenant_id=t AND placed.timeline_id=tl
        AND placed.event_id=(SELECT field->1->>1 FROM jsonb_array_elements(body.value->1) field WHERE field->>0='placedBy')
      OFFSET 0
    ) e
    ORDER BY body.identity->>0, e.journal_position DESC
  )
    SELECT m.principal_id, m.persona_id,
      (SELECT field->1->>1 FROM jsonb_array_elements(b.value->1) field WHERE field->>0='playerName') AS player_name,
      CASE WHEN k.world_id IS NOT NULL THEN m.principal_id=k.person_id AND arrival.first IS NOT DISTINCT FROM arrival.latest END AS starter,
      arrival.latest
    FROM clockgrove.timelines l
    LEFT JOIN clockgrove_birth.kept_worlds k USING (tenant_id,world_id)
    JOIN members m USING (tenant_id,world_id,timeline_id)
    JOIN clockgrove.timeline_partitions p USING (tenant_id,world_id,timeline_id,space_id)
    LEFT JOIN placements b ON b.partition_id=p.partition_id
      AND b.identity=jsonb_build_array(m.principal_id,m.membership_id,m.persona_id)
    CROSS JOIN LATERAL (
      SELECT min(e.journal_position) AS first, max(e.journal_position) AS latest FROM clockgrove.events e
      WHERE (e.tenant_id,e.timeline_id,e.principal_id)=(t,tl,m.principal_id)
        AND e.event_type='VisitorTransition' AND e.payload->>'kind'='joined'
    ) arrival
    WHERE clockgrove.has_runtime_context(t) AND l.tenant_id=t AND l.world_id=w AND l.timeline_id=tl AND NOT coalesce(k.surrendered,false)
      AND l.kind='live' AND l.state='active'
      AND ((m.principal_id=k.person_id AND arrival.latest IS NULL) OR b.crossing
        OR EXISTS (SELECT FROM jsonb_array_elements(b.value->1) field
          WHERE (field->>0='spaceId' AND field->1->>0='string') OR field->>0='steppedOut'))
$$;
REVOKE ALL ON FUNCTION clockgrove.world_players(text,text,text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION clockgrove.world_leader_candidates(t text, w text, tl text)
RETURNS TABLE(principal_id text, persona_id text, player_name text, starter boolean, latest bigint)
LANGUAGE sql STABLE SET search_path TO pg_catalog AS $$
  -- Ordinary town looks ask for leadership too. Skip the player scan there.
  SELECT * FROM clockgrove.world_players(t,w,tl,NULL)
  WHERE EXISTS (SELECT FROM clockgrove_birth.kept_worlds k WHERE (k.tenant_id,k.world_id)=(t,w))
$$;
REVOKE ALL ON FUNCTION clockgrove.world_leader_candidates(text,text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION clockgrove.world_leader(t text, w text, tl text)
RETURNS TABLE(id text, name text, self boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH players AS MATERIALIZED (
    SELECT * FROM clockgrove.world_leader_candidates(t,w,tl)
  )
  -- Only players learn the leader's public identity.
  SELECT persona_id, coalesce(player_name,persona_id), principal_id=clockgrove.runtime_principal_id()
    FROM players
    WHERE EXISTS (SELECT FROM players WHERE principal_id=clockgrove.runtime_principal_id())
    ORDER BY starter DESC, latest, principal_id COLLATE "C" LIMIT 1
$$;

CREATE FUNCTION clockgrove.world_roster(t text, w text, tl text)
RETURNS TABLE(id text, name text, leader boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH players AS MATERIALIZED (
    SELECT * FROM clockgrove.world_players(t,w,tl,NULL) WHERE latest IS NOT NULL
  )
  SELECT persona_id, player_name,
    starter IS NOT NULL AND row_number() OVER (ORDER BY starter DESC, latest, principal_id COLLATE "C")=1
  FROM players
  WHERE EXISTS (SELECT FROM players WHERE principal_id=clockgrove.runtime_principal_id())
  ORDER BY latest, principal_id COLLATE "C"
$$;
REVOKE ALL ON FUNCTION clockgrove.world_roster(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.world_roster(text,text,text) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.player_stay(t text, w text, tl text, place text)
RETURNS TABLE(id text, stay text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH member AS (
    SELECT m.* FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id)=(t,w,tl,place)
      AND m.principal_id=clockgrove.runtime_principal_id() AND clockgrove.membership_in_force(m)
  )
  SELECT p.persona_id, p.latest::text
  FROM clockgrove.world_players(t,w,tl,clockgrove.runtime_principal_id()) p
  JOIN member m USING (principal_id,persona_id)
  WHERE p.latest IS NOT NULL AND 'runtime:world-command'=ANY(m.grants)
  UNION ALL
  -- An invited watcher can resume observation only for the same watch membership.
  SELECT m.persona_id, 'watch:' || extract(epoch FROM m.committed_at)::text
  FROM member m
  JOIN clockgrove_birth.kept_worlds k USING (tenant_id,world_id)
  JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
  WHERE clockgrove.has_runtime_context(t) AND NOT k.surrendered AND l.kind='live' AND l.state='active'
    AND 'world-watcher'=ANY(m.roles) AND 'runtime:world-observe'=ANY(m.grants)
    AND NOT ('runtime:world-command'=ANY(m.grants))
$$;
REVOKE ALL ON FUNCTION clockgrove.player_stay(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.player_stay(text,text,text,text) TO clockgrove_runtime;

ALTER TABLE clockgrove.living_reports DROP CONSTRAINT living_reports_operation_check,
  ADD CONSTRAINT living_reports_operation_check CHECK (operation IN ('play_act','play_look','not-understood','carried-on'));
