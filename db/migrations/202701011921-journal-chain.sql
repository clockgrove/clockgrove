-- A timeline barrier is a vector of partition sequences. Bind each link to
-- journal_position too, so exchanging events across partitions changes the chain.
CREATE TABLE clockgrove.journal_chains (
  tenant_id text NOT NULL, world_id text NOT NULL, timeline_id text NOT NULL, partition_id text NOT NULL,
  head_sequence bigint NOT NULL DEFAULT 0, head_hash bytea NOT NULL DEFAULT '',
  checked_sequence bigint NOT NULL DEFAULT 0, checked_hash bytea NOT NULL DEFAULT '',
  audit_token uuid, retry_at timestamptz,
  attempted_on date DEFAULT (statement_timestamp() AT TIME ZONE 'UTC')::date, damaged boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id,timeline_id,partition_id),
  FOREIGN KEY (tenant_id,world_id,timeline_id,partition_id)
    REFERENCES clockgrove.timeline_partitions (tenant_id,world_id,timeline_id,partition_id) ON DELETE CASCADE
);
ALTER TABLE clockgrove.journal_chains ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.journal_chains FORCE ROW LEVEL SECURITY;
CREATE INDEX journal_due ON clockgrove.journal_chains (coalesce(retry_at,(attempted_on+interval '1 day') AT TIME ZONE 'UTC','-infinity'::timestamptz),tenant_id,timeline_id,partition_id);
CREATE INDEX journal_claim ON clockgrove.journal_chains (audit_token) WHERE audit_token IS NOT NULL;
CREATE INDEX journal_damage ON clockgrove.journal_chains (tenant_id,world_id) WHERE damaged;

-- Frame the fields with PostgreSQL JSONB, pin time to UTC and hash the
-- original envelope bytes independently of bytea rendering. transaction_id
-- alone is a cursor coordinate that can be rebased after restore.
CREATE FUNCTION clockgrove.journal_leaf(e clockgrove.journal_events)
RETURNS bytea LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
  SELECT sha256(convert_to(jsonb_build_array(
    e.event_id,e.tenant_id,e.world_id,e.timeline_id,e.partition_id,e.space_id,
    e.stream_id,e.stream_sequence,e.partition_sequence,e.journal_position,
    e.event_type,e.schema_version,e.simulation_time,e.recorded_at AT TIME ZONE 'UTC',e.command_id,
    e.correlation_id,e.causation_id,e.principal_id,e.actor_id,e.object_id,
    e.privacy_class,e.payload_hash,e.attribution,e.actor_address,e.policy_versions,
    e.payload)::text,'UTF8') || sha256(e.event_bytes))
$$;
REVOKE ALL ON FUNCTION clockgrove.journal_leaf(clockgrove.journal_events) FROM PUBLIC;

CREATE FUNCTION clockgrove.journal_fold(seed bytea, leaves bytea[])
RETURNS bytea LANGUAGE plpgsql IMMUTABLE SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  leaf bytea;
BEGIN
  FOREACH leaf IN ARRAY coalesce(leaves,ARRAY[]::bytea[]) LOOP
    seed := sha256(seed || leaf);
  END LOOP;
  RETURN seed;
END $$;
REVOKE ALL ON FUNCTION clockgrove.journal_fold(bytea,bytea[]) FROM PUBLIC;

CREATE FUNCTION clockgrove.open_journal_chain() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  -- A materialized branch starts at its inherited cut. The parent owns
  -- the events up to that sequence and is audited separately.
  INSERT INTO clockgrove.journal_chains(tenant_id,world_id,timeline_id,partition_id,head_sequence)
    VALUES (NEW.tenant_id,NEW.world_id,NEW.timeline_id,NEW.partition_id,NEW.head_sequence);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.open_journal_chain() FROM PUBLIC;
