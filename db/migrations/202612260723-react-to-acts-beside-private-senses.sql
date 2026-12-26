-- A command can hold the acts of several players, and what one of them privately sensed may stand before
-- another's public act. Its world reaction is delivered then too, naming and counting only the public
-- events (issue 2358). The pieces visitors hold unseen are accepted as before.

CREATE OR REPLACE FUNCTION clockgrove.consume_world_reaction(envelope jsonb, replayed boolean DEFAULT false) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  dispatch clockgrove.event_dispatches%ROWTYPE;
  anchor clockgrove.events%ROWTYPE;
  receipt clockgrove.command_receipts%ROWTYPE;
  batch_ids text[];
  public_ids text[];
  has_death boolean;
  batch_valid boolean;
  principal text;
BEGIN
  SELECT * INTO dispatch FROM clockgrove.event_dispatches AS candidate
   WHERE candidate.tenant_id = clockgrove.runtime_tenant_id()
     AND candidate.tenant_id = envelope->>'tenantId'
     AND candidate.dispatch_id = envelope->>'messageId'
     AND clockgrove.runtime_can_access(candidate.tenant_id, candidate.privacy_class)
   FOR UPDATE;
  IF NOT FOUND THEN RETURN 'invalid'; END IF;
  principal := clockgrove.world_reaction_principal(dispatch.tenant_id, dispatch.dispatch_id);
  IF principal IS NULL OR principal IS DISTINCT FROM clockgrove.runtime_principal_id()
     OR envelope->'schemaVersion' IS DISTINCT FROM '2'::jsonb
     OR envelope ?| ARRAY['effectId', 'causationId', 'availableAt']
     OR envelope->>'channel' IS DISTINCT FROM 'world-reactions'
     OR envelope->>'worldId' IS DISTINCT FROM dispatch.world_id
     OR envelope->>'timelineId' IS DISTINCT FROM dispatch.timeline_id
     OR envelope->>'sourceEventId' IS DISTINCT FROM dispatch.event_id
     OR envelope->'payload' IS DISTINCT FROM dispatch.payload THEN
    RETURN 'invalid';
  END IF;
  SELECT * INTO anchor FROM clockgrove.events AS event
   WHERE event.tenant_id = dispatch.tenant_id AND event.event_id = dispatch.event_id;
  IF NOT FOUND OR envelope->>'correlationId' IS DISTINCT FROM anchor.correlation_id THEN
    RETURN 'invalid';
  END IF;
  SELECT * INTO receipt FROM clockgrove.command_receipts AS command
   WHERE command.tenant_id = dispatch.tenant_id AND command.command_id = anchor.command_id;
  IF NOT FOUND OR receipt.status <> 'committed' OR receipt.committed_at IS NULL THEN
    RETURN 'invalid';
  END IF;
  -- The definer verifies every receipt ID, but only the public events are dispatched. What visitors
  -- sensed or hold unseen may stand between them, as when one command holds the acts of several players.
  SELECT array_agg(event.event_id ORDER BY event.partition_sequence),
         array_agg(event.event_id ORDER BY event.partition_sequence)
           FILTER (WHERE event.privacy_class = 'public_scene'),
         bool_or(event.event_type = 'lifecycle.died'),
         bool_and(event.world_id = dispatch.world_id AND event.timeline_id = dispatch.timeline_id
           AND event.partition_id = dispatch.partition_id AND event.space_id = dispatch.space_id
           AND event.correlation_id = anchor.correlation_id
           AND ((event.privacy_class = 'public_scene'
                 AND clockgrove.runtime_can_access(event.tenant_id, event.privacy_class))
                OR (event.privacy_class = 'operator_evidence'
                    AND event.event_type IN ('visitor.hearing', 'visitor.holding', 'visitor.sense'))))
    INTO batch_ids, public_ids, has_death, batch_valid
    FROM clockgrove.events AS event
   WHERE event.tenant_id = dispatch.tenant_id AND event.command_id = anchor.command_id;
  IF batch_valid IS DISTINCT FROM true
     OR batch_ids IS DISTINCT FROM receipt.canonical_event_ids
     OR public_ids[1] IS DISTINCT FROM dispatch.event_id
     OR dispatch.dispatch_id IS DISTINCT FROM anchor.command_id || ':dispatch:world-reactions'
     OR dispatch.payload IS DISTINCT FROM jsonb_build_object(
       'eventId', dispatch.event_id, 'eventCount', cardinality(public_ids)) THEN
    RETURN 'invalid';
  END IF;
  -- The row lock serializes concurrent duplicates. A retry after COMMIT observes this same result;
  -- no transport attempt count, event append or additional audit row participates in correctness.
  IF dispatch.consumed_at IS NOT NULL THEN RETURN 'duplicate'; END IF;
  -- Release the dispatch lock during replay. A crash leaves consumption pending.
  IF NOT replayed AND has_death THEN RETURN 'catch_up'; END IF;
  -- Session locks and consumption share the dispatch fence: neither survives alone.
  UPDATE clockgrove.conversation_sessions AS session SET state = 'locked'
   WHERE session.tenant_id = dispatch.tenant_id
     AND session.world_id = dispatch.world_id
     AND session.timeline_id = dispatch.timeline_id
     AND session.state NOT IN ('deleted', 'locked')
     AND session.actor_id IN (
       SELECT event.payload->>'lifecycleActorId' FROM clockgrove.events AS event
        WHERE event.tenant_id = dispatch.tenant_id AND event.command_id = anchor.command_id
          AND event.event_type = 'lifecycle.died');
  UPDATE clockgrove.actor_activation_policies AS policy
     SET configurations = (
       SELECT coalesce(jsonb_agg(configuration || '{"enabled":false,"nextWakeAt":null,"deathDisposition":"actor_dead"}'::jsonb ORDER BY position), '[]'::jsonb)
         FROM jsonb_array_elements(policy.configurations) WITH ORDINALITY AS entries(configuration, position))
   WHERE policy.tenant_id = dispatch.tenant_id AND policy.world_id = dispatch.world_id
     AND policy.timeline_id = dispatch.timeline_id
     AND policy.actor_id IN (SELECT event.payload->>'lifecycleActorId' FROM clockgrove.events AS event
       WHERE event.tenant_id = dispatch.tenant_id AND event.command_id = anchor.command_id
         AND event.event_type = 'lifecycle.died');
  UPDATE clockgrove.actor_activations AS activation SET status = 'completed', outcome = 'actor_dead'
   WHERE activation.tenant_id = dispatch.tenant_id AND activation.world_id = dispatch.world_id
     AND activation.timeline_id = dispatch.timeline_id AND activation.status IN ('pending','deferred')
     AND activation.actor_id IN (SELECT event.payload->>'lifecycleActorId' FROM clockgrove.events AS event
       WHERE event.tenant_id = dispatch.tenant_id AND event.command_id = anchor.command_id
         AND event.event_type = 'lifecycle.died');
  UPDATE clockgrove.consolidation_jobs AS job
     SET state='failed', reason='actor_dead', updated_at=statement_timestamp(),
         failed_step=CASE job.state WHEN 'requested' THEN 'manifest' WHEN 'manifested' THEN 'decide' ELSE 'commit' END
   WHERE job.tenant_id = dispatch.tenant_id AND job.world_id = dispatch.world_id
     AND job.timeline_id = dispatch.timeline_id AND job.state IN ('requested','manifested','decided')
     AND job.actor_id IN (SELECT event.payload->>'lifecycleActorId' FROM clockgrove.events AS event
       WHERE event.tenant_id = dispatch.tenant_id AND event.command_id = anchor.command_id
         AND event.event_type = 'lifecycle.died');
  UPDATE clockgrove.event_dispatches SET consumed_at = statement_timestamp(),
    consumed_principal_id = principal
   WHERE tenant_id = dispatch.tenant_id AND dispatch_id = dispatch.dispatch_id;
  RETURN 'consumed';
END;
$$;
