-- The rooms a person may act in as a player, each by the name its membership gives them: whoever goes
-- from one place of a world to another is known there by theirs (issue 1969). Told only to that person
-- and to the world's owner.
CREATE FUNCTION clockgrove.player_memberships(t text, w text, tl text, person text)
RETURNS TABLE(space_id text, membership_id text, persona_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT m.space_id, m.membership_id, m.persona_id
    FROM clockgrove.world_memberships AS m
    JOIN clockgrove.timelines AS l USING (tenant_id, world_id, timeline_id)
   WHERE t = clockgrove.runtime_tenant_id()
     AND clockgrove.runtime_principal_id() IN (person, 'system:world:' || w)
     AND (m.tenant_id, m.world_id, m.timeline_id, m.principal_id) = (t, w, tl, person)
     AND l.state = 'active' AND clockgrove.membership_in_force(m)
     AND 'runtime:world-command' = ANY (m.grants) AND NOT ('actor' = ANY (m.roles))
     AND m.principal_id NOT LIKE 'system:%' AND m.membership_id IS NOT NULL AND m.persona_id IS NOT NULL
   ORDER BY m.space_id COLLATE "C"
$$;
REVOKE ALL ON FUNCTION clockgrove.player_memberships(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.player_memberships(text,text,text,text) TO clockgrove_runtime;