CREATE TRIGGER open_journal_chain AFTER INSERT ON clockgrove.timeline_partitions
  FOR EACH ROW EXECUTE FUNCTION clockgrove.open_journal_chain();

-- Writers already serialize on the partition head. Fold the transition table
-- once per statement, including commands that emit thousands of events.
CREATE FUNCTION clockgrove.extend_journal_chain() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  WITH appended AS (
    SELECT c.tenant_id,c.timeline_id,c.partition_id,count(*) AS entries,
      array_agg(clockgrove.journal_leaf(e::clockgrove.journal_events) ORDER BY e.partition_sequence) AS leaves
    FROM inserted_events e JOIN clockgrove.journal_chains c USING (tenant_id,world_id,timeline_id,partition_id)
    GROUP BY c.tenant_id,c.timeline_id,c.partition_id
  )
  UPDATE clockgrove.journal_chains c SET head_hash=clockgrove.journal_fold(c.head_hash,a.leaves),head_sequence=c.head_sequence+a.entries
    FROM appended a WHERE (c.tenant_id,c.timeline_id,c.partition_id)=(a.tenant_id,a.timeline_id,a.partition_id);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.extend_journal_chain() FROM PUBLIC;
CREATE TRIGGER extend_journal_chain AFTER INSERT ON clockgrove.journal_events
  REFERENCING NEW TABLE AS inserted_events FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.extend_journal_chain();

-- Require ordered input even on an unanalyzed journal. Otherwise the planner
-- can read an entire tenant through a timestamp index and sort the survivors.
-- The unique partition sequence index starts immediately after the barrier.
CREATE FUNCTION clockgrove.journal_matches(t text,w text,tl text,from_birth boolean) RETURNS boolean
LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp SET enable_sort TO off AS $$
  SELECT NOT EXISTS (
    SELECT FROM clockgrove.timeline_partitions p
    LEFT JOIN clockgrove.journal_chains c USING (tenant_id,world_id,timeline_id,partition_id)
    LEFT JOIN clockgrove.partition_states s USING (tenant_id,world_id,timeline_id,partition_id)
    CROSS JOIN LATERAL (SELECT CASE WHEN from_birth THEN 0 ELSE c.checked_sequence END AS point,
                              CASE WHEN from_birth OR c.checked_sequence=0 THEN coalesce(s.fork_head_sequence,0)
                                   ELSE c.checked_sequence END AS base,
                              CASE WHEN from_birth THEN ''::bytea ELSE c.checked_hash END AS seed) b
    CROSS JOIN LATERAL (
      SELECT count(*) AS entries, min(sorted.partition_sequence) AS first_entry,
        max(sorted.partition_sequence) AS last_entry,
        array_agg(clockgrove.journal_leaf(sorted.event) ORDER BY sorted.partition_sequence) AS leaves
      FROM (SELECT e AS event, e.partition_sequence FROM clockgrove.journal_events e
        WHERE (e.tenant_id,e.timeline_id,e.partition_id)=(p.tenant_id,p.timeline_id,p.partition_id)
          AND e.partition_sequence > b.point
        ORDER BY e.partition_sequence OFFSET 0) sorted
    ) tail
    WHERE (p.tenant_id,p.world_id,p.timeline_id)=(t,w,tl)
      AND (c.head_sequence IS DISTINCT FROM p.head_sequence
        OR tail.first_entry <= b.base
        OR b.base+tail.entries <> p.head_sequence
        OR coalesce(tail.last_entry,b.base) <> p.head_sequence
        OR clockgrove.journal_fold(b.seed,tail.leaves) <> c.head_hash)
  )
$$;
REVOKE ALL ON FUNCTION clockgrove.journal_matches(text,text,text,boolean) FROM PUBLIC;

