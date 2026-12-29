CREATE INDEX events_sealed_edits_idx ON clockgrove.journal_events
  (tenant_id, timeline_id, partition_id, partition_sequence)
  WHERE event_type = 'visitor.commons' AND
    (payload #>> '{fact,action}' = 'game-orders' OR
     (payload #>> '{fact,action}' = 'game-turn' AND payload #>> '{fact,turn,closed}' = 'everyone'));
