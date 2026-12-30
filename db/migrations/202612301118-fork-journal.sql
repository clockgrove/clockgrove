-- Check the raw journal, including acts taken back. Partition sequences start at one
-- and are unique, so count and last sequence together catch interior and tail loss.
-- Keep private envelopes inside the database. Only the refusal crosses the boundary.
CREATE FUNCTION clockgrove.verify_fork_journal() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (
    -- Visible events have a second immutable copy in the receipt. Private
    -- responses omitted there must still agree with their stored envelope.
    WITH commands AS (
      SELECT DISTINCT e.tenant_id, e.command_id FROM clockgrove.journal_events e
       WHERE (e.tenant_id,e.world_id,e.timeline_id) = (NEW.tenant_id,NEW.world_id,NEW.parent_timeline_id)
    ), received AS (
      SELECT r.command_id, event->>'eventId' AS event_id, event
        FROM commands JOIN clockgrove.command_receipts r USING (tenant_id,command_id)
        CROSS JOIN LATERAL jsonb_array_elements(r.result->'events') AS event
    ), history AS (
      SELECT e.partition_id, e.space_id, count(*) AS entries, max(e.partition_sequence) AS last_entry,
        bool_and(
          e.event_id = ANY(receipt.canonical_event_ids)
          AND (r.event IS NULL OR r.event = b.body)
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
      JOIN clockgrove.command_receipts receipt USING (tenant_id,command_id)
      LEFT JOIN received r USING (command_id,event_id)
      CROSS JOIN LATERAL (SELECT convert_from(e.event_bytes,'UTF8')::jsonb AS body OFFSET 0) b
      WHERE (e.tenant_id,e.world_id,e.timeline_id) = (NEW.tenant_id,NEW.world_id,NEW.parent_timeline_id)
      GROUP BY e.partition_id, e.space_id
    )
    SELECT FROM clockgrove.timeline_partitions p LEFT JOIN history USING (partition_id,space_id)
    WHERE (p.tenant_id,p.world_id,p.timeline_id) = (NEW.tenant_id,NEW.world_id,NEW.parent_timeline_id)
      AND (coalesce(history.entries,0) <> p.head_sequence OR history.last_entry <> p.head_sequence OR NOT history.intact)
  ) THEN
    RAISE EXCEPTION 'fork journal incomplete' USING ERRCODE = 'CG058';
  END IF;
  RETURN NEW;
EXCEPTION WHEN data_exception THEN
  RAISE EXCEPTION 'fork journal unreadable' USING ERRCODE = 'CG058';
END $$;
REVOKE ALL ON FUNCTION clockgrove.verify_fork_journal() FROM PUBLIC;
CREATE TRIGGER fork_manifest_verify_journal BEFORE INSERT ON clockgrove.fork_manifests
  FOR EACH ROW EXECUTE FUNCTION clockgrove.verify_fork_journal();
