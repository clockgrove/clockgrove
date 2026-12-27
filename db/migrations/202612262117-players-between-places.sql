-- The rooms a person may act in as a player, each by the name its membership gives them: whoever goes
-- from one place of a world to another is known there by theirs (issue 1969). As `visitor_authorized`,
-- it wants a ceiling that lets them see the public scene, and locks the memberships it answers with.
-- Told only to that person, to the world's owner and in a world's step.
CREATE FUNCTION clockgrove.player_memberships(t text, w text, tl text, person text)
RETURNS TABLE(space_id text, membership_id text, persona_id text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH theirs AS MATERIALIZED (
    SELECT m.space_id, m.membership_id, m.persona_id, m.privacy_ceiling
      FROM clockgrove.world_memberships AS m
      JOIN clockgrove.timelines AS l USING (tenant_id, world_id, timeline_id)
     WHERE t = clockgrove.runtime_tenant_id()
       AND (clockgrove.runtime_principal_id() IN (person, 'system:world:' || w)
         OR (current_setting('app.world_step', true) = w
           AND current_setting('app.world_step_timeline', true) = tl))
       AND (m.tenant_id, m.world_id, m.timeline_id, m.principal_id) = (t, w, tl, person)
       AND l.state = 'active' AND clockgrove.membership_in_force(m)
       AND 'runtime:world-command' = ANY (m.grants) AND NOT ('actor' = ANY (m.roles))
       AND m.principal_id NOT LIKE 'system:%' AND m.membership_id IS NOT NULL AND m.persona_id IS NOT NULL
     FOR SHARE OF m)
  SELECT theirs.space_id, theirs.membership_id, theirs.persona_id
    FROM theirs
   WHERE theirs.privacy_ceiling = jsonb_build_object(
       'version', 1, 'allowedCategories', theirs.privacy_ceiling->'allowedCategories')
     AND CASE WHEN jsonb_typeof(theirs.privacy_ceiling->'allowedCategories') = 'array' THEN (
       SELECT count(*) = count(DISTINCT value) FILTER (WHERE value IN (
         'public_scene', 'private_cognition', 'conversation', 'credential', 'operator_evidence'))
       FROM jsonb_array_elements_text(theirs.privacy_ceiling->'allowedCategories')
     ) ELSE false END
     AND theirs.privacy_ceiling->'allowedCategories' ? 'public_scene'
   ORDER BY theirs.space_id COLLATE "C"
$$;
REVOKE ALL ON FUNCTION clockgrove.player_memberships(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.player_memberships(text,text,text,text) TO clockgrove_runtime;
