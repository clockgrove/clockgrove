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
CREATE FUNCTION clockgrove.fork_journal_intact(t text,w text,tl text) RETURNS boolean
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
