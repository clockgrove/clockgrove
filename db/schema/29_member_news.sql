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

-- Each place of the world a storyteller registered for them in (30_news_signals.sql), looked at on its own:
-- `looked_through`, that place's last event looked at for news; `acted_at`, their last act known;
-- `waiting`, the latest news of each kind they were not told of yet; `warned`, when each claim of theirs now due
-- was first found so; `leased_until`, a sweep has it.
CREATE TABLE clockgrove.member_news_places (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  principal_id text NOT NULL,
  space_id text NOT NULL,
  looked_through bigint NOT NULL,
  looked_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  acted_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  waiting jsonb NOT NULL DEFAULT '{}',
  warned jsonb NOT NULL DEFAULT '{}',
  leased_until timestamptz,
  PRIMARY KEY (tenant_id, world_id, timeline_id, principal_id, space_id),
  FOREIGN KEY (tenant_id, world_id, timeline_id, principal_id) REFERENCES clockgrove.member_news ON DELETE CASCADE
);
CREATE INDEX member_news_places_looked_idx ON clockgrove.member_news_places (looked_at);
ALTER TABLE clockgrove.member_news_places ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.member_news_places FORCE ROW LEVEL SECURITY;

-- One signal each: `version` is the agreement's when it was first asked about; `space_id`, the place its
-- news is of; `told`, the latest news of each kind it stands for, so each can go stale.
CREATE TABLE clockgrove.member_news_signals (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  principal_id text NOT NULL,
  event_id text NOT NULL,
  version integer NOT NULL,
  decision jsonb NOT NULL,
  space_id text,
  told jsonb NOT NULL DEFAULT '{}',
  decided_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  -- When a post of it last succeeded. None did, as far as is known, while this is empty.
  delivered_at timestamptz,
  PRIMARY KEY (tenant_id, world_id, timeline_id, principal_id, event_id),
  FOREIGN KEY (tenant_id, world_id, timeline_id, principal_id) REFERENCES clockgrove.member_news ON DELETE CASCADE
);
ALTER TABLE clockgrove.member_news_signals ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.member_news_signals FORCE ROW LEVEL SECURITY;

-- The caller's agreement, held until the transaction ends; `opening` makes its row first. No row: they
-- hold no membership of the world. The share lock keeps that membership until then, so whoever ends it
-- finds the agreement. `used`: signals sent or waiting. `for_one`: the world was started for its
-- keeper alone, so nobody else ever acts there. `kept`: it is a private world, whose players may be asked to
-- take something back or start over.
CREATE FUNCTION clockgrove.hold_member_news(t text, w text, tl text, opening boolean)
RETURNS TABLE(version integer, agreement jsonb, used integer, for_one boolean, kept boolean)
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
    EXISTS (SELECT FROM clockgrove_birth.kept_worlds k WHERE k.tenant_id = t AND k.world_id = w AND k.entry = 'one'),
    EXISTS (SELECT FROM clockgrove_birth.kept_worlds k WHERE k.tenant_id = t AND k.world_id = w);
