-- Private to the start rule, including when the operator changes its limits.
ALTER TABLE clockgrove_birth.world_start_rules
  ADD COLUMN alias_salt uuid NOT NULL DEFAULT gen_random_uuid();

CREATE INDEX kept_worlds_town_idx ON clockgrove_birth.kept_worlds (tenant_id, town_world_id)
  WHERE NOT surrendered;

-- Only project a keeper alias. In particular, neither a caller-supplied identity nor
-- a caller-supplied child id can be used to look up a person's alias.
CREATE FUNCTION clockgrove.owner_worlds(t text, town text, tl text, place text,
  before_ms bigint, before_id text, page_size integer)
RETURNS TABLE(world_id text, timeline_id text, started_ms bigint, played_ms bigint, alias text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH children AS (
    SELECT k.world_id, l.timeline_id,
      floor(extract(epoch FROM w.created_at)*1000)::bigint AS started_ms,
      floor(extract(epoch FROM greatest(w.created_at, (
        SELECT max(greatest(m.committed_at,c.guest_seen_at))
          FROM clockgrove.world_memberships m
          LEFT JOIN clockgrove.member_feed_cursors c USING (tenant_id,world_id,timeline_id,principal_id)
         WHERE m.tenant_id=t AND m.world_id=k.world_id AND m.timeline_id=l.timeline_id
           AND clockgrove.membership_in_force(m) AND 'runtime:world-command'=ANY(m.grants) AND NOT ('actor'=ANY(m.roles))
      ), (
        SELECT max(d.decided_at) FROM clockgrove.authority_decisions d
         WHERE d.tenant_id=t AND d.world_id=k.world_id AND d.timeline_id=l.timeline_id
           AND d.outcome='allow' AND d.inputs->>'principalId' NOT LIKE 'system:%'
           AND NOT (d.inputs->'roles' ? 'actor')
      )))*1000)::bigint AS played_ms,
      left(encode(sha256(convert_to(jsonb_build_array(r.alias_salt,town,k.person_id)::text,'UTF8')), 'hex'),16) AS alias
    FROM clockgrove_birth.kept_worlds k
    JOIN clockgrove_birth.world_start_rules r USING (tenant_id)
    JOIN clockgrove.worlds w USING (tenant_id,world_id)
    JOIN clockgrove.timelines l USING (tenant_id,world_id)
    WHERE clockgrove.runtime_can_access(t,'operator_evidence')
      AND k.tenant_id=t AND k.town_world_id=town AND NOT k.surrendered
      AND w.lifecycle_status='ready' AND l.kind='live' AND l.state='active'
      AND EXISTS (
        SELECT FROM clockgrove.world_memberships m
        JOIN clockgrove.timelines parent USING (tenant_id,world_id,timeline_id)
        WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id)=(t,town,tl,place)
          AND parent.kind='live' AND parent.state='active'
          AND m.principal_id=clockgrove.runtime_principal_id() AND clockgrove.membership_in_force(m)
          AND 'owner'=ANY(m.roles) AND NOT ('actor'=ANY(m.roles))
          AND 'runtime:world-inspect'=ANY(m.grants) AND m.privacy_ceiling->'allowedCategories' ? 'operator_evidence')
  )
  SELECT * FROM children c
   WHERE before_ms IS NULL OR (c.played_ms,c.world_id COLLATE "C") < (before_ms,before_id)
   ORDER BY c.played_ms DESC,c.world_id COLLATE "C" DESC
   LIMIT least(greatest(page_size,0),101)
$$;
REVOKE ALL ON FUNCTION clockgrove.owner_worlds(text,text,text,text,bigint,text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.owner_worlds(text,text,text,text,bigint,text,integer) TO clockgrove_runtime;

ALTER TABLE clockgrove.inspector_accesses DROP CONSTRAINT inspector_accesses_subject_entry,
  ADD CONSTRAINT inspector_accesses_subject_entry CHECK ((subject = 'agent-runs' AND entry_id IN ('rerun','private-worlds')) OR (((subject = ANY (ARRAY['event'::text, 'scheduled-action'::text, 'usage-webhook'::text, 'usage-budget'::text, 'usage-admission-hook'::text, 'world-mode'::text, 'preview-activity'::text, 'world-offer'::text, 'world-graph'::text, 'decision-cognition'::text, 'counterfactual-why'::text, 'preview-comparison'::text, 'actor-household'::text, 'rule-firing'::text])) = (entry_id IS NOT NULL))));
