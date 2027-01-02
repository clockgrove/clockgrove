-- Presentation is personal and independent of the world's authority to make media.
CREATE TABLE clockgrove.turn_choices (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  principal_id text NOT NULL,
  pictures boolean NOT NULL,
  sound boolean NOT NULL,
  last_look jsonb,
  PRIMARY KEY (tenant_id, world_id, timeline_id, principal_id),
  FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id) ON DELETE CASCADE
);
ALTER TABLE clockgrove.turn_choices ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.turn_choices FORCE ROW LEVEL SECURITY;
CREATE POLICY turn_choices_player ON clockgrove.turn_choices
  USING (clockgrove.has_runtime_context(tenant_id) AND principal_id = clockgrove.runtime_principal_id())
  WITH CHECK (clockgrove.has_runtime_context(tenant_id) AND principal_id = clockgrove.runtime_principal_id());
GRANT SELECT, INSERT, UPDATE (pictures, sound, last_look) ON clockgrove.turn_choices TO clockgrove_runtime;
