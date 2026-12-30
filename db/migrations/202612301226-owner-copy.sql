CREATE OR REPLACE FUNCTION clockgrove.fork_point_owner(t text,w text,tl text,s text,member text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT clockgrove.runtime_can_access(t,'public_scene')
    AND EXISTS (SELECT FROM clockgrove.world_memberships m
      JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
      LEFT JOIN clockgrove_birth.kept_worlds k USING (tenant_id,world_id)
      WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.membership_id) = (t,w,tl,s,member)
        AND l.kind='live' AND l.state='active'
        AND m.principal_id = clockgrove.runtime_principal_id() AND m.principal_id NOT LIKE 'system:%'
        AND NOT (m.roles && ARRAY['actor','player-left']) AND clockgrove.membership_in_force(m)
        AND CASE WHEN k.world_id IS NULL THEN 'owner'=ANY(m.roles) ELSE k.person_id=m.principal_id END
        AND m.grants && ARRAY['runtime:world-command','runtime:world-author']
        AND m.privacy_ceiling->'allowedCategories' ? 'public_scene'
      FOR SHARE OF m)
$$;

-- Authoring and owner copies share publication, but a player's decision carries
-- only their real play grant. Check ownership again against the decision's member.
CREATE FUNCTION clockgrove.fork_decision_allowed(t text,w text,tl text,inputs jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  IF inputs->'grants' ? 'runtime:world-author' THEN RETURN true; END IF;
  RETURN inputs->'grants' ? 'runtime:world-command'
    AND inputs->>'principalId'=clockgrove.runtime_principal_id()
    AND EXISTS (WITH current_members AS (
      SELECT m.space_id,m.membership_id FROM clockgrove.world_memberships m
      WHERE (m.tenant_id,m.world_id,m.timeline_id,m.membership_id)=(t,w,tl,inputs->>'worldMembershipId')
        AND clockgrove.membership_in_force(m))
      SELECT FROM current_members WHERE clockgrove.fork_point_owner(t,w,tl,space_id,membership_id));
END $$;
REVOKE ALL ON FUNCTION clockgrove.fork_decision_allowed(text,text,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.fork_decision_allowed(text,text,text,jsonb) TO clockgrove_runtime;

ALTER POLICY timeline_fork_writer ON clockgrove.timelines WITH CHECK (((kind = 'live'::text) OR ((parent_timeline_id IS NOT NULL) AND (EXISTS ( SELECT 1
   FROM clockgrove.authority_decisions decision
  WHERE ((decision.tenant_id = timelines.tenant_id) AND (decision.outcome = 'allow'::text) AND (decision.world_id = timelines.world_id) AND (decision.timeline_id = timelines.parent_timeline_id) AND clockgrove.fork_decision_allowed(decision.tenant_id,decision.world_id,decision.timeline_id,decision.inputs) AND (((decision.xmin)::text)::bigint = (((pg_current_xact_id())::text)::bigint % '4294967296'::bigint))))))));

ALTER POLICY fork_manifest_writer ON clockgrove.fork_manifests WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (EXISTS ( SELECT 1
   FROM clockgrove.authority_decisions decision
  WHERE ((decision.tenant_id = fork_manifests.tenant_id) AND (decision.authority_decision_id = fork_manifests.authority_decision_id) AND (decision.command_id = fork_manifests.command_id) AND (decision.outcome = 'allow'::text) AND (decision.world_id = fork_manifests.world_id) AND (decision.timeline_id = fork_manifests.parent_timeline_id) AND clockgrove.fork_decision_allowed(decision.tenant_id,decision.world_id,decision.timeline_id,decision.inputs) AND (((decision.xmin)::text)::bigint = (((pg_current_xact_id())::text)::bigint % '4294967296'::bigint))))) AND (EXISTS ( SELECT 1
   FROM clockgrove.timelines branch
  WHERE ((branch.tenant_id = fork_manifests.tenant_id) AND (branch.world_id = fork_manifests.world_id) AND (branch.timeline_id = fork_manifests.branch_timeline_id) AND (branch.kind = 'branch'::text) AND (branch.state = 'active'::text) AND (branch.parent_timeline_id = fork_manifests.parent_timeline_id) AND (((branch.xmin)::text)::bigint = (((pg_current_xact_id())::text)::bigint % '4294967296'::bigint))))) AND (EXISTS ( SELECT 1
   FROM clockgrove.timelines parent
  WHERE ((parent.tenant_id = fork_manifests.tenant_id) AND (parent.world_id = fork_manifests.world_id) AND (parent.timeline_id = fork_manifests.parent_timeline_id) AND (parent.kind = 'live'::text))))));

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
  RETURN NOT EXISTS (
    -- Visible events have a second immutable copy in the receipt. Private
    -- responses omitted there must still agree with their stored envelope.
    WITH commands AS (
      SELECT DISTINCT e.tenant_id, e.command_id FROM clockgrove.journal_events e
       WHERE (e.tenant_id,e.world_id,e.timeline_id) = (t,w,tl)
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
      WHERE (e.tenant_id,e.world_id,e.timeline_id) = (t,w,tl)
      GROUP BY e.partition_id, e.space_id
    )
    SELECT FROM clockgrove.timeline_partitions p LEFT JOIN history USING (partition_id,space_id)
    WHERE (p.tenant_id,p.world_id,p.timeline_id) = (t,w,tl)
      AND (coalesce(history.entries,0) <> p.head_sequence OR history.last_entry <> p.head_sequence OR NOT history.intact)
  );
EXCEPTION WHEN data_exception THEN
  RETURN false;
END $$;
