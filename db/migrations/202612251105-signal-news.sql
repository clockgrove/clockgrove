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
ALTER TABLE clockgrove.member_news ADD CONSTRAINT member_news_looked_check CHECK ((space_id IS NULL) = (looked_through IS NULL)
    AND (space_id IS NULL) = (looked_at IS NULL) AND (space_id IS NULL) = (acted_at IS NULL));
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

-- Replaces the caller's held agreement; the same choices again are no change. While it was off, or its
-- signals used up, nothing was looked at: news starts again at the place's present, not where that began.
CREATE OR REPLACE FUNCTION clockgrove.keep_member_news(t text, w text, tl text, changed jsonb) RETURNS void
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

DROP FUNCTION clockgrove.member_news_signal(text,text,text,text);
DROP FUNCTION clockgrove.keep_member_news_signal(text,text,text,text,integer,jsonb);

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
-- present when the first is: what happened before is no news, and what waits by a later one still does. 'full': they have as many addresses as anyone may. 'refused':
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
  PERFORM 1 FROM clockgrove.member_news n
   WHERE n.tenant_id = t AND n.world_id = w AND n.timeline_id = tl AND n.principal_id = person FOR UPDATE;
  UPDATE clockgrove.member_news n
     SET space_id = s, looked_through = head, looked_at = statement_timestamp(), acted_at = statement_timestamp()
   WHERE n.tenant_id = t AND n.world_id = w AND n.timeline_id = tl AND n.principal_id = person
     AND n.space_id IS DISTINCT FROM s;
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
  d80_signals AS (DELETE FROM clockgrove.member_news_signals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d81 AS (DELETE FROM clockgrove.media_forgettings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d82 AS (DELETE FROM clockgrove.media_forgotten_runs WHERE tenant_id = t AND world_id = ANY (doomed)),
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
