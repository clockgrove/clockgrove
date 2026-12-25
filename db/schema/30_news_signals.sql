-- Signals of news to a storyteller that is not connected (issue 2086): where one is registered for a
-- member, how far that member's news was looked through, and what is still to be sent. It lives beside the
-- world with the agreement (29_member_news.sql) and goes with it. The runtime has no privilege on any table
-- here; each function acts only for the member whose transaction it is, but for the two the cron and the
-- world's own clock ask, which name members and tell nothing else.

-- Set while an address is registered. `space_id`: where the member plays; `looked_through`: the place's
-- last event looked at for news; `acted_at`: their last act known; `leased_until`: a sweep has them.
ALTER TABLE clockgrove.member_news ADD COLUMN space_id text;
ALTER TABLE clockgrove.member_news ADD COLUMN looked_through bigint;
ALTER TABLE clockgrove.member_news ADD COLUMN looked_at timestamptz;
ALTER TABLE clockgrove.member_news ADD COLUMN acted_at timestamptz;
ALTER TABLE clockgrove.member_news ADD COLUMN leased_until timestamptz;
ALTER TABLE clockgrove.member_news ADD CONSTRAINT member_news_looked_check
  CHECK (num_nulls(space_id, looked_through, looked_at, acted_at) IN (0, 4));
CREATE INDEX member_news_looked_idx ON clockgrove.member_news (looked_at) WHERE space_id IS NOT NULL;

-- What the news was, when it happened and when this was decided, so a signal can go stale.
ALTER TABLE clockgrove.member_news_signals ADD COLUMN kind text NOT NULL DEFAULT 'friend';
ALTER TABLE clockgrove.member_news_signals ALTER COLUMN kind DROP DEFAULT;
ALTER TABLE clockgrove.member_news_signals ADD COLUMN happened_at timestamptz NOT NULL DEFAULT '-infinity';
ALTER TABLE clockgrove.member_news_signals ALTER COLUMN happened_at DROP DEFAULT;
ALTER TABLE clockgrove.member_news_signals ADD COLUMN decided_at timestamptz NOT NULL DEFAULT '-infinity';
ALTER TABLE clockgrove.member_news_signals ALTER COLUMN decided_at SET DEFAULT statement_timestamp();

-- One row for each address a storyteller registered for the member. `address` is the digest of its URL;
-- the URL and signing secret are in `sealed`, which only the runtime's own secret opens. `signal_id`: the
-- signal it is still to be sent, tried `attempts` times and next at `attempt_at`.
CREATE TABLE clockgrove.member_news_addresses (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  principal_id text NOT NULL,
  address text NOT NULL CONSTRAINT member_news_addresses_address_check CHECK (address ~ '^[0-9a-f]{64}$'),
  subscription_id text NOT NULL CONSTRAINT member_news_addresses_subscription_check CHECK (length(subscription_id) <= 64),
  sealed text NOT NULL CONSTRAINT member_news_addresses_sealed_check CHECK (length(sealed) <= 8192),
  signal_id text,
  attempts integer NOT NULL DEFAULT 0,
  attempt_at timestamptz,
  PRIMARY KEY (tenant_id, world_id, timeline_id, principal_id, address),
  FOREIGN KEY (tenant_id, world_id, timeline_id, principal_id) REFERENCES clockgrove.member_news ON DELETE CASCADE,
  CONSTRAINT member_news_addresses_owed_check CHECK ((signal_id IS NULL) = (attempt_at IS NULL))
);
ALTER TABLE clockgrove.member_news_addresses ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.member_news_addresses FORCE ROW LEVEL SECURITY;

