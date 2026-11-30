-- Issue 484 part 4: an actor forms attributed episodes from the perceptions that matter. The perception
-- pass that records a perception also records the episode it forms, as the world's own system
-- principal, under the same rule as the perception (0091): the row is the session's own, written in
-- the world of the row, citing a command allowed in that world and timeline.

-- EpisodeRecorded moves to schema version 2, its body; version 1 rows stay readable.
ALTER TABLE clockgrove.cognitive_events DROP CONSTRAINT cognitive_events_schema_version_check;
ALTER TABLE clockgrove.cognitive_events ADD CONSTRAINT cognitive_events_schema_version_check
  CHECK (
    schema_version = 1
    OR (event_type IN ('PerceptionRecorded', 'EpisodeRecorded') AND schema_version = 2)
  );

CREATE POLICY cognitive_event_episode_former ON clockgrove.cognitive_events FOR INSERT
  WITH CHECK (
    event_type = 'EpisodeRecorded'
    AND clockgrove.runtime_can_access(tenant_id, privacy_class)
    AND principal_id = clockgrove.runtime_principal_id()
    AND principal_id = 'system:world:' || world_id
    AND EXISTS (
      SELECT 1
        FROM clockgrove.authority_decisions AS decision
       WHERE decision.tenant_id = cognitive_events.tenant_id
         AND decision.authority_decision_id = cognitive_events.authority_decision_id
         AND decision.command_id = cognitive_events.command_id
         AND decision.outcome = 'allow'
         AND decision.world_id = cognitive_events.world_id
         AND decision.timeline_id = cognitive_events.timeline_id
    )
  );

-- The episode pass links a proposal to the actor's earlier episode of the same source event; this keeps
-- that lookup to the actor's episodes of that event instead of its whole cognitive stream.
CREATE INDEX cognitive_events_episode_source ON clockgrove.cognitive_events
  (tenant_id, world_id, timeline_id, actor_id, (payload->>'sourceEventId'))
  WHERE event_type = 'EpisodeRecorded';
