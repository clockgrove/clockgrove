-- Private play receipts follow the timeline, including across changes of place.
CREATE TABLE clockgrove.player_history (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  principal_id text NOT NULL,
  act_id text NOT NULL,
  position bigint GENERATED ALWAYS AS IDENTITY,
  partition_id text NOT NULL,
  through_sequence bigint NOT NULL,
  summary jsonb NOT NULL,
  PRIMARY KEY (tenant_id, world_id, timeline_id, principal_id, act_id),
  FOREIGN KEY (tenant_id, world_id, timeline_id)
    REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id) ON DELETE CASCADE
);
CREATE INDEX player_history_recent ON clockgrove.player_history
  (tenant_id, world_id, timeline_id, principal_id, position DESC);
ALTER TABLE clockgrove.player_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.player_history FORCE ROW LEVEL SECURITY;
CREATE POLICY player_history_owner ON clockgrove.player_history
  USING (clockgrove.feed_cursor_owner(tenant_id,world_id,timeline_id,principal_id))
  WITH CHECK (clockgrove.feed_cursor_owner(tenant_id,world_id,timeline_id,principal_id));
GRANT SELECT, INSERT ON clockgrove.player_history TO clockgrove_runtime;
