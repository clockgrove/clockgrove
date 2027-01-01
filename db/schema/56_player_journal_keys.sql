-- Deliberately outside timeline snapshots, forks and undo. A world has one
-- destruction point for all journal contributions by the same principal.
CREATE TABLE clockgrove.player_journal_keys (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  principal_id text NOT NULL,
  kek_id text NOT NULL CHECK (kek_id ~ '^[a-z0-9-]{1,64}$'),
  wrapped_key bytea NOT NULL CHECK (octet_length(wrapped_key) = 61),
  PRIMARY KEY (tenant_id, world_id, principal_id),
  FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove.worlds ON DELETE CASCADE
);
ALTER TABLE clockgrove.player_journal_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.player_journal_keys FORCE ROW LEVEL SECURITY;
CREATE FUNCTION clockgrove.owns_player_journal_key(t text, w text, p text) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO 'pg_catalog', 'clockgrove' AS $$
  SELECT p = clockgrove.runtime_principal_id() AND EXISTS (
      SELECT 1 FROM clockgrove.world_memberships m
      JOIN clockgrove.timelines l USING (tenant_id, world_id, timeline_id)
      WHERE m.tenant_id=t AND m.world_id=w AND m.principal_id=p
        AND l.kind='live' AND l.retired_at IS NULL AND clockgrove.membership_in_force(m)
        AND 'runtime:world-command'=ANY(m.grants)
        AND ((clockgrove.runtime_can_access(t, 'public_scene')
              AND m.privacy_ceiling->'allowedCategories' ? 'public_scene')
          OR (clockgrove.runtime_can_access(t, 'conversation')
              AND m.privacy_ceiling->'allowedCategories' ? 'conversation'))
      FOR SHARE OF m
    )
$$;
REVOKE ALL ON FUNCTION clockgrove.owns_player_journal_key(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.owns_player_journal_key(text,text,text) TO clockgrove_runtime;
CREATE POLICY own_journal_key ON clockgrove.player_journal_keys
  USING (clockgrove.owns_player_journal_key(tenant_id, world_id, principal_id));
GRANT SELECT, INSERT ON clockgrove.player_journal_keys TO clockgrove_runtime;
