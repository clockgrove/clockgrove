-- What a member agreed to be told of news while they are away (issue 2210), and what was decided for each
-- piece of it. It lives beside the world: nothing here is an event, a receipt or world state. The runtime
-- has no privilege on either table, and each function below acts only for the member whose transaction it
-- is, so neither another member nor the world owner can read it.

-- `version` counts the changes to `agreement`, their time zone, quiet hours and handle included; 0, with
-- no agreement, is a member who never made one. The rest is set while an address is registered for them
-- (30_news_signals.sql): `space_id`, where they play; `looked_through`, that place's last event looked at
-- for news; `acted_at`, their last act known; `leased_until`, a sweep has them.
CREATE TABLE clockgrove.member_news (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  principal_id text NOT NULL,
  version integer NOT NULL DEFAULT 0,
  agreement jsonb,
  space_id text,
  looked_through bigint,
  looked_at timestamptz,
  acted_at timestamptz,
  leased_until timestamptz,
  PRIMARY KEY (tenant_id, world_id, timeline_id, principal_id),
  FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id),
  CONSTRAINT member_news_agreed_check CHECK ((version = 0) = (agreement IS NULL)),
  CONSTRAINT member_news_looked_check CHECK ((space_id IS NULL) = (looked_through IS NULL)
    AND (space_id IS NULL) = (looked_at IS NULL) AND (space_id IS NULL) = (acted_at IS NULL))
);
CREATE INDEX member_news_looked_idx ON clockgrove.member_news (looked_at) WHERE space_id IS NOT NULL;
ALTER TABLE clockgrove.member_news ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.member_news FORCE ROW LEVEL SECURITY;

-- One signal each: `version` is the agreement's when it was first asked about, `kind` and `happened_at`
-- what it tells of, so it can go stale.
CREATE TABLE clockgrove.member_news_signals (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  principal_id text NOT NULL,
  event_id text NOT NULL,
  version integer NOT NULL,
  decision jsonb NOT NULL,
  kind text NOT NULL,
  happened_at timestamptz NOT NULL,
  decided_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (tenant_id, world_id, timeline_id, principal_id, event_id),
  FOREIGN KEY (tenant_id, world_id, timeline_id, principal_id) REFERENCES clockgrove.member_news ON DELETE CASCADE
);
ALTER TABLE clockgrove.member_news_signals ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.member_news_signals FORCE ROW LEVEL SECURITY;

-- The caller's agreement, held until the transaction ends; `opening` makes its row first. No row: they
-- hold no membership of the world. The share lock keeps that membership until then, so whoever ends it
-- finds the agreement. `used`: signals sent or waiting. `for_one`: the world was started for its
-- keeper alone, so nobody else ever acts there.
CREATE FUNCTION clockgrove.hold_member_news(t text, w text, tl text, opening boolean)
RETURNS TABLE(version integer, agreement jsonb, used integer, for_one boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  person text := clockgrove.runtime_principal_id();
  held clockgrove.member_news;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE THEN RETURN; END IF;
  PERFORM 1 FROM clockgrove.world_memberships m
   WHERE m.tenant_id = t AND m.world_id = w AND m.timeline_id = tl AND m.principal_id = person
     AND clockgrove.membership_in_force(m)
   LIMIT 1 FOR SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  IF opening THEN
    INSERT INTO clockgrove.member_news (tenant_id, world_id, timeline_id, principal_id)
      VALUES (t, w, tl, person) ON CONFLICT ON CONSTRAINT member_news_pkey DO NOTHING;
  END IF;
  SELECT * INTO held FROM clockgrove.member_news n
   WHERE n.tenant_id = t AND n.world_id = w AND n.timeline_id = tl AND n.principal_id = person FOR UPDATE;
  RETURN QUERY SELECT coalesce(held.version, 0), held.agreement,
    (SELECT count(*)::integer FROM clockgrove.member_news_signals s
      WHERE s.tenant_id = t AND s.world_id = w AND s.timeline_id = tl AND s.principal_id = person
        AND s.decision ->> 'status' <> 'rejected'),
    EXISTS (SELECT FROM clockgrove_birth.kept_worlds k WHERE k.tenant_id = t AND k.world_id = w AND k.entry = 'one');
END $$;
REVOKE ALL ON FUNCTION clockgrove.hold_member_news(text,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.hold_member_news(text,text,text,boolean) TO clockgrove_runtime;

-- Replaces the caller's held agreement; the same choices again are no change. While it was off, or its
-- signals used up, nothing was looked at: news starts again at the place's present, not where that began.
CREATE FUNCTION clockgrove.keep_member_news(t text, w text, tl text, changed jsonb) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  UPDATE clockgrove.member_news n SET version = n.version + 1, agreement = changed,
         looked_through = CASE WHEN n.agreement ->> 'on' = 'true' AND (n.agreement ->> 'limit')::integer >
             (SELECT count(*) FROM clockgrove.member_news_signals s WHERE s.tenant_id = t AND s.world_id = w
                AND s.timeline_id = tl AND s.principal_id = n.principal_id AND s.decision ->> 'status' <> 'rejected')
           THEN n.looked_through
           ELSE (SELECT p.covered_head_sequence FROM clockgrove.partition_states p WHERE p.tenant_id = t
             AND p.world_id = w AND p.timeline_id = tl AND p.space_id = n.space_id) END
   WHERE clockgrove.has_runtime_context(t) AND n.tenant_id = t AND n.world_id = w AND n.timeline_id = tl
     AND n.principal_id = clockgrove.runtime_principal_id() AND n.agreement IS DISTINCT FROM changed
$$;
REVOKE ALL ON FUNCTION clockgrove.keep_member_news(text,text,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.keep_member_news(text,text,text,jsonb) TO clockgrove_runtime;

-- A member whose last membership of the world ends takes their agreement along. It runs at commit:
-- an invitation to play replaces a watcher's membership in one transaction, which ends nothing.
CREATE FUNCTION clockgrove.forget_member_news() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  DELETE FROM clockgrove.member_news n
   WHERE n.tenant_id = OLD.tenant_id AND n.world_id = OLD.world_id AND n.timeline_id = OLD.timeline_id
     AND n.principal_id = OLD.principal_id
     AND NOT EXISTS (SELECT FROM clockgrove.world_memberships m
       WHERE m.tenant_id = OLD.tenant_id AND m.world_id = OLD.world_id AND m.timeline_id = OLD.timeline_id
         AND m.principal_id = OLD.principal_id AND clockgrove.membership_in_force(m));
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.forget_member_news() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER membership_ends_news AFTER DELETE OR UPDATE ON clockgrove.world_memberships
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION clockgrove.forget_member_news();
