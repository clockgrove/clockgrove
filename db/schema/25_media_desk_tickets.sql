-- A player's yes to the media desk's notice, and the tickets the world gave them (issue 1929). Each
-- row is its player's alone: the world shows them their own and nobody else learns a ticket exists.
-- `notice` is the version of the notice the player said yes to; a changed notice asks again.
CREATE TABLE clockgrove.media_desk_consents (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  principal_id text NOT NULL,
  notice text NOT NULL CHECK (notice ~ '^[0-9a-f]{64}$'),
  agreed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (tenant_id, world_id, principal_id),
  FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove.worlds(tenant_id, world_id) ON DELETE CASCADE
);
ALTER TABLE clockgrove.media_desk_consents ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.media_desk_consents FORCE ROW LEVEL SECURITY;
CREATE POLICY media_desk_consent_player ON clockgrove.media_desk_consents
  USING (clockgrove.has_runtime_context(tenant_id) AND principal_id = clockgrove.runtime_principal_id())
  WITH CHECK (clockgrove.has_runtime_context(tenant_id) AND principal_id = clockgrove.runtime_principal_id());
GRANT SELECT, INSERT, DELETE ON clockgrove.media_desk_consents TO clockgrove_runtime;

-- `state` is `checking` (given, no answer yet), `passed` (the desk's receipt named it; `item_id` is
-- the item), `refused` (the desk refused the file; `outcome` is its category) or `unchecked` (the
-- desk couldn't be reached or couldn't check it; `outcome` says which). The runtime role can't
-- change a row, so a change of state is a delete and an insert in one transaction.
CREATE TABLE clockgrove.media_desk_tickets (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  ticket_id text NOT NULL
    CHECK (ticket_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  principal_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('photo', 'sound')),
  state text NOT NULL CHECK (state IN ('checking', 'passed', 'refused', 'unchecked')),
  outcome text CHECK (outcome ~ '^[a-z][a-z-]{0,31}$'),
  item_id text
    CHECK (item_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  CHECK ((state = 'passed') = (item_id IS NOT NULL)),
  CHECK ((state IN ('refused', 'unchecked')) = (outcome IS NOT NULL)),
  PRIMARY KEY (tenant_id, world_id, ticket_id),
  FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove.worlds(tenant_id, world_id) ON DELETE CASCADE
);
CREATE INDEX media_desk_tickets_open ON clockgrove.media_desk_tickets
  (tenant_id, world_id, kind, expires_at) WHERE state = 'checking';
CREATE INDEX media_desk_tickets_by_player ON clockgrove.media_desk_tickets
  (tenant_id, world_id, principal_id, issued_at);
ALTER TABLE clockgrove.media_desk_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.media_desk_tickets FORCE ROW LEVEL SECURITY;
CREATE POLICY media_desk_ticket_player ON clockgrove.media_desk_tickets
  USING (clockgrove.has_runtime_context(tenant_id) AND principal_id = clockgrove.runtime_principal_id())
  WITH CHECK (clockgrove.has_runtime_context(tenant_id) AND principal_id = clockgrove.runtime_principal_id());
GRANT SELECT, INSERT, DELETE ON clockgrove.media_desk_tickets TO clockgrove_runtime;

-- Room for one more of a kind: whether a world moderator muted the caller, and how many items of
-- the kind (kept, or kept as words) and unexpired tickets still being checked the caller and the
-- whole world hold. Only counts leave it, and only to a caller with the tenant's runtime context.
CREATE FUNCTION clockgrove.media_desk_room(t text, w text, k text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH held AS (
    SELECT principal_id FROM clockgrove.media_desk_items
      WHERE tenant_id = t AND world_id = w AND kind = k AND state IN ('kept', 'words')
    UNION ALL
    SELECT principal_id FROM clockgrove.media_desk_tickets
      WHERE tenant_id = t AND world_id = w AND kind = k AND state = 'checking'
        AND expires_at > statement_timestamp()
  )
  SELECT jsonb_build_object(
    'muted', EXISTS (SELECT FROM clockgrove.visitor_moderator_actions a
      WHERE a.tenant_id = t AND a.world_id = w AND a.action = 'mute'
        AND a.speaker = clockgrove.runtime_principal_id()),
    'mine', (SELECT count(*) FROM held WHERE principal_id = clockgrove.runtime_principal_id()),
    'world', (SELECT count(*) FROM held))
  WHERE clockgrove.has_runtime_context(t)
$$;
REVOKE ALL ON FUNCTION clockgrove.media_desk_room(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.media_desk_room(text, text, text) TO clockgrove_runtime;