CREATE FUNCTION clockgrove.journal_receipts_match(t text,w text,tl text) RETURNS boolean
LANGUAGE plpgsql STABLE SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  RETURN NOT EXISTS (
    -- Visible events have a second immutable copy in the receipt. Private
    -- responses omitted there must still agree with their stored envelope.
    WITH commands AS (
      SELECT DISTINCT e.tenant_id, e.command_id FROM clockgrove.journal_events e
       WHERE (e.tenant_id,e.world_id,e.timeline_id) = (t,w,tl)
    ), history AS (
      SELECT h.partition_id, h.space_id, sum(h.entries) AS entries, max(h.last_entry) AS last_entry,
        bool_and(h.intact) AS intact
      FROM commands JOIN clockgrove.command_receipts receipt USING (tenant_id,command_id)
      -- One command can hold thousands of events (a long fast-forward), so each finds its
      -- receipt copy by key. Joining the two sides compares every pair of them.
      CROSS JOIN LATERAL (
        SELECT jsonb_object_agg(id, true) AS canonical
          FROM unnest(receipt.canonical_event_ids) AS id WHERE id IS NOT NULL) ids
      CROSS JOIN LATERAL (
        SELECT jsonb_object_agg(event->>'eventId', event) AS events,
          count(*) = count(DISTINCT event->>'eventId') AS single
          FROM jsonb_array_elements(receipt.result->'events') AS event
         WHERE event->>'eventId' IS NOT NULL) received
      CROSS JOIN LATERAL (
        SELECT e.partition_id, e.space_id, count(*) AS entries, max(e.partition_sequence) AS last_entry,
          bool_and(
            coalesce(ids.canonical ? e.event_id, false) AND received.single
            AND (received.events->e.event_id IS NULL OR received.events->e.event_id = b.body)
            AND b.body->>'envelopeVersion' IS NOT DISTINCT FROM '3'
            AND e.event_bytes = convert_to(b.body::text, 'UTF8')
            AND (b.body->>'eventId', b.body->>'type', b.body->>'tenantId', b.body->>'worldId',
              b.body->>'timelineId', b.body->>'partitionId', b.body->>'streamId',
              b.body->>'streamSequence', b.body->>'partitionSequence', b.body->>'schemaVersion',
              b.body->>'simulationTime', b.body->>'recordedAt', b.body->>'commandId',
              b.body->>'correlationId', b.body->>'causationId', b.body->>'principalId',
              b.body->'actor', b.body#>>'{actor,id}', b.body->>'privacyClass', b.body->'attribution',
              b.body->'policyVersions', b.body->>'payloadHash', b.body->'payload')
            IS NOT DISTINCT FROM
            (e.event_id, e.event_type, e.tenant_id, e.world_id, e.timeline_id, e.partition_id,
              e.stream_id, e.stream_sequence::text, e.partition_sequence::text, e.schema_version::text,
              e.simulation_time::text, to_char(e.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
              e.command_id, e.correlation_id, e.causation_id, e.principal_id,
              e.actor_address, e.actor_id, e.privacy_class, e.attribution,
              e.policy_versions, e.payload_hash, e.payload)
          ) AS intact
        FROM clockgrove.journal_events e
        CROSS JOIN LATERAL (SELECT convert_from(e.event_bytes,'UTF8')::jsonb AS body OFFSET 0) b
        WHERE e.tenant_id = receipt.tenant_id AND e.command_id = receipt.command_id
          -- Not an equality, so the planner reads by command even before the table has statistics.
          AND (e.world_id,e.timeline_id) IS NOT DISTINCT FROM (w,tl)
        GROUP BY e.partition_id, e.space_id) h
      GROUP BY h.partition_id, h.space_id
    )
    SELECT FROM (SELECT h.partition_id,h.space_id,h.head_sequence,coalesce(s.fork_head_sequence,0) AS inherited
                   FROM clockgrove.timeline_partitions h
                   LEFT JOIN clockgrove.partition_states s USING (tenant_id,world_id,timeline_id,partition_id)
                  WHERE (h.tenant_id,h.world_id,h.timeline_id) = (t,w,tl)) p
      LEFT JOIN history USING (partition_id,space_id)
    WHERE coalesce(history.entries,0) IS DISTINCT FROM p.head_sequence-p.inherited
       OR history.last_entry <> p.head_sequence OR NOT history.intact
  );
EXCEPTION WHEN data_exception THEN
  RETURN false;
END $$;
REVOKE ALL ON FUNCTION clockgrove.journal_receipts_match(text,text,text) FROM PUBLIC;

-- Commit the claim separately so a cancelled query or lost connection cannot
-- leave the failing timeline at the front of the queue. Retry after one cron
-- interval, skipping even an expired claim while its scan is still running.
CREATE FUNCTION clockgrove.claim_journal_audit() RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  due record;
  token uuid := gen_random_uuid();
  started timestamptz := statement_timestamp();
BEGIN
  SELECT tenant_id,timeline_id,audit_token INTO due FROM clockgrove.journal_chains
    WHERE coalesce(retry_at,(attempted_on+interval '1 day') AT TIME ZONE 'UTC','-infinity'::timestamptz) <= started
      AND (audit_token IS NULL OR pg_try_advisory_xact_lock(hashtextextended(audit_token::text,3576)))
    ORDER BY coalesce(retry_at,(attempted_on+interval '1 day') AT TIME ZONE 'UTC','-infinity'::timestamptz),tenant_id,timeline_id,partition_id
    LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE clockgrove.journal_chains SET audit_token=token,retry_at=started+interval '5 minutes'
    WHERE (tenant_id,timeline_id)=(due.tenant_id,due.timeline_id)
      AND audit_token IS NOT DISTINCT FROM due.audit_token;
  IF FOUND THEN RETURN token; END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.claim_journal_audit() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.claim_journal_audit() TO clockgrove_runtime;

CREATE FUNCTION clockgrove.audit_next_journal(token uuid)
RETURNS TABLE(damaged_world text, damaged_timeline text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  due record;
  good boolean;
  heads clockgrove.journal_chains[];
BEGIN
  IF token IS NULL OR NOT pg_try_advisory_xact_lock(hashtextextended(token::text,3576)) THEN RETURN; END IF;
  SELECT tenant_id,world_id,timeline_id INTO due FROM clockgrove.journal_chains WHERE audit_token=token LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;
  BEGIN
    -- Both STABLE checks and the heads they certify share one statement
    -- snapshot. Concurrent appends stay in the unchecked suffix.
    SELECT array_agg(c), clockgrove.journal_receipts_match(due.tenant_id,due.world_id,due.timeline_id)
      AND clockgrove.journal_matches(due.tenant_id,due.world_id,due.timeline_id,true)
      INTO heads,good FROM clockgrove.journal_chains c WHERE c.audit_token=token;
  EXCEPTION WHEN data_exception OR SQLSTATE 'XX001' OR SQLSTATE 'XX002' THEN
    good := false;
  END;
  IF good THEN
    UPDATE clockgrove.journal_chains c
      SET attempted_on=(statement_timestamp() AT TIME ZONE 'UTC')::date, damaged=false,
          audit_token=NULL,retry_at=NULL,checked_hash=h.head_hash,checked_sequence=h.head_sequence
      FROM unnest(heads) h
      WHERE c.audit_token=token AND c.partition_id=h.partition_id;
  ELSE
    UPDATE clockgrove.journal_chains
      SET attempted_on=(statement_timestamp() AT TIME ZONE 'UTC')::date, damaged=true,
          audit_token=NULL,retry_at=NULL WHERE audit_token=token;
    damaged_world := due.world_id;
    damaged_timeline := due.timeline_id;
  END IF;
  RETURN QUERY SELECT damaged_world,damaged_timeline;
END $$;
REVOKE ALL ON FUNCTION clockgrove.audit_next_journal(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.audit_next_journal(uuid) TO clockgrove_runtime;

-- Keep private envelopes inside the database. Only the refusal crosses the boundary.
CREATE OR REPLACE FUNCTION clockgrove.fork_journal_intact(t text,w text,tl text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  IF clockgrove.runtime_can_access(t, 'private_cognition') IS NOT TRUE OR NOT EXISTS (
    WITH current_members AS (
      SELECT m.grants,m.space_id,m.membership_id FROM clockgrove.world_memberships m
       WHERE (m.tenant_id,m.world_id,m.timeline_id,m.principal_id) = (t,w,tl,clockgrove.runtime_principal_id())
         AND clockgrove.membership_in_force(m))
    SELECT FROM current_members WHERE 'runtime:world-author' = ANY(grants)
       OR clockgrove.fork_point_owner(t,w,tl,space_id,membership_id)
  ) THEN RETURN false; END IF;
  RETURN NOT EXISTS (SELECT FROM clockgrove.journal_chains
                      WHERE tenant_id=t AND world_id=w AND damaged)
     AND clockgrove.journal_matches(t,w,tl,false);
END $$;
REVOKE ALL ON FUNCTION clockgrove.fork_journal_intact(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.fork_journal_intact(text,text,text) TO clockgrove_runtime;

-- Writers cannot pass the trigger installation until this transaction commits.
INSERT INTO clockgrove.journal_chains (tenant_id,world_id,timeline_id,partition_id,head_sequence,head_hash,attempted_on)
SELECT p.tenant_id,p.world_id,p.timeline_id,p.partition_id,p.head_sequence,
  clockgrove.journal_fold(''::bytea,array_agg(clockgrove.journal_leaf(e) ORDER BY e.partition_sequence)
    FILTER (WHERE e.event_id IS NOT NULL)),NULL
FROM clockgrove.timeline_partitions p LEFT JOIN clockgrove.journal_events e
  USING (tenant_id,world_id,timeline_id,partition_id)
GROUP BY p.tenant_id,p.world_id,p.timeline_id,p.partition_id;

-- Never trust a pre-existing journal just because we could hash it.
-- The new table is private to this transaction. Worker claims would retain
-- one advisory lock per timeline until the entire upgrade commits.
DO $$
DECLARE
  timeline record;
  good boolean;
BEGIN
  FOR timeline IN SELECT DISTINCT tenant_id,world_id,timeline_id FROM clockgrove.journal_chains LOOP
    BEGIN
      good := clockgrove.journal_receipts_match(timeline.tenant_id,timeline.world_id,timeline.timeline_id)
          AND clockgrove.journal_matches(timeline.tenant_id,timeline.world_id,timeline.timeline_id,true);
    EXCEPTION WHEN data_exception OR SQLSTATE 'XX001' OR SQLSTATE 'XX002' THEN
      good := false;
    END;
    UPDATE clockgrove.journal_chains
      SET attempted_on=(statement_timestamp() AT TIME ZONE 'UTC')::date, damaged=good IS NOT TRUE,
          checked_hash=CASE WHEN good THEN head_hash ELSE checked_hash END,
          checked_sequence=CASE WHEN good THEN head_sequence ELSE checked_sequence END
      WHERE (tenant_id,timeline_id)=(timeline.tenant_id,timeline.timeline_id);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION clockgrove.delete_kept_worlds(t text, doomed text[]) RETURNS void
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
DECLARE
  guests text[];
  towns text[];
BEGIN
  -- Wait for in-flight foreign key references before taking the deletion snapshot.
  PERFORM 1 FROM clockgrove.worlds WHERE tenant_id = t AND world_id = ANY (doomed) FOR UPDATE;
  PERFORM clockgrove.queue_expired_owners(t, doomed);
  SELECT array_agg(DISTINCT k.town_world_id) FILTER (WHERE k.town_world_id IS NOT NULL)
    INTO towns FROM clockgrove_birth.kept_worlds k WHERE k.tenant_id = t AND k.world_id = ANY (doomed);
  SELECT array_agg(DISTINCT departing.principal_id) INTO guests FROM clockgrove.world_memberships departing
    WHERE departing.tenant_id = t AND departing.world_id = ANY (doomed) AND departing.principal_id LIKE 'guest:%';
  -- Serialize two last-world sweeps and wait for in-flight admissions and account links.
  PERFORM FROM clockgrove_management.principals p WHERE p.principal_id = ANY (guests)
    ORDER BY p.principal_id FOR UPDATE;
  PERFORM FROM clockgrove.tenant_principals p WHERE p.tenant_id = t AND p.principal_id = ANY (guests)
    ORDER BY p.principal_id FOR UPDATE;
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
  recall AS (DELETE FROM clockgrove.resident_recall WHERE tenant_id = t AND world_id = ANY (doomed)),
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
  d_earlier_places AS (DELETE FROM clockgrove.earlier_places WHERE tenant_id = t AND world_id = ANY (doomed)),
  d47 AS (DELETE FROM clockgrove.effect_approvals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d48 AS (DELETE FROM clockgrove.effect_attempts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d49 AS (DELETE FROM clockgrove.effect_intents WHERE tenant_id = t AND world_id = ANY (doomed)),
  d50 AS (DELETE FROM clockgrove.effect_resolutions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d51 AS (DELETE FROM clockgrove.embedding_routes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d52 AS (DELETE FROM clockgrove.embedding_sweeps WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_taken_back AS (DELETE FROM clockgrove.taken_back WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_taken_back_rows AS (DELETE FROM clockgrove.taken_back_rows WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_undo_images AS (DELETE FROM clockgrove.undo_images WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d_undo_lines AS (DELETE FROM clockgrove.undo_lines WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_undo_points AS (DELETE FROM clockgrove.undo_points WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_undo_requests AS (DELETE FROM clockgrove.undo_requests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d53 AS (DELETE FROM clockgrove.event_dispatches WHERE tenant_id = t AND world_id = ANY (doomed)),
  d54 AS (DELETE FROM clockgrove.journal_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d55 AS (DELETE FROM clockgrove.feature_model_calls WHERE tenant_id = t AND world_id = ANY (doomed)),
  d56 AS (DELETE FROM clockgrove.field_guide_operations WHERE tenant_id = t AND proposal_artifact_id IN (SELECT artifact_id FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed))),
  d_fork_points AS (DELETE FROM clockgrove.fork_points WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_fork_rows AS (DELETE FROM clockgrove.fork_row_changes WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d_fork_decay AS (DELETE FROM clockgrove.fork_relationship_decay WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d57 AS (DELETE FROM clockgrove.fork_manifests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d58 AS (DELETE FROM clockgrove.graph_claims WHERE tenant_id = t AND world_id = ANY (doomed)),
  d59 AS (DELETE FROM clockgrove.graph_edges WHERE tenant_id = t AND world_id = ANY (doomed)),
  d60 AS (DELETE FROM clockgrove.graph_evidence WHERE tenant_id = t AND world_id = ANY (doomed)),
  d61 AS (DELETE FROM clockgrove.graph_nodes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d62 AS (DELETE FROM clockgrove.graph_proposal_decisions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d63 AS (DELETE FROM clockgrove.graph_proposals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d64 AS (DELETE FROM clockgrove.graph_provider_refusals WHERE tenant_id = t AND request_id IN (SELECT request_id FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed))),
  d_player_attempt_words AS (DELETE FROM clockgrove.player_attempt_words WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_player_history AS (DELETE FROM clockgrove.player_history WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_player_mutes AS (DELETE FROM clockgrove.player_mutes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_hint_requests AS (DELETE FROM clockgrove.hint_requests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_hint_rulings AS (DELETE FROM clockgrove.hint_rulings WHERE tenant_id = t AND town_id = ANY (doomed)),
  d65 AS (DELETE FROM clockgrove.ingestion_chunks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d66 AS (DELETE FROM clockgrove.ingestion_deletions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d67 AS (DELETE FROM clockgrove.ingestion_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d68 AS (DELETE FROM clockgrove.ingestion_reconcile_picks WHERE tenant_id = t AND request_id IN (SELECT request_id FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed))),
  d69 AS (DELETE FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d70_words AS (DELETE FROM clockgrove.living_report_words WHERE tenant_id = t AND world_id = ANY (doomed)),
  d70_reports AS (DELETE FROM clockgrove.living_reports WHERE tenant_id = t AND world_id = ANY (doomed)),
  d71 AS (DELETE FROM clockgrove.mcp_bindings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d72 AS (DELETE FROM clockgrove.mcp_installations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d73 AS (DELETE FROM clockgrove.mcp_read_admissions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d74 AS (DELETE FROM clockgrove.mcp_read_retry_refusals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d75 AS (DELETE FROM clockgrove.mcp_read_switches WHERE tenant_id = t AND world_id = ANY (doomed)),
  d76 AS (DELETE FROM clockgrove.mcp_read_turn_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d77 AS (DELETE FROM clockgrove.media_deletions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d78 AS (DELETE FROM clockgrove.media_consents WHERE tenant_id = t AND world_id = ANY (doomed)),
  d79_gone AS (DELETE FROM clockgrove.media_gone WHERE tenant_id = t AND world_id = ANY (doomed)),
  d79 AS (DELETE FROM clockgrove.media_items WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80 AS (DELETE FROM clockgrove.media_uploads WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_addresses AS (DELETE FROM clockgrove.member_news_addresses WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_news AS (DELETE FROM clockgrove.member_news WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_places AS (DELETE FROM clockgrove.member_news_places WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_signals AS (DELETE FROM clockgrove.member_news_signals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d81 AS (DELETE FROM clockgrove.media_forgettings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d82 AS (DELETE FROM clockgrove.media_forgotten_runs WHERE tenant_id = t AND world_id = ANY (doomed)),
  game_writings AS (DELETE FROM clockgrove.game_writings WHERE tenant_id = t AND world_id = ANY (doomed)),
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
  chains AS (DELETE FROM clockgrove.journal_chains WHERE tenant_id = t AND world_id = ANY (doomed)),
  d123 AS (DELETE FROM clockgrove.timeline_partitions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d124 AS (DELETE FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed)),
  d124_choices AS (DELETE FROM clockgrove.turn_choices WHERE tenant_id = t AND world_id = ANY (doomed)),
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
  d134_waiting AS (DELETE FROM clockgrove.waiting_acts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135 AS (DELETE FROM clockgrove.wake_triage WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_checks AS (DELETE FROM clockgrove.player_media_checks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_counters AS (DELETE FROM clockgrove.media_counters WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_counts AS (DELETE FROM clockgrove.player_media_counts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_media AS (DELETE FROM clockgrove.world_media WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_shelf_withdrawals AS (DELETE FROM clockgrove.media_shelf_withdrawals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_shelf AS (DELETE FROM clockgrove.media_shelf WHERE tenant_id = t AND world_id = ANY (doomed)),
  d136 AS (DELETE FROM clockgrove.world_memberships WHERE tenant_id = t AND world_id = ANY (doomed)),
  d137 AS (DELETE FROM clockgrove.world_modes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d138 AS (DELETE FROM clockgrove.world_offers WHERE tenant_id = t AND world_id = ANY (doomed)),
  d139 AS (DELETE FROM clockgrove_birth.birth_cognitive_seed_refs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d140 AS (DELETE FROM clockgrove_birth.birth_random_streams WHERE tenant_id = t AND world_id = ANY (doomed)),
  d141 AS (DELETE FROM clockgrove_birth.birth_schedules WHERE tenant_id = t AND world_id = ANY (doomed)),
  d142 AS (DELETE FROM clockgrove_birth.birth_space_state WHERE tenant_id = t AND world_id = ANY (doomed)),
  d143 AS (DELETE FROM clockgrove_birth.birth_state_sections WHERE tenant_id = t AND world_id = ANY (doomed)),
  owner_history AS (DELETE FROM clockgrove_birth.owner_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d144 AS (DELETE FROM clockgrove_birth.pack_installations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d145 AS (DELETE FROM clockgrove_birth.provisioning_cases WHERE tenant_id = t AND world_id = ANY (doomed)),
  d146 AS (DELETE FROM clockgrove_birth.world_birth_states WHERE tenant_id = t AND world_id = ANY (doomed)),
  guest_claims AS (DELETE FROM clockgrove_management.guest_claims WHERE tenant_id = t AND world_id = ANY (doomed)),
  guest_places AS (DELETE FROM clockgrove_management.guest_places WHERE tenant_id = t AND world_id = ANY (doomed)),
  d147 AS (DELETE FROM clockgrove_mcp.credentials WHERE tenant_id = t AND world_id = ANY (doomed)),
  d148 AS (DELETE FROM clockgrove_birth.world_invitations WHERE tenant_id = t AND world_id = ANY (doomed))
  DELETE FROM clockgrove.worlds WHERE tenant_id = t AND world_id = ANY (doomed);

  -- Private entry creates a town membership even when the guest never joined shared play.
  -- Keep an actual shared stay, any other private world and anyone linked to an account.
  SELECT array_agg(p.principal_id) INTO guests FROM clockgrove_management.principals p
    WHERE p.principal_id = ANY (guests)
      AND EXISTS (SELECT FROM clockgrove_management.identity_links l WHERE l.principal_id = p.principal_id
        AND l.external_identity_id = 'identity-guest-' || substr(p.principal_id, 7))
      AND NOT EXISTS (SELECT FROM clockgrove_management.identity_links l WHERE l.principal_id = p.principal_id
        AND l.external_identity_id <> 'identity-guest-' || substr(p.principal_id, 7))
      AND NOT EXISTS (SELECT FROM clockgrove_management.workspace_memberships a WHERE a.principal_id = p.principal_id)
      AND NOT EXISTS (SELECT FROM clockgrove_birth.kept_worlds k WHERE k.tenant_id = t AND k.person_id = p.principal_id)
      AND NOT EXISTS (SELECT FROM clockgrove.world_memberships remaining
        WHERE remaining.tenant_id = t AND remaining.principal_id = p.principal_id
          AND ((remaining.world_id = ANY (towns)) IS NOT TRUE OR EXISTS (
            SELECT FROM clockgrove.journal_events e
             WHERE (e.tenant_id,e.timeline_id,e.principal_id) = (remaining.tenant_id,remaining.timeline_id,remaining.principal_id)
               AND e.event_type = 'VisitorTransition' AND e.payload->>'kind' = 'joined')));
  DELETE FROM clockgrove_management.guest_places WHERE tenant_id = t AND principal_id = ANY (guests);
  DELETE FROM clockgrove.world_memberships bootstrap WHERE tenant_id = t AND principal_id = ANY (guests);
  DELETE FROM clockgrove.tenant_principals WHERE tenant_id = t AND principal_id = ANY (guests);
  DELETE FROM clockgrove_management.identity_links l WHERE l.principal_id = ANY (guests)
    AND NOT EXISTS (SELECT FROM clockgrove.tenant_principals a WHERE a.principal_id = l.principal_id);
  DELETE FROM clockgrove_management.principals p WHERE p.principal_id = ANY (guests)
    AND NOT EXISTS (SELECT FROM clockgrove.tenant_principals a WHERE a.principal_id = p.principal_id);
END $$;
