-- A preference belongs to the listener across places, visits and changes of membership.
CREATE TABLE clockgrove.player_mutes (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  principal_id text NOT NULL,
  muted_id text NOT NULL CHECK (muted_id <> principal_id),
  persona_id text NOT NULL,
  name text,
  seen pg_snapshot DEFAULT pg_current_snapshot(),
  PRIMARY KEY (tenant_id, world_id, principal_id, muted_id),
  UNIQUE (tenant_id, world_id, principal_id, persona_id),
  FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove.worlds ON DELETE CASCADE
);
ALTER TABLE clockgrove.player_mutes ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.player_mutes FORCE ROW LEVEL SECURITY;

CREATE FUNCTION clockgrove.my_player_mutes(t text, w text)
RETURNS TABLE(muted_id text, persona_id text, name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT m.muted_id, m.persona_id, m.name
  FROM clockgrove.player_mutes m
  WHERE clockgrove.has_runtime_context(t) AND m.tenant_id=t AND m.world_id=w
    AND m.principal_id=clockgrove.runtime_principal_id()
$$;
REVOKE ALL ON FUNCTION clockgrove.my_player_mutes(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.my_player_mutes(text,text) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.set_player_mute(t text, w text, tl text, target text, muted boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  author_id text;
  author_name text;
  listener text := clockgrove.runtime_principal_id();
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE THEN RETURN false; END IF;
  PERFORM 1 FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.timeline_id,m.principal_id)=(t,w,tl,listener)
      AND clockgrove.membership_in_force(m) AND 'runtime:world-command'=ANY(m.grants)
      AND NOT ('actor'=ANY(m.roles))
    LIMIT 1 FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF NOT muted THEN
    DELETE FROM clockgrove.player_mutes
      WHERE (tenant_id,world_id,principal_id,persona_id)=(t,w,listener,target);
    RETURN true;
  END IF;

  -- The visitor body survives departure. Only a player with a body can be named,
  -- and multiple placements of that body during a crossing are the same player.
  WITH candidates AS (
    SELECT m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.principal_id,m.membership_id,m.persona_id
    FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.timeline_id,m.persona_id)=(t,w,tl,target)
      AND clockgrove.membership_in_force(m)
      AND 'runtime:world-command'=ANY(m.grants) AND NOT ('actor'=ANY(m.roles))
  )
  SELECT min(m.principal_id), min(
      (SELECT field#>>'{1,1}' FROM jsonb_array_elements(b.value->1) field WHERE field->>0='playerName'))
    INTO author_id, author_name
    FROM candidates m
    JOIN clockgrove.timeline_partitions p USING (tenant_id,world_id,timeline_id,space_id)
    JOIN clockgrove.partition_state_rows b USING (tenant_id,timeline_id,partition_id)
    WHERE b.collection='visitor' AND CASE WHEN b.collection='visitor' THEN b.row_key::jsonb END
        =jsonb_build_array(m.principal_id,m.membership_id,m.persona_id)
    HAVING count(DISTINCT m.principal_id)=1;
  IF author_id IS NULL OR author_id=listener THEN RETURN false; END IF;
  INSERT INTO clockgrove.player_mutes VALUES (t,w,listener,author_id,target,author_name)
    ON CONFLICT DO NOTHING;
  RETURN EXISTS (SELECT FROM clockgrove.player_mutes
    WHERE (tenant_id,world_id,principal_id,muted_id)=(t,w,listener,author_id));
END
$$;
REVOKE ALL ON FUNCTION clockgrove.set_player_mute(text,text,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.set_player_mute(text,text,text,text,boolean) TO clockgrove_runtime;

-- Only the reporter's own mute and prior receipts can establish a pre-mute citation.
CREATE FUNCTION clockgrove.report_before_mute(t text, w text, chosen text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT clockgrove.runtime_can_access(t,'public_scene') AND EXISTS (
    SELECT FROM clockgrove.player_mutes m
    JOIN clockgrove.journal_events e
      ON (e.tenant_id,e.world_id,e.principal_id)=(m.tenant_id,m.world_id,m.muted_id)
    WHERE (m.tenant_id,m.world_id,m.principal_id)=(t,w,clockgrove.runtime_principal_id())
      AND e.event_id=chosen AND (pg_visible_in_snapshot(e.transaction_id,m.seen) OR EXISTS (
        SELECT FROM clockgrove.visitor_reviews r
        WHERE (r.tenant_id,r.world_id,r.reporter,r.event_id)=(t,w,m.principal_id,chosen)
          AND r.evidence#>>'{moment,category}' <> 'gesture')))
$$;
REVOKE ALL ON FUNCTION clockgrove.report_before_mute(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.report_before_mute(text,text,text) TO clockgrove_runtime;
