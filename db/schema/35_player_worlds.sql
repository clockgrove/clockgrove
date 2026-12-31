-- Per guest, independent of the world's idle clock and everyone else's visits.
ALTER TABLE clockgrove.member_feed_cursors ADD COLUMN guest_seen_at timestamptz;
ALTER TABLE clockgrove.member_feed_cursors
  ADD COLUMN look_partition_id text,
  ADD COLUMN look_sequence bigint CHECK (look_sequence >= 0),
  ADD CONSTRAINT visitor_look_position CHECK ((look_partition_id IS NULL) = (look_sequence IS NULL));

-- A watcher has no body: their membership alone lists the world.
-- A visitor body survives leaving, as does permission to come back. Only a
-- placed, travelling or temporarily stepped-out body counts as still playing.
CREATE FUNCTION clockgrove.player_worlds(t text, town text)
RETURNS TABLE(world_id text, timeline_id text, space_id text, keeper boolean, last_visit timestamptz, watching boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH mine AS MATERIALIZED (
    SELECT m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.principal_id,
           m.membership_id,m.persona_id,m.committed_at
    FROM clockgrove.world_memberships a
    LEFT JOIN clockgrove_management.guest_claims c
      ON (c.tenant_id,c.world_id,c.account_id)=(t,a.world_id,a.principal_id)
    JOIN clockgrove.world_memberships m
      ON (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.principal_id)
       = (t,a.world_id,a.timeline_id,a.space_id,coalesce(c.guest_id,a.principal_id))
    WHERE a.tenant_id=t AND a.principal_id=clockgrove.runtime_principal_id()
      AND clockgrove.membership_in_force(a) AND 'runtime:world-command'=ANY(a.grants)
      AND NOT ('actor'=ANY(a.roles))
      AND NOT EXISTS (SELECT FROM clockgrove_management.guest_claims g
        WHERE (g.tenant_id,g.world_id,g.guest_id)=(t,a.world_id,a.principal_id))
      AND clockgrove.membership_in_force(m) AND 'runtime:world-command'=ANY(m.grants)
      AND NOT ('actor'=ANY(m.roles))
  ), placed AS (
    -- A crossing leaves a body in each visited partition. Only the latest
    -- placement counts, even if it is a final departure from the world.
    SELECT DISTINCT ON (m.world_id) m.*, b.value, e.payload->>'crossing' AS crossing,
           coalesce(k.person_id=m.principal_id,false) AS keeper
    FROM mine m
    LEFT JOIN clockgrove_birth.kept_worlds k USING (tenant_id,world_id)
    JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
    JOIN clockgrove.timeline_partitions p USING (tenant_id,world_id,timeline_id,space_id)
    JOIN clockgrove.partition_state_rows b USING (tenant_id,timeline_id,partition_id)
    CROSS JOIN LATERAL jsonb_array_elements(b.value->1) field
    JOIN clockgrove.events e ON e.tenant_id=t AND e.event_id=field#>>'{1,1}'
    WHERE clockgrove.has_runtime_context(t)
      AND ((m.world_id=town AND k.world_id IS NULL) OR (k.town_world_id=town AND NOT k.surrendered))
      AND l.kind='live' AND l.state='active' AND clockgrove.world_is_ready(t,m.world_id)
      AND b.collection='visitor' AND field->>0='placedBy'
      AND CASE WHEN b.collection='visitor' THEN b.row_key::jsonb END
            =jsonb_build_array(m.principal_id,m.membership_id,m.persona_id)
    ORDER BY m.world_id, e.journal_position DESC
  ), watched AS (
    SELECT DISTINCT ON (m.world_id) m.*, k.person_id=m.principal_id AS keeper
    FROM clockgrove.world_memberships m
    JOIN clockgrove_birth.kept_worlds k USING (tenant_id,world_id)
    JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
    WHERE m.tenant_id=t AND m.principal_id=clockgrove.runtime_principal_id()
      AND clockgrove.membership_in_force(m) AND 'world-watcher'=ANY(m.roles)
      AND k.town_world_id=town AND NOT k.surrendered AND l.kind='live' AND l.state='active'
    ORDER BY m.world_id, m.space_id COLLATE "C"
  ), listed AS (
    SELECT m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.principal_id,m.committed_at,m.keeper,false AS watching
    FROM placed m
    WHERE m.crossing='departs' OR EXISTS (SELECT FROM jsonb_array_elements(m.value->1) field
        WHERE (field->>0='spaceId' AND field->1->>0='string') OR field->>0='steppedOut')
    UNION ALL
    SELECT m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.principal_id,m.committed_at,m.keeper,true
    FROM watched m WHERE clockgrove.has_runtime_context(t) AND clockgrove.world_is_ready(t,m.world_id)
  )
  SELECT m.world_id, m.timeline_id, m.space_id, m.keeper,
    greatest(m.committed_at, c.guest_seen_at, (
      SELECT max(d.decided_at) FROM clockgrove.authority_decisions d
       WHERE d.tenant_id=t AND d.world_id=m.world_id AND d.timeline_id=m.timeline_id
         AND d.outcome='allow' AND d.inputs->>'principalId'=m.principal_id)), m.watching
  FROM listed m
  LEFT JOIN clockgrove.member_feed_cursors c USING (tenant_id,world_id,timeline_id,principal_id)
  ORDER BY 5 DESC, m.world_id COLLATE "C"
$$;
REVOKE ALL ON FUNCTION clockgrove.player_worlds(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.player_worlds(text,text) TO clockgrove_runtime;