-- Everything decided for the caller: at most 256 signals sent or waiting, and those refused since.
CREATE FUNCTION clockgrove.member_news_decisions(t text, w text, tl text)
RETURNS TABLE(event_id text, version integer, decision jsonb, kind text, happened_at timestamptz, decided_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT s.event_id, s.version, s.decision, s.kind, s.happened_at, s.decided_at FROM clockgrove.member_news_signals s
   WHERE clockgrove.has_runtime_context(t) AND s.tenant_id = t AND s.world_id = w AND s.timeline_id = tl
     AND s.principal_id = clockgrove.runtime_principal_id()
$$;
REVOKE ALL ON FUNCTION clockgrove.member_news_decisions(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.member_news_decisions(text,text,text) TO clockgrove_runtime;

-- Keeps a decision for the caller. One approved now is owed to each of their addresses, in place of any
-- signal still owed: a signal says only that there is news, so the newest says it all.
CREATE FUNCTION clockgrove.keep_member_news_signal(t text, w text, tl text, event text, asked integer, decided jsonb,
  news text, happened timestamptz, at timestamptz)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE THEN RETURN; END IF;
  INSERT INTO clockgrove.member_news_signals (tenant_id, world_id, timeline_id, principal_id, event_id, version, decision, kind, happened_at)
    VALUES (t, w, tl, clockgrove.runtime_principal_id(), event, asked, decided, news, happened)
    ON CONFLICT ON CONSTRAINT member_news_signals_pkey DO UPDATE
      SET decision = excluded.decision, kind = excluded.kind, happened_at = excluded.happened_at, decided_at = excluded.decided_at;
  IF decided ->> 'status' = 'approved' THEN
    UPDATE clockgrove.member_news_addresses a SET signal_id = event, attempts = 0, attempt_at = at
     WHERE a.tenant_id = t AND a.world_id = w AND a.timeline_id = tl AND a.principal_id = clockgrove.runtime_principal_id();
  END IF;
END $$;
REVOKE ALL ON FUNCTION clockgrove.keep_member_news_signal(text,text,text,text,integer,jsonb,text,timestamptz,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.keep_member_news_signal(text,text,text,text,integer,jsonb,text,timestamptz,timestamptz) TO clockgrove_runtime;

-- Registers an address for the caller, or replaces what was registered there. News starts at the place's
-- present: what happened before is no news. 'full': they have as many addresses as anyone may. 'refused':
-- they hold no membership there, or it is a branch, which nothing leaves.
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
  -- The row's lock makes one member's registrations take turns.
  UPDATE clockgrove.member_news n
     SET looked_through = CASE WHEN n.space_id = s THEN n.looked_through ELSE head END,
         space_id = s, looked_at = statement_timestamp(), acted_at = statement_timestamp()
   WHERE n.tenant_id = t AND n.world_id = w AND n.timeline_id = tl AND n.principal_id = person;
  -- Decision: 8, more apps than one person plays a world from.
  IF (SELECT count(*) FROM clockgrove.member_news_addresses a WHERE a.tenant_id = t AND a.world_id = w
        AND a.timeline_id = tl AND a.principal_id = person AND a.address <> place) >= 8 THEN
    RETURN 'full';
  END IF;
  INSERT INTO clockgrove.member_news_addresses (tenant_id, world_id, timeline_id, principal_id, address, subscription_id, sealed)
    VALUES (t, w, tl, person, place, handle, kept)
    ON CONFLICT ON CONSTRAINT member_news_addresses_pkey DO UPDATE
      SET subscription_id = excluded.subscription_id, sealed = excluded.sealed;
  RETURN 'registered';
END $$;
REVOKE ALL ON FUNCTION clockgrove.register_member_news_address(text,text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.register_member_news_address(text,text,text,text,text,text,text) TO clockgrove_runtime;

-- The caller's own addresses.
CREATE FUNCTION clockgrove.member_news_addresses_of(t text, w text, tl text)
RETURNS TABLE(address text, subscription_id text, sealed text, signal_id text, attempts integer, attempt_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT a.address, a.subscription_id, a.sealed, a.signal_id, a.attempts, a.attempt_at FROM clockgrove.member_news_addresses a
   WHERE clockgrove.has_runtime_context(t) AND a.tenant_id = t AND a.world_id = w AND a.timeline_id = tl
     AND a.principal_id = clockgrove.runtime_principal_id()
$$;
REVOKE ALL ON FUNCTION clockgrove.member_news_addresses_of(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.member_news_addresses_of(text,text,text) TO clockgrove_runtime;

-- Ends one of the caller's registrations; false when they have none of that name.
CREATE FUNCTION clockgrove.forget_member_news_address(t text, w text, tl text, handle text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  person text := clockgrove.runtime_principal_id();
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE THEN RETURN false; END IF;
  DELETE FROM clockgrove.member_news_addresses a WHERE a.tenant_id = t AND a.world_id = w AND a.timeline_id = tl
    AND a.principal_id = person AND a.subscription_id = handle;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE clockgrove.member_news n SET space_id = NULL, looked_through = NULL, looked_at = NULL, acted_at = NULL
   WHERE n.tenant_id = t AND n.world_id = w AND n.timeline_id = tl AND n.principal_id = person
     AND NOT EXISTS (SELECT FROM clockgrove.member_news_addresses a WHERE a.tenant_id = t AND a.world_id = w
       AND a.timeline_id = tl AND a.principal_id = person);
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION clockgrove.forget_member_news_address(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.forget_member_news_address(text,text,text,text) TO clockgrove_runtime;

-- After a try to send the caller's address its signal `event`: `again` is when to try next, or NULL when
-- it is done with. A newer signal owed meanwhile stays.
CREATE FUNCTION clockgrove.settle_member_news_address(t text, w text, tl text, place text, event text, again timestamptz)
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  UPDATE clockgrove.member_news_addresses a
     SET signal_id = CASE WHEN again IS NOT NULL THEN a.signal_id END, attempt_at = again, attempts = a.attempts + 1
   WHERE clockgrove.has_runtime_context(t) AND a.tenant_id = t AND a.world_id = w AND a.timeline_id = tl
     AND a.principal_id = clockgrove.runtime_principal_id() AND a.address = place AND a.signal_id = event
$$;
REVOKE ALL ON FUNCTION clockgrove.settle_member_news_address(text,text,text,text,text,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.settle_member_news_address(text,text,text,text,text,timestamptz) TO clockgrove_runtime;

-- The caller's news was looked at through the place's event `through`, and the sweep is done with them.
CREATE FUNCTION clockgrove.member_news_looked(t text, w text, tl text, through bigint) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  UPDATE clockgrove.member_news n SET looked_through = greatest(n.looked_through, through), leased_until = NULL
   WHERE clockgrove.has_runtime_context(t) AND n.tenant_id = t AND n.world_id = w AND n.timeline_id = tl
     AND n.principal_id = clockgrove.runtime_principal_id() AND n.space_id IS NOT NULL
$$;
REVOKE ALL ON FUNCTION clockgrove.member_news_looked(text,text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.member_news_looked(text,text,text,bigint) TO clockgrove_runtime;

-- Hands the cron up to `lim` members to look at, longest unlooked-at first, and none this sweep (`since`)
-- already had: they agreed, have an address, have done nothing since `away`, and either something happened
-- where they play and they have signals left, or a signal waits or is owed by `at`. The lease outlasts a sweep's 75 seconds.
CREATE FUNCTION clockgrove.due_member_news(since timestamptz, at timestamptz, away timestamptz, lim integer)
RETURNS TABLE(tenant_id text, principal_id text, world_id text, timeline_id text, space_id text, looked_through text, acted_at timestamptz)
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH due AS (
    SELECT n.tenant_id, n.world_id, n.timeline_id, n.principal_id FROM clockgrove.member_news n
     WHERE n.space_id IS NOT NULL AND n.looked_at < since AND n.agreement ->> 'on' = 'true'
       AND n.acted_at <= away AND (n.leased_until IS NULL OR n.leased_until <= statement_timestamp())
       AND ((EXISTS (SELECT FROM clockgrove.partition_states p WHERE p.tenant_id = n.tenant_id AND p.world_id = n.world_id
              AND p.timeline_id = n.timeline_id AND p.space_id = n.space_id AND p.covered_head_sequence > n.looked_through)
          AND (n.agreement ->> 'limit')::integer > (SELECT count(*) FROM clockgrove.member_news_signals s
            WHERE s.tenant_id = n.tenant_id AND s.world_id = n.world_id AND s.timeline_id = n.timeline_id
              AND s.principal_id = n.principal_id AND s.decision ->> 'status' <> 'rejected'))
         OR EXISTS (SELECT FROM clockgrove.member_news_signals s WHERE s.tenant_id = n.tenant_id AND s.world_id = n.world_id
              AND s.timeline_id = n.timeline_id AND s.principal_id = n.principal_id AND s.decision ->> 'status' = 'delayed')
         OR EXISTS (SELECT FROM clockgrove.member_news_addresses a WHERE a.tenant_id = n.tenant_id AND a.world_id = n.world_id
              AND a.timeline_id = n.timeline_id AND a.principal_id = n.principal_id AND a.attempt_at <= at))
       AND NOT EXISTS (SELECT FROM clockgrove.authority_decisions d WHERE d.tenant_id = n.tenant_id AND d.world_id = n.world_id
              AND d.decided_at > away AND d.outcome = 'allow' AND d.inputs ->> 'principalId' = n.principal_id)
     ORDER BY n.looked_at LIMIT greatest(lim, 0) FOR UPDATE SKIP LOCKED
  )
  UPDATE clockgrove.member_news n
     SET looked_at = statement_timestamp(), leased_until = statement_timestamp() + interval '2 minutes',
         acted_at = greatest(n.acted_at, (SELECT max(d.decided_at) FROM clockgrove.authority_decisions d
           WHERE d.tenant_id = n.tenant_id AND d.world_id = n.world_id AND d.decided_at > n.looked_at
             AND d.outcome = 'allow' AND d.inputs ->> 'principalId' = n.principal_id))
    FROM due WHERE (n.tenant_id, n.world_id, n.timeline_id, n.principal_id) = (due.tenant_id, due.world_id, due.timeline_id, due.principal_id)
  RETURNING n.tenant_id, n.principal_id, n.world_id, n.timeline_id, n.space_id, n.looked_through::text, n.acted_at
$$;
REVOKE ALL ON FUNCTION clockgrove.due_member_news(timestamptz,timestamptz,timestamptz,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.due_member_news(timestamptz,timestamptz,timestamptz,integer) TO clockgrove_runtime;

-- Whether a member with an address agreed to be told of any of `kinds` in this world and has signals left.
CREATE FUNCTION clockgrove.world_awaits_news(t text, w text, kinds text[]) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT EXISTS (SELECT FROM clockgrove.member_news n
    WHERE clockgrove.has_runtime_context(t) AND n.tenant_id = t AND n.world_id = w AND n.space_id IS NOT NULL
      AND n.agreement ->> 'on' = 'true' AND n.agreement -> 'kinds' ?| kinds
      AND (n.agreement ->> 'limit')::integer > (SELECT count(*) FROM clockgrove.member_news_signals s
        WHERE s.tenant_id = t AND s.world_id = w AND s.timeline_id = n.timeline_id AND s.principal_id = n.principal_id
          AND s.decision ->> 'status' <> 'rejected'))
$$;
REVOKE ALL ON FUNCTION clockgrove.world_awaits_news(text,text,text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.world_awaits_news(text,text,text[]) TO clockgrove_runtime;
