-- A score carried across games is found again by its key once the world's state no longer keeps it
-- (issue 2173).
CREATE INDEX events_game_table_idx ON clockgrove.events (tenant_id, timeline_id, partition_id, (payload #>> '{fact,table,key}'), partition_sequence DESC)
  WHERE event_type = 'visitor.commons' AND payload #>> '{fact,table,key}' IS NOT NULL;
