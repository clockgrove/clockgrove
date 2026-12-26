-- Signals of news to a storyteller that is not connected (issue 2086): where one is registered for a
-- member, and what is still to be sent. It lives beside the world with the agreement (29_member_news.sql)
-- and goes with it. The runtime has no privilege on any table here; each function acts only for the member
-- whose transaction it is, but for the three the cron and the world's own clock ask, which name members,
-- places and sealed addresses and tell nothing else.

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

-- What each signal told of, where, and when it was decided, so it can go stale. Nothing sent signals yet, so
-- one that still waited had nobody to go to.
ALTER TABLE clockgrove.member_news_signals ADD COLUMN space_id text;
ALTER TABLE clockgrove.member_news_signals ADD COLUMN told jsonb NOT NULL DEFAULT '{}';
ALTER TABLE clockgrove.member_news_signals ADD COLUMN decided_at timestamptz NOT NULL DEFAULT '-infinity';
ALTER TABLE clockgrove.member_news_signals ALTER COLUMN decided_at SET DEFAULT statement_timestamp();
DELETE FROM clockgrove.member_news_signals WHERE decision ->> 'status' = 'delayed';

-- Replaces the caller's held agreement; the same choices again are no change. While it was off, or its
-- signals used up with none waiting, nothing was looked at: news starts again at the place's present, not
-- where that began. Turning it off lets go of the news that waits, and of the signals that do, which then use up nothing.
CREATE OR REPLACE FUNCTION clockgrove.keep_member_news(t text, w text, tl text, changed jsonb) RETURNS void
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

-- A member whose last membership of the world ends takes their agreement along; one whose membership of a
-- place ends, what was registered there. It runs at commit: an invitation to play replaces a watcher's
-- membership in one transaction, which ends nothing.
CREATE OR REPLACE FUNCTION clockgrove.forget_member_news() RETURNS trigger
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

DROP FUNCTION clockgrove.member_news_signal(text,text,text,text);
DROP FUNCTION clockgrove.keep_member_news_signal(text,text,text,text,integer,jsonb);

-- One row for each address a storyteller registered for the member in a place. `address` is the digest of
-- its URL; the URL and signing secret are in `sealed`, new with each registration, which begins with the id
-- of the ARTIFACT_KEYRING key that opens it. `signal_id`: the signal it is still to be sent, tried
-- `attempts` times and next at `attempt_at`.
CREATE TABLE clockgrove.member_news_addresses (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  principal_id text NOT NULL,
  space_id text NOT NULL,
  address text NOT NULL CONSTRAINT member_news_addresses_address_check CHECK (address ~ '^[0-9a-f]{64}$'),
  subscription_id text NOT NULL CONSTRAINT member_news_addresses_subscription_check CHECK (length(subscription_id) <= 64),
  sealed text NOT NULL CONSTRAINT member_news_addresses_sealed_check CHECK (length(sealed) <= 8192),
  signal_id text,
  attempts integer NOT NULL DEFAULT 0,
  attempt_at timestamptz,
  PRIMARY KEY (tenant_id, world_id, timeline_id, principal_id, space_id, address),
  FOREIGN KEY (tenant_id, world_id, timeline_id, principal_id, space_id) REFERENCES clockgrove.member_news_places ON DELETE CASCADE,
  CONSTRAINT member_news_addresses_owed_check CHECK ((signal_id IS NULL) = (attempt_at IS NULL))
);
ALTER TABLE clockgrove.member_news_addresses ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.member_news_addresses FORCE ROW LEVEL SECURITY;

