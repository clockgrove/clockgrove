-- When a player last arrived in a room, which every look asks. Their moves since then aren't read.
CREATE INDEX events_arrival_idx ON clockgrove.journal_events (tenant_id, timeline_id, partition_id, principal_id, partition_sequence)
  WHERE event_type = 'VisitorTransition' AND (payload->>'kind' = 'joined' OR payload->>'crossing' = 'arrives');

-- What a player asked to hear, or not to, which every look and act reads.
CREATE INDEX events_hearing_idx ON clockgrove.journal_events (tenant_id, timeline_id, partition_id, partition_sequence)
  WHERE event_type = 'visitor.hearing';
