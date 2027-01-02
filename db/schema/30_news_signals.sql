-- Signals of news to a storyteller that is not connected (issue 2086): where one is registered for a
-- member, and what is still to be sent. It lives beside the world with the agreement (29_member_news.sql)
-- and goes with it. The runtime has no privilege on any table here; each function acts only for the member
-- whose transaction it is, but for the three the cron and the world's own clock ask, which name members,
-- places and sealed addresses and tell nothing else.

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
-- lock holds off whoever ends the last registration, whose trigger then finds what was kept. News that an
-- undo took back while it was looked at is not told, and nothing is kept when no other was found; the first
-- lock holds off an undo, which then finds what was kept (30_undo.sql).
CREATE FUNCTION clockgrove.keep_member_news_signal(t text, w text, tl text, s text, event text, asked integer, decided jsonb,
  news jsonb, at timestamptz, stale_hours integer)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  person text := clockgrove.runtime_principal_id();
  so_still jsonb;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('undo/' || t || '/' || tl, 2172));
  so_still := clockgrove.news_in_play(t, tl, news);
  IF news <> '{}' AND so_still = '{}' THEN RETURN; END IF;
  PERFORM 1 FROM clockgrove.member_news_places p WHERE p.tenant_id = t AND p.world_id = w AND p.timeline_id = tl
    AND p.principal_id = person AND p.space_id = s FOR KEY SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  INSERT INTO clockgrove.member_news_signals (tenant_id, world_id, timeline_id, principal_id, event_id, version, decision, space_id, told)
    VALUES (t, w, tl, person, event, asked, decided, s, so_still)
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

-- The caller's signal `event` was posted to one of their addresses, which took it, whatever became of the
-- registration meanwhile: an undo (30_undo.sql) lets such a signal stand, and says it was sent.
CREATE FUNCTION clockgrove.member_news_delivered(t text, w text, tl text, event text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  UPDATE clockgrove.member_news_signals s SET delivered_at = statement_timestamp()
   WHERE clockgrove.has_runtime_context(t) AND s.tenant_id = t AND s.world_id = w AND s.timeline_id = tl
     AND s.principal_id = clockgrove.runtime_principal_id() AND s.event_id = event
$$;
REVOKE ALL ON FUNCTION clockgrove.member_news_delivered(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.member_news_delivered(text,text,text,text) TO clockgrove_runtime;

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
-- done with it. An undo meanwhile took the lease away, and what the sweep then found counts for nothing.
CREATE FUNCTION clockgrove.member_news_looked(t text, w text, tl text, s text, through bigint, news jsonb, claims jsonb) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  UPDATE clockgrove.member_news_places p SET looked_through = greatest(p.looked_through, through), leased_until = NULL,
         waiting = CASE WHEN n.agreement ->> 'on' = 'true' THEN news ELSE '{}' END,
         warned = coalesce(claims, p.warned)
    FROM clockgrove.member_news n
   WHERE clockgrove.has_runtime_context(t) AND p.tenant_id = t AND p.world_id = w AND p.timeline_id = tl
     AND p.principal_id = clockgrove.runtime_principal_id() AND p.space_id = s AND p.leased_until IS NOT NULL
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