-- Everything decided for the caller: at most 256 signals sent or waiting, and those refused lately.
CREATE FUNCTION clockgrove.member_news_decisions(t text, w text, tl text)
RETURNS TABLE(event_id text, version integer, decision jsonb, space_id text, told jsonb, decided_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT s.event_id, s.version, s.decision, s.space_id, s.told, s.decided_at FROM clockgrove.member_news_signals s
   WHERE clockgrove.has_runtime_context(t) AND s.tenant_id = t AND s.world_id = w AND s.timeline_id = tl
     AND s.principal_id = clockgrove.runtime_principal_id()
$$;
REVOKE ALL ON FUNCTION clockgrove.member_news_decisions(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.member_news_decisions(text,text,text) TO clockgrove_runtime;

-- Keeps a decision for the caller. One approved now is owed to each of their addresses in its place, instead
-- of any signal still owed: a signal says only that there is news, so the newest says it all. A refusal is
-- let go `stale_hours` after it was made: the news is stale by then, and asked again it is refused for that.
-- Nothing is kept once nothing is registered in the place: it would use up a signal that nobody is sent. The
-- lock holds off whoever ends the last registration, whose trigger then finds what was kept.
CREATE FUNCTION clockgrove.keep_member_news_signal(t text, w text, tl text, s text, event text, asked integer, decided jsonb,
  news jsonb, at timestamptz, stale_hours integer)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  person text := clockgrove.runtime_principal_id();
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE THEN RETURN; END IF;
  PERFORM 1 FROM clockgrove.member_news_places p WHERE p.tenant_id = t AND p.world_id = w AND p.timeline_id = tl
    AND p.principal_id = person AND p.space_id = s FOR KEY SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  INSERT INTO clockgrove.member_news_signals (tenant_id, world_id, timeline_id, principal_id, event_id, version, decision, space_id, told)
    VALUES (t, w, tl, person, event, asked, decided, s, news)
    ON CONFLICT ON CONSTRAINT member_news_signals_pkey DO UPDATE
      SET decision = excluded.decision, told = excluded.told, decided_at = excluded.decided_at;
  DELETE FROM clockgrove.member_news_signals g WHERE g.tenant_id = t AND g.world_id = w AND g.timeline_id = tl
    AND g.principal_id = person AND g.decision ->> 'status' = 'rejected'
    AND g.decided_at < statement_timestamp() - make_interval(hours => stale_hours);
  IF decided ->> 'status' = 'approved' THEN
    UPDATE clockgrove.member_news_addresses a SET signal_id = event, attempts = 0, attempt_at = at
     WHERE a.tenant_id = t AND a.world_id = w AND a.timeline_id = tl AND a.principal_id = person AND a.space_id = s;
  END IF;
END $$;
REVOKE ALL ON FUNCTION clockgrove.keep_member_news_signal(text,text,text,text,text,integer,jsonb,jsonb,timestamptz,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.keep_member_news_signal(text,text,text,text,text,integer,jsonb,jsonb,timestamptz,integer) TO clockgrove_runtime;

-- Registers an address for the caller in a place, or replaces what was registered there. News of a place
-- starts at its present when the first one is: what happened before is no news, and what waits by a later
-- one still does. 'full': they have as many addresses as anyone may, and nothing changed. 'refused': they
-- hold no membership there, or it is a branch, which nothing leaves.
CREATE FUNCTION clockgrove.register_member_news_address(t text, w text, tl text, s text, place text, handle text, kept text)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  person text := clockgrove.runtime_principal_id();
  head bigint;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE THEN RETURN 'refused'; END IF;
  PERFORM 1 FROM clockgrove.world_memberships m
   WHERE m.tenant_id = t AND m.world_id = w AND m.timeline_id = tl AND m.space_id = s AND m.principal_id = person
     AND clockgrove.membership_in_force(m)
   FOR SHARE;
  IF NOT FOUND THEN RETURN 'refused'; END IF;
  SELECT p.covered_head_sequence INTO head FROM clockgrove.partition_states p
    JOIN clockgrove.timelines l USING (tenant_id, world_id, timeline_id)
   WHERE p.tenant_id = t AND p.world_id = w AND p.timeline_id = tl AND p.space_id = s
     AND l.kind = 'live' AND l.state = 'active';
  IF NOT FOUND THEN RETURN 'refused'; END IF;
  INSERT INTO clockgrove.member_news (tenant_id, world_id, timeline_id, principal_id)
    VALUES (t, w, tl, person) ON CONFLICT ON CONSTRAINT member_news_pkey DO NOTHING;
  PERFORM 1 FROM clockgrove.member_news n
   WHERE n.tenant_id = t AND n.world_id = w AND n.timeline_id = tl AND n.principal_id = person FOR UPDATE;
  -- Decision: 8 in all their places, more apps than one person plays a world from.
  IF (SELECT count(*) FROM clockgrove.member_news_addresses a WHERE a.tenant_id = t AND a.world_id = w
        AND a.timeline_id = tl AND a.principal_id = person AND (a.space_id, a.address) <> (s, place)) >= 8 THEN
    RETURN 'full';
  END IF;
  INSERT INTO clockgrove.member_news_places (tenant_id, world_id, timeline_id, principal_id, space_id, looked_through)
    VALUES (t, w, tl, person, s, head) ON CONFLICT ON CONSTRAINT member_news_places_pkey DO NOTHING;
  INSERT INTO clockgrove.member_news_addresses (tenant_id, world_id, timeline_id, principal_id, space_id, address, subscription_id, sealed)
    VALUES (t, w, tl, person, s, place, handle, kept)
    ON CONFLICT ON CONSTRAINT member_news_addresses_pkey DO UPDATE
      SET subscription_id = excluded.subscription_id, sealed = excluded.sealed;
  RETURN 'registered';
END $$;
REVOKE ALL ON FUNCTION clockgrove.register_member_news_address(text,text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.register_member_news_address(text,text,text,text,text,text,text) TO clockgrove_runtime;

-- The caller's own addresses in a place.
CREATE FUNCTION clockgrove.member_news_addresses_of(t text, w text, tl text, s text)
RETURNS TABLE(address text, subscription_id text, sealed text, signal_id text, attempts integer, attempt_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT a.address, a.subscription_id, a.sealed, a.signal_id, a.attempts, a.attempt_at FROM clockgrove.member_news_addresses a
   WHERE clockgrove.has_runtime_context(t) AND a.tenant_id = t AND a.world_id = w AND a.timeline_id = tl
     AND a.principal_id = clockgrove.runtime_principal_id() AND a.space_id = s
$$;
REVOKE ALL ON FUNCTION clockgrove.member_news_addresses_of(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.member_news_addresses_of(text,text,text,text) TO clockgrove_runtime;

-- Ends one of the caller's registrations; false when they have none of that name. With `kept`, only while
-- it is still the registration sealed so: one made again meanwhile is another.
CREATE FUNCTION clockgrove.forget_member_news_address(t text, w text, tl text, handle text, kept text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  person text := clockgrove.runtime_principal_id();
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE THEN RETURN false; END IF;
  PERFORM 1 FROM clockgrove.member_news n
   WHERE n.tenant_id = t AND n.world_id = w AND n.timeline_id = tl AND n.principal_id = person FOR UPDATE;
  DELETE FROM clockgrove.member_news_addresses a WHERE a.tenant_id = t AND a.world_id = w AND a.timeline_id = tl
    AND a.principal_id = person AND a.subscription_id = handle AND (kept IS NULL OR a.sealed = kept);
  IF NOT FOUND THEN RETURN false; END IF;
  DELETE FROM clockgrove.member_news_places p
   WHERE p.tenant_id = t AND p.world_id = w AND p.timeline_id = tl AND p.principal_id = person
     AND NOT EXISTS (SELECT FROM clockgrove.member_news_addresses a WHERE a.tenant_id = t AND a.world_id = w
       AND a.timeline_id = tl AND a.principal_id = person AND a.space_id = p.space_id);
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION clockgrove.forget_member_news_address(text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.forget_member_news_address(text,text,text,text,text) TO clockgrove_runtime;

-- After a try to send the caller's address its signal `event`: `again` is when to try next, or NULL when
-- it is done with. A newer signal owed meanwhile stays, and so does what a new registration there is owed.
CREATE FUNCTION clockgrove.settle_member_news_address(t text, w text, tl text, s text, place text, kept text, event text, again timestamptz)
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  UPDATE clockgrove.member_news_addresses a
     SET signal_id = CASE WHEN again IS NOT NULL THEN a.signal_id END, attempt_at = again, attempts = a.attempts + 1
   WHERE clockgrove.has_runtime_context(t) AND a.tenant_id = t AND a.world_id = w AND a.timeline_id = tl
     AND a.principal_id = clockgrove.runtime_principal_id() AND a.space_id = s AND a.address = place
     AND a.sealed = kept AND a.signal_id = event
$$;
REVOKE ALL ON FUNCTION clockgrove.settle_member_news_address(text,text,text,text,text,text,text,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.settle_member_news_address(text,text,text,text,text,text,text,timestamptz) TO clockgrove_runtime;

-- Up to `lim` addresses whose seal is like one of `old`, for the cron to seal again under the current key.
CREATE FUNCTION clockgrove.member_news_addresses_to_reseal(old text[], lim integer)
RETURNS TABLE(tenant_id text, principal_id text, world_id text, timeline_id text, sealed text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT a.tenant_id, a.principal_id, a.world_id, a.timeline_id, a.sealed FROM clockgrove.member_news_addresses a
   WHERE a.sealed LIKE ANY (old) LIMIT greatest(lim, 0)
$$;
REVOKE ALL ON FUNCTION clockgrove.member_news_addresses_to_reseal(text[],integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.member_news_addresses_to_reseal(text[],integer) TO clockgrove_runtime;

-- The caller's address sealed as `kept` is now sealed as `anew`; one registered again meanwhile is not.
CREATE FUNCTION clockgrove.reseal_member_news_address(t text, w text, tl text, kept text, anew text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  UPDATE clockgrove.member_news_addresses a SET sealed = anew
   WHERE clockgrove.has_runtime_context(t) AND a.tenant_id = t AND a.world_id = w AND a.timeline_id = tl
     AND a.principal_id = clockgrove.runtime_principal_id() AND a.sealed = kept
$$;
REVOKE ALL ON FUNCTION clockgrove.reseal_member_news_address(text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.reseal_member_news_address(text,text,text,text,text) TO clockgrove_runtime;

-- The caller's news of a place was looked at through its event `through`, `news` of it still waits to be told
-- (none, if they turned it off meanwhile), `claims` of theirs are due (NULL: not looked at), and the sweep is
-- done with it.
CREATE FUNCTION clockgrove.member_news_looked(t text, w text, tl text, s text, through bigint, news jsonb, claims jsonb) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  UPDATE clockgrove.member_news_places p SET looked_through = greatest(p.looked_through, through), leased_until = NULL,
         waiting = CASE WHEN n.agreement ->> 'on' = 'true' THEN news ELSE '{}' END,
         warned = coalesce(claims, p.warned)
    FROM clockgrove.member_news n
   WHERE clockgrove.has_runtime_context(t) AND p.tenant_id = t AND p.world_id = w AND p.timeline_id = tl
     AND p.principal_id = clockgrove.runtime_principal_id() AND p.space_id = s
     AND (n.tenant_id, n.world_id, n.timeline_id, n.principal_id) = (p.tenant_id, p.world_id, p.timeline_id, p.principal_id)
$$;
REVOKE ALL ON FUNCTION clockgrove.member_news_looked(text,text,text,text,bigint,jsonb,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.member_news_looked(text,text,text,text,bigint,jsonb,jsonb) TO clockgrove_runtime;

-- Hands the cron up to `lim` places of members to look at, longest unlooked-at first, and none this sweep
-- (`since`) already had: they agreed, have done nothing since `away`, and either something happened there,
-- news of it waits or a claim of theirs may be due, which time brings with no event, and they have signals
-- left, or a signal waits or is owed by `at`. The lease outlasts a sweep's 75 seconds.
CREATE FUNCTION clockgrove.due_member_news(since timestamptz, at timestamptz, away timestamptz, lim integer)
RETURNS TABLE(tenant_id text, principal_id text, world_id text, timeline_id text, space_id text, looked_through text,
  acted_at timestamptz, waiting jsonb, warned jsonb)
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH due AS (
    SELECT p.tenant_id, p.world_id, p.timeline_id, p.principal_id, p.space_id FROM clockgrove.member_news_places p
      JOIN clockgrove.member_news n USING (tenant_id, world_id, timeline_id, principal_id)
     WHERE p.looked_at < since AND n.agreement ->> 'on' = 'true'
       AND p.acted_at <= away AND (p.leased_until IS NULL OR p.leased_until <= statement_timestamp())
       AND (((p.waiting <> '{}' OR n.agreement -> 'kinds' ? 'claim' OR EXISTS (SELECT FROM clockgrove.partition_states c WHERE c.tenant_id = p.tenant_id
              AND c.world_id = p.world_id AND c.timeline_id = p.timeline_id AND c.space_id = p.space_id
              AND c.covered_head_sequence > p.looked_through))
          AND (n.agreement ->> 'limit')::integer > (SELECT count(*) FROM clockgrove.member_news_signals s
            WHERE s.tenant_id = p.tenant_id AND s.world_id = p.world_id AND s.timeline_id = p.timeline_id
              AND s.principal_id = p.principal_id AND s.decision ->> 'status' <> 'rejected'))
         OR EXISTS (SELECT FROM clockgrove.member_news_signals s WHERE s.tenant_id = p.tenant_id AND s.world_id = p.world_id
              AND s.timeline_id = p.timeline_id AND s.principal_id = p.principal_id AND s.space_id = p.space_id
              AND s.decision ->> 'status' = 'delayed')
         OR EXISTS (SELECT FROM clockgrove.member_news_addresses a WHERE a.tenant_id = p.tenant_id AND a.world_id = p.world_id
              AND a.timeline_id = p.timeline_id AND a.principal_id = p.principal_id AND a.space_id = p.space_id
              AND a.attempt_at <= at))
       AND NOT EXISTS (SELECT FROM clockgrove.authority_decisions d WHERE d.tenant_id = p.tenant_id AND d.world_id = p.world_id
              AND d.decided_at > away AND d.outcome = 'allow' AND d.inputs ->> 'principalId' = p.principal_id)
     ORDER BY p.looked_at LIMIT greatest(lim, 0) FOR UPDATE OF p SKIP LOCKED
  )
  UPDATE clockgrove.member_news_places p
     SET looked_at = statement_timestamp(), leased_until = statement_timestamp() + interval '2 minutes',
         acted_at = greatest(p.acted_at, (SELECT max(d.decided_at) FROM clockgrove.authority_decisions d
           WHERE d.tenant_id = p.tenant_id AND d.world_id = p.world_id AND d.decided_at > p.looked_at
             AND d.outcome = 'allow' AND d.inputs ->> 'principalId' = p.principal_id))
    FROM due WHERE (p.tenant_id, p.world_id, p.timeline_id, p.principal_id, p.space_id)
      = (due.tenant_id, due.world_id, due.timeline_id, due.principal_id, due.space_id)
  RETURNING p.tenant_id, p.principal_id, p.world_id, p.timeline_id, p.space_id, p.looked_through::text, p.acted_at, p.waiting, p.warned
$$;
REVOKE ALL ON FUNCTION clockgrove.due_member_news(timestamptz,timestamptz,timestamptz,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.due_member_news(timestamptz,timestamptz,timestamptz,integer) TO clockgrove_runtime;

-- Whether a member with an address agreed to be told of any of `kinds` in this world and has signals left.
CREATE FUNCTION clockgrove.world_awaits_news(t text, w text, kinds text[]) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT EXISTS (SELECT FROM clockgrove.member_news n
    WHERE clockgrove.has_runtime_context(t) AND n.tenant_id = t AND n.world_id = w
      AND EXISTS (SELECT FROM clockgrove.member_news_places p WHERE p.tenant_id = t AND p.world_id = w
        AND p.timeline_id = n.timeline_id AND p.principal_id = n.principal_id)
      AND n.agreement ->> 'on' = 'true' AND n.agreement -> 'kinds' ?| kinds
      AND (n.agreement ->> 'limit')::integer > (SELECT count(*) FROM clockgrove.member_news_signals s
        WHERE s.tenant_id = t AND s.world_id = w AND s.timeline_id = n.timeline_id AND s.principal_id = n.principal_id
          AND s.decision ->> 'status' <> 'rejected'))
$$;
REVOKE ALL ON FUNCTION clockgrove.world_awaits_news(text,text,text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.world_awaits_news(text,text,text[]) TO clockgrove_runtime;

-- A deleted world takes its members' addresses along.
CREATE OR REPLACE FUNCTION clockgrove.delete_kept_worlds(t text, doomed text[]) RETURNS void
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  WITH d1 AS (DELETE FROM clockgrove.actor_activation_policies WHERE tenant_id = t AND world_id = ANY (doomed)),
  d2 AS (DELETE FROM clockgrove.actor_activations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d3 AS (DELETE FROM clockgrove.actor_beliefs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d4 AS (DELETE FROM clockgrove.actor_document_versions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d5 AS (DELETE FROM clockgrove.actor_documents WHERE tenant_id = t AND world_id = ANY (doomed)),
  d6 AS (DELETE FROM clockgrove.actor_mute_changes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d7 AS (DELETE FROM clockgrove.actor_mutes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d8 AS (DELETE FROM clockgrove.actor_policy_bindings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d9 AS (DELETE FROM clockgrove.actor_policy_retirements WHERE tenant_id = t AND world_id = ANY (doomed)),
  d10 AS (DELETE FROM clockgrove.actor_process_segments WHERE tenant_id = t AND process_id IN (SELECT process_id FROM clockgrove.actor_processes WHERE tenant_id = t AND world_id = ANY (doomed))),
  d11 AS (DELETE FROM clockgrove.actor_processes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d12 AS (DELETE FROM clockgrove.actor_relationships WHERE tenant_id = t AND world_id = ANY (doomed)),
  d13 AS (DELETE FROM clockgrove.actor_reply_shadow WHERE tenant_id = t AND world_id = ANY (doomed)),
  d14 AS (DELETE FROM clockgrove.agent_runs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d15 AS (DELETE FROM clockgrove.artifact_data_keys WHERE tenant_id = t AND world_id = ANY (doomed)),
  d16 AS (DELETE FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed)),
  d17 AS (DELETE FROM clockgrove.artifact_tombstones WHERE tenant_id = t AND world_id = ANY (doomed)),
  d18 AS (DELETE FROM clockgrove.authoring_workflow_events WHERE tenant_id = t AND authority_decision_id IN (SELECT authority_decision_id FROM clockgrove.authority_decisions WHERE tenant_id = t AND world_id = ANY (doomed))),
  d19 AS (DELETE FROM clockgrove.authoring_workflow_transitions WHERE tenant_id = t AND run_id IN (SELECT run_id FROM clockgrove.authoring_workflows WHERE tenant_id = t AND world_id = ANY (doomed))),
  d20 AS (DELETE FROM clockgrove.authoring_workflows WHERE tenant_id = t AND world_id = ANY (doomed)),
  d21 AS (DELETE FROM clockgrove.authority_decisions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d22 AS (DELETE FROM clockgrove.changeset_applications WHERE tenant_id = t AND (branch_timeline_id, changeset_id) IN (SELECT branch_timeline_id, changeset_id FROM clockgrove.changesets WHERE tenant_id = t AND world_id = ANY (doomed))),
  d23 AS (DELETE FROM clockgrove.changesets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d24 AS (DELETE FROM clockgrove.channel_bindings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d25 AS (DELETE FROM clockgrove.clock_admissions WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d26 AS (DELETE FROM clockgrove.cognitive_embeddings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d27 AS (DELETE FROM clockgrove.cognitive_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d28 AS (DELETE FROM clockgrove.cognitive_search WHERE tenant_id = t AND world_id = ANY (doomed)),
  d29 AS (DELETE FROM clockgrove.command_receipts WHERE tenant_id = t AND target_address ->> 'worldId' = ANY (doomed)),
  d30 AS (DELETE FROM clockgrove.compiled_policy_artifacts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d31 AS (DELETE FROM clockgrove.consolidation_jobs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d32 AS (DELETE FROM clockgrove.consolidation_wake_inputs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d33 AS (DELETE FROM clockgrove.context_manifests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d34 AS (DELETE FROM clockgrove.conversation_messages WHERE tenant_id = t AND (content_artifact_id, privacy_class) IN (SELECT artifact_id, privacy_class FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed))),
  d35 AS (DELETE FROM clockgrove.conversation_participants WHERE tenant_id = t AND session_id IN (SELECT session_id FROM clockgrove.conversation_sessions WHERE tenant_id = t AND world_id = ANY (doomed))),
  d36 AS (DELETE FROM clockgrove.conversation_sessions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d37 AS (DELETE FROM clockgrove.conversation_turn_fibers WHERE tenant_id = t AND world_id = ANY (doomed)),
  d38 AS (DELETE FROM clockgrove.conversation_turns WHERE tenant_id = t AND (session_id, input_sequence) IN (SELECT session_id, sequence FROM clockgrove.conversation_messages WHERE tenant_id = t AND (content_artifact_id, privacy_class) IN (SELECT artifact_id, privacy_class FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed)))),
  d39 AS (DELETE FROM clockgrove.decision_call_recoveries WHERE tenant_id = t AND world_id = ANY (doomed)),
  d40 AS (DELETE FROM clockgrove.decision_calls WHERE tenant_id = t AND world_id = ANY (doomed)),
  d41 AS (DELETE FROM clockgrove.decision_cognition_reads WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d42 AS (DELETE FROM clockgrove.decision_utility_inputs WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d43 AS (DELETE FROM clockgrove.deliveries WHERE tenant_id = t AND world_id = ANY (doomed)),
  d44 AS (DELETE FROM clockgrove.delivery_consent WHERE tenant_id = t AND world_id = ANY (doomed)),
  d45 AS (DELETE FROM clockgrove.delivery_sink_receipts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d46 AS (DELETE FROM clockgrove.document_change_sets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d47 AS (DELETE FROM clockgrove.effect_approvals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d48 AS (DELETE FROM clockgrove.effect_attempts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d49 AS (DELETE FROM clockgrove.effect_intents WHERE tenant_id = t AND world_id = ANY (doomed)),
  d50 AS (DELETE FROM clockgrove.effect_resolutions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d51 AS (DELETE FROM clockgrove.embedding_routes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d52 AS (DELETE FROM clockgrove.embedding_sweeps WHERE tenant_id = t AND world_id = ANY (doomed)),
  d53 AS (DELETE FROM clockgrove.event_dispatches WHERE tenant_id = t AND world_id = ANY (doomed)),
  d54 AS (DELETE FROM clockgrove.events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d55 AS (DELETE FROM clockgrove.feature_model_calls WHERE tenant_id = t AND world_id = ANY (doomed)),
  d56 AS (DELETE FROM clockgrove.field_guide_operations WHERE tenant_id = t AND proposal_artifact_id IN (SELECT artifact_id FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed))),
  d57 AS (DELETE FROM clockgrove.fork_manifests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d58 AS (DELETE FROM clockgrove.graph_claims WHERE tenant_id = t AND world_id = ANY (doomed)),
  d59 AS (DELETE FROM clockgrove.graph_edges WHERE tenant_id = t AND world_id = ANY (doomed)),
  d60 AS (DELETE FROM clockgrove.graph_evidence WHERE tenant_id = t AND world_id = ANY (doomed)),
  d61 AS (DELETE FROM clockgrove.graph_nodes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d62 AS (DELETE FROM clockgrove.graph_proposal_decisions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d63 AS (DELETE FROM clockgrove.graph_proposals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d64 AS (DELETE FROM clockgrove.graph_provider_refusals WHERE tenant_id = t AND request_id IN (SELECT request_id FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed))),
  d65 AS (DELETE FROM clockgrove.ingestion_chunks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d66 AS (DELETE FROM clockgrove.ingestion_deletions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d67 AS (DELETE FROM clockgrove.ingestion_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d68 AS (DELETE FROM clockgrove.ingestion_reconcile_picks WHERE tenant_id = t AND request_id IN (SELECT request_id FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed))),
  d69 AS (DELETE FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d70 AS (DELETE FROM clockgrove.inspector_accesses WHERE tenant_id = t AND world_id = ANY (doomed)),
  d71 AS (DELETE FROM clockgrove.mcp_bindings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d72 AS (DELETE FROM clockgrove.mcp_installations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d73 AS (DELETE FROM clockgrove.mcp_read_admissions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d74 AS (DELETE FROM clockgrove.mcp_read_retry_refusals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d75 AS (DELETE FROM clockgrove.mcp_read_switches WHERE tenant_id = t AND world_id = ANY (doomed)),
  d76 AS (DELETE FROM clockgrove.mcp_read_turn_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d77 AS (DELETE FROM clockgrove.media_deletions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d78 AS (DELETE FROM clockgrove.media_desk_consents WHERE tenant_id = t AND world_id = ANY (doomed)),
  d79_gone AS (DELETE FROM clockgrove.media_desk_gone WHERE tenant_id = t AND world_id = ANY (doomed)),
  d79 AS (DELETE FROM clockgrove.media_desk_items WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80 AS (DELETE FROM clockgrove.media_desk_tickets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_addresses AS (DELETE FROM clockgrove.member_news_addresses WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_news AS (DELETE FROM clockgrove.member_news WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_places AS (DELETE FROM clockgrove.member_news_places WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_signals AS (DELETE FROM clockgrove.member_news_signals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d81 AS (DELETE FROM clockgrove.media_forgettings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d82 AS (DELETE FROM clockgrove.media_forgotten_runs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d82_writings AS (DELETE FROM clockgrove.media_writings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d83 AS (DELETE FROM clockgrove.member_feed_cursors WHERE tenant_id = t AND world_id = ANY (doomed)),
  d84 AS (DELETE FROM clockgrove.model_breaker_transitions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d85 AS (DELETE FROM clockgrove.model_calls WHERE tenant_id = t AND world_id = ANY (doomed)),
  d86 AS (DELETE FROM clockgrove.model_delivery_heads WHERE tenant_id = t AND world_id = ANY (doomed)),
  d87 AS (DELETE FROM clockgrove.moderation_case_audit WHERE tenant_id = t AND world_id = ANY (doomed)),
  d88 AS (DELETE FROM clockgrove.moderation_case_evidence WHERE tenant_id = t AND world_id = ANY (doomed)),
  d89 AS (DELETE FROM clockgrove.moderation_case_grants WHERE tenant_id = t AND world_id = ANY (doomed)),
  d90 AS (DELETE FROM clockgrove.moderation_case_keys WHERE tenant_id = t AND world_id = ANY (doomed)),
  d91 AS (DELETE FROM clockgrove.moderation_case_widenings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d92 AS (DELETE FROM clockgrove.moderation_cases WHERE tenant_id = t AND world_id = ANY (doomed)),
  d93 AS (DELETE FROM clockgrove.moderation_eval_label_settings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d94 AS (DELETE FROM clockgrove.moderation_eval_labels WHERE tenant_id = t AND world_id = ANY (doomed)),
  d95 AS (DELETE FROM clockgrove.moderation_legal_holds WHERE tenant_id = t AND world_id = ANY (doomed)),
  d96 AS (DELETE FROM clockgrove.moderation_shadow WHERE tenant_id = t AND world_id = ANY (doomed)),
  d97 AS (DELETE FROM clockgrove.offer_presentations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d97_owners AS (DELETE FROM clockgrove.owner_placements WHERE tenant_id = t AND world_id = ANY (doomed)),
  d98 AS (DELETE FROM clockgrove.partition_cognition WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d99 AS (DELETE FROM clockgrove.partition_schedules WHERE tenant_id = t AND world_id = ANY (doomed)),
  d100 AS (DELETE FROM clockgrove.partition_state_rows WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d101 AS (DELETE FROM clockgrove.partition_states WHERE tenant_id = t AND world_id = ANY (doomed)),
  d102 AS (DELETE FROM clockgrove.perception_cursors WHERE tenant_id = t AND world_id = ANY (doomed)),
  d103 AS (DELETE FROM clockgrove.pilot_turn_budgets WHERE tenant_id = t AND session_id IN (SELECT session_id FROM clockgrove.conversation_sessions WHERE tenant_id = t AND world_id = ANY (doomed))),
  d104 AS (DELETE FROM clockgrove.pilot_world_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d105 AS (DELETE FROM clockgrove.preview_activity_receipts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d106 AS (DELETE FROM clockgrove.preview_installation_denials WHERE tenant_id = t AND world_id = ANY (doomed)),
  d107 AS (DELETE FROM clockgrove.preview_model_binding_denials WHERE tenant_id = t AND world_id = ANY (doomed)),
  d108 AS (DELETE FROM clockgrove.principal_sanction_journal WHERE tenant_id = t AND world_id = ANY (doomed)),
  d109 AS (DELETE FROM clockgrove.principal_sanction_statements WHERE tenant_id = t AND world_id = ANY (doomed)),
  d110 AS (DELETE FROM clockgrove.principal_sanctions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d111 AS (DELETE FROM clockgrove.promotions WHERE tenant_id = t AND authority_decision_id IN (SELECT authority_decision_id FROM clockgrove.authority_decisions WHERE tenant_id = t AND world_id = ANY (doomed))),
  d112 AS (DELETE FROM clockgrove.referee_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d113 AS (DELETE FROM clockgrove.rerun_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d114 AS (DELETE FROM clockgrove.retrieval_cache WHERE tenant_id = t AND world_id = ANY (doomed)),
  d115 AS (DELETE FROM clockgrove.rule_firings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d116 AS (DELETE FROM clockgrove.rule_pass_cursors WHERE tenant_id = t AND world_id = ANY (doomed)),
  d117 AS (DELETE FROM clockgrove.run_steps WHERE tenant_id = t AND run_id IN (SELECT run_id FROM clockgrove.agent_runs WHERE tenant_id = t AND world_id = ANY (doomed))),
  d118 AS (DELETE FROM clockgrove.runtime_operator_actions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d119 AS (DELETE FROM clockgrove.snapshot_cognition WHERE tenant_id = t AND snapshot_id IN (SELECT snapshot_id FROM clockgrove.snapshots WHERE tenant_id = t AND world_id = ANY (doomed))),
  d120 AS (DELETE FROM clockgrove.snapshots WHERE tenant_id = t AND world_id = ANY (doomed)),
  d121 AS (DELETE FROM clockgrove.streams WHERE tenant_id = t AND world_id = ANY (doomed)),
  d122 AS (DELETE FROM clockgrove.tenant_principals WHERE tenant_id = t AND system_world_id = ANY (doomed)),
  d123 AS (DELETE FROM clockgrove.timeline_partitions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d124 AS (DELETE FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed)),
  d125 AS (DELETE FROM clockgrove.turn_memory_selections WHERE tenant_id = t AND (session_id, message_id) IN (SELECT session_id, message_id FROM clockgrove.conversation_turn_fibers WHERE tenant_id = t AND world_id = ANY (doomed))),
  d126 AS (DELETE FROM clockgrove.usage_admission_hooks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d127 AS (DELETE FROM clockgrove.usage_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d128 AS (DELETE FROM clockgrove.usage_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d129 AS (DELETE FROM clockgrove.usage_reservations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d130 AS (DELETE FROM clockgrove.usage_tallies WHERE tenant_id = t AND world_id = ANY (doomed)),
  d131 AS (DELETE FROM clockgrove.usage_webhooks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d132 AS (DELETE FROM clockgrove.visitor_moderation_settings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d133 AS (DELETE FROM clockgrove.visitor_moderator_actions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d134 AS (DELETE FROM clockgrove.visitor_reviews WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135 AS (DELETE FROM clockgrove.wake_triage WHERE tenant_id = t AND world_id = ANY (doomed)),
  d136 AS (DELETE FROM clockgrove.world_memberships WHERE tenant_id = t AND world_id = ANY (doomed)),
  d137 AS (DELETE FROM clockgrove.world_modes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d138 AS (DELETE FROM clockgrove.world_offers WHERE tenant_id = t AND world_id = ANY (doomed)),
  d139 AS (DELETE FROM clockgrove_birth.birth_cognitive_seed_refs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d140 AS (DELETE FROM clockgrove_birth.birth_random_streams WHERE tenant_id = t AND world_id = ANY (doomed)),
  d141 AS (DELETE FROM clockgrove_birth.birth_schedules WHERE tenant_id = t AND world_id = ANY (doomed)),
  d142 AS (DELETE FROM clockgrove_birth.birth_space_state WHERE tenant_id = t AND world_id = ANY (doomed)),
  d143 AS (DELETE FROM clockgrove_birth.birth_state_sections WHERE tenant_id = t AND world_id = ANY (doomed)),
  d144 AS (DELETE FROM clockgrove_birth.pack_installations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d145 AS (DELETE FROM clockgrove_birth.provisioning_cases WHERE tenant_id = t AND world_id = ANY (doomed)),
  d146 AS (DELETE FROM clockgrove_birth.world_birth_states WHERE tenant_id = t AND world_id = ANY (doomed)),
  d147 AS (DELETE FROM clockgrove_mcp.credentials WHERE tenant_id = t AND world_id = ANY (doomed)),
  d148 AS (DELETE FROM clockgrove_birth.world_invitations WHERE tenant_id = t AND world_id = ANY (doomed))
  DELETE FROM clockgrove.worlds WHERE tenant_id = t AND world_id = ANY (doomed);
END $$;