END $$;
REVOKE ALL ON FUNCTION clockgrove.hold_member_news(text,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.hold_member_news(text,text,text,boolean) TO clockgrove_runtime;

-- Replaces the caller's held agreement; the same choices again are no change. While it was off, or its
-- signals used up with none waiting, nothing was looked at: news starts again at the place's present, not
-- where that began. Turning it off lets go of the news that waits, and of the signals that do, which then use up nothing.
CREATE FUNCTION clockgrove.keep_member_news(t text, w text, tl text, changed jsonb) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH was AS (
    SELECT n.principal_id, n.agreement ->> 'on' = 'true' AS told, (n.agreement ->> 'limit')::integer >
        (SELECT count(*) FROM clockgrove.member_news_signals s WHERE s.tenant_id = t AND s.world_id = w
           AND s.timeline_id = tl AND s.principal_id = n.principal_id AND s.decision ->> 'status' <> 'rejected') AS more
      FROM clockgrove.member_news n
     WHERE clockgrove.has_runtime_context(t) AND n.tenant_id = t AND n.world_id = w AND n.timeline_id = tl
       AND n.principal_id = clockgrove.runtime_principal_id() AND n.agreement IS DISTINCT FROM changed
  ), places AS (
    UPDATE clockgrove.member_news_places p
       SET waiting = CASE WHEN changed ->> 'on' = 'true' THEN p.waiting ELSE '{}' END,
           looked_through = CASE WHEN was.told AND (was.more OR EXISTS (SELECT FROM clockgrove.member_news_signals s
               WHERE s.tenant_id = t AND s.world_id = w AND s.timeline_id = tl AND s.principal_id = p.principal_id
                 AND s.space_id = p.space_id AND s.decision ->> 'status' = 'delayed'))
             THEN p.looked_through
             ELSE coalesce((SELECT c.covered_head_sequence FROM clockgrove.partition_states c WHERE c.tenant_id = t
               AND c.world_id = w AND c.timeline_id = tl AND c.space_id = p.space_id), p.looked_through) END
      FROM was WHERE p.tenant_id = t AND p.world_id = w AND p.timeline_id = tl AND p.principal_id = was.principal_id
  ), dropped AS (
    DELETE FROM clockgrove.member_news_signals s
     WHERE (changed ->> 'on' = 'true') IS NOT TRUE AND s.tenant_id = t AND s.world_id = w AND s.timeline_id = tl
       AND s.principal_id IN (SELECT was.principal_id FROM was) AND s.decision ->> 'status' = 'delayed'
  )
  UPDATE clockgrove.member_news n SET version = n.version + 1, agreement = changed
    FROM was WHERE n.tenant_id = t AND n.world_id = w AND n.timeline_id = tl AND n.principal_id = was.principal_id
$$;
REVOKE ALL ON FUNCTION clockgrove.keep_member_news(text,text,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.keep_member_news(text,text,text,jsonb) TO clockgrove_runtime;

-- A member whose last membership of the world ends takes their agreement along; one whose membership of a
-- place ends, what was registered there. It runs at commit: an invitation to play replaces a watcher's
-- membership in one transaction, which ends nothing.
CREATE FUNCTION clockgrove.forget_member_news() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  DELETE FROM clockgrove.member_news n
   WHERE n.tenant_id = OLD.tenant_id AND n.world_id = OLD.world_id AND n.timeline_id = OLD.timeline_id
     AND n.principal_id = OLD.principal_id
     AND NOT EXISTS (SELECT FROM clockgrove.world_memberships m
       WHERE m.tenant_id = OLD.tenant_id AND m.world_id = OLD.world_id AND m.timeline_id = OLD.timeline_id
         AND m.principal_id = OLD.principal_id AND clockgrove.membership_in_force(m));
  DELETE FROM clockgrove.member_news_places p
   WHERE p.tenant_id = OLD.tenant_id AND p.world_id = OLD.world_id AND p.timeline_id = OLD.timeline_id
     AND p.principal_id = OLD.principal_id AND p.space_id = OLD.space_id
     AND NOT EXISTS (SELECT FROM clockgrove.world_memberships m
       WHERE m.tenant_id = OLD.tenant_id AND m.world_id = OLD.world_id AND m.timeline_id = OLD.timeline_id
         AND m.space_id = OLD.space_id AND m.principal_id = OLD.principal_id AND clockgrove.membership_in_force(m));
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.forget_member_news() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER membership_ends_news AFTER DELETE OR UPDATE ON clockgrove.world_memberships
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION clockgrove.forget_member_news();

-- A signal still waiting for a place nothing is registered in any more is never sent, so it uses up nothing.
CREATE FUNCTION clockgrove.forget_waiting_news() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  DELETE FROM clockgrove.member_news_signals s
   WHERE s.tenant_id = OLD.tenant_id AND s.world_id = OLD.world_id AND s.timeline_id = OLD.timeline_id
     AND s.principal_id = OLD.principal_id AND s.space_id = OLD.space_id AND s.decision ->> 'status' = 'delayed';
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.forget_waiting_news() FROM PUBLIC;
CREATE TRIGGER place_ends_waiting_news AFTER DELETE ON clockgrove.member_news_places
  FOR EACH ROW EXECUTE FUNCTION clockgrove.forget_waiting_news();
