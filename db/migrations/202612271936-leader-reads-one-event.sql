CREATE OR REPLACE FUNCTION clockgrove.world_leader(t text, w text, tl text)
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
    -- OFFSET 0 keeps this one lookup by id: joined freely, it reads every event of the tenant.
    CROSS JOIN LATERAL (
      SELECT placed.payload, placed.journal_position FROM clockgrove.events placed
      WHERE placed.tenant_id=t AND placed.timeline_id=tl
        AND placed.event_id=(SELECT field->1->>1 FROM jsonb_array_elements(body.value->1) field WHERE field->>0='placedBy')
      OFFSET 0
    ) e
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
