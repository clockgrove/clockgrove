-- What a member agreed to be told of news while they are away (issue 2210), and what was decided for each
-- piece of it. It lives beside the world: nothing here is an event, a receipt or world state. The runtime
-- has no privilege on either table, and each function below acts only for the member whose transaction it
-- is, so neither another member nor the world owner can read it.

-- `version` counts the changes to `agreement`, their time zone, quiet hours and handle included; 0, with
-- no agreement, is a member who never made one.
CREATE TABLE clockgrove.member_news (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  principal_id text NOT NULL,
  version integer NOT NULL DEFAULT 0,
  agreement jsonb,
  PRIMARY KEY (tenant_id, world_id, timeline_id, principal_id),
  FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id),
  CONSTRAINT member_news_agreed_check CHECK ((version = 0) = (agreement IS NULL))
);
ALTER TABLE clockgrove.member_news ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.member_news FORCE ROW LEVEL SECURITY;

-- One signal each: `version` is the agreement's when it was first asked about.
CREATE TABLE clockgrove.member_news_signals (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  principal_id text NOT NULL,
  event_id text NOT NULL,
  version integer NOT NULL,
  decision jsonb NOT NULL,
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

-- Replaces the caller's held agreement; the same choices again are no change.
CREATE FUNCTION clockgrove.keep_member_news(t text, w text, tl text, changed jsonb) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  UPDATE clockgrove.member_news n SET version = n.version + 1, agreement = changed
   WHERE clockgrove.has_runtime_context(t) AND n.tenant_id = t AND n.world_id = w AND n.timeline_id = tl
     AND n.principal_id = clockgrove.runtime_principal_id() AND n.agreement IS DISTINCT FROM changed
$$;
REVOKE ALL ON FUNCTION clockgrove.keep_member_news(text,text,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.keep_member_news(text,text,text,jsonb) TO clockgrove_runtime;

-- What was decided for the caller about one event, if anything was kept.
CREATE FUNCTION clockgrove.member_news_signal(t text, w text, tl text, event text)
RETURNS TABLE(version integer, decision jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT s.version, s.decision FROM clockgrove.member_news_signals s
   WHERE clockgrove.has_runtime_context(t) AND s.tenant_id = t AND s.world_id = w AND s.timeline_id = tl
     AND s.principal_id = clockgrove.runtime_principal_id() AND s.event_id = event
$$;
REVOKE ALL ON FUNCTION clockgrove.member_news_signal(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.member_news_signal(text,text,text,text) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.keep_member_news_signal(t text, w text, tl text, event text, asked integer, decided jsonb)
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  INSERT INTO clockgrove.member_news_signals (tenant_id, world_id, timeline_id, principal_id, event_id, version, decision)
    SELECT t, w, tl, clockgrove.runtime_principal_id(), event, asked, decided WHERE clockgrove.has_runtime_context(t)
    ON CONFLICT ON CONSTRAINT member_news_signals_pkey DO UPDATE SET decision = excluded.decision
$$;
REVOKE ALL ON FUNCTION clockgrove.keep_member_news_signal(text,text,text,text,integer,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.keep_member_news_signal(text,text,text,text,integer,jsonb) TO clockgrove_runtime;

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
