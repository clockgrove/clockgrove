-- Only the ending player's unspent offers. Never return another writer or the writing.
CREATE FUNCTION clockgrove.game_writing_offers(t text,w text,tl text,s text)
RETURNS SETOF text LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT e.payload #>> '{fact,gameId}'
  FROM clockgrove.events e
  JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
  JOIN clockgrove_birth.kept_worlds k USING (tenant_id,world_id)
  CROSS JOIN (
    SELECT m.principal_id,m.membership_id,m.persona_id
    FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id)=(t,w,tl,s)
      AND m.principal_id=clockgrove.runtime_principal_id() AND clockgrove.membership_in_force(m)
      AND 'runtime:world-command'=ANY(m.grants)
      AND NOT (m.roles && ARRAY['actor','world-watcher','world-overseer'])
  ) player
  WHERE (e.tenant_id,e.world_id,e.timeline_id)=(t,w,tl) AND l.kind='live' AND l.state='active'
    AND k.town_world_id IS NOT NULL AND NOT k.expiring
    AND clockgrove.runtime_can_access(t,'public_scene')
    AND e.event_type='visitor.commons' AND e.payload #>> '{fact,action}'='game-ended'
    AND e.payload #>> '{fact,carryover,kind}'='writing'
    AND e.payload #> '{fact,players}' @> jsonb_build_array(jsonb_build_object(
      'principalId',player.principal_id,'worldMembershipId',player.membership_id,'personaId',player.persona_id))
    AND NOT EXISTS (SELECT FROM clockgrove.game_writings g WHERE g.tenant_id=t AND g.event_id=e.event_id)
    AND NOT EXISTS (SELECT FROM clockgrove.world_mode(t,w,tl,s) WHERE mode IN ('read_only','paused'))
    AND NOT EXISTS (SELECT FROM clockgrove.visitor_moderator_actions a
      WHERE a.tenant_id=t AND a.world_id=w AND a.speaker=player.principal_id AND a.action='mute')
  ORDER BY e.partition_sequence
$$;
REVOKE ALL ON FUNCTION clockgrove.game_writing_offers(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.game_writing_offers(text,text,text,text) TO clockgrove_runtime;
