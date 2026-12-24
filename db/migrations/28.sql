-- A conversation's channel is an opaque handle its client chooses (issue 2085): the engine keeps no
-- list of them. Stored conversations keep the handle they have.
ALTER TABLE clockgrove.conversation_sessions
  DROP CONSTRAINT conversation_sessions_channel_check,
  ADD CONSTRAINT conversation_sessions_channel_check CHECK (((octet_length(channel) >= 1) AND (octet_length(channel) <= 256))),
  ALTER COLUMN channel SET DEFAULT 'default'::text;
ALTER TABLE clockgrove.channel_bindings
  DROP CONSTRAINT channel_bindings_channel_check,
  ADD CONSTRAINT channel_bindings_channel_check CHECK (((octet_length(channel) >= 1) AND (octet_length(channel) <= 256)));
-- A request that names no channel now reaches 'default'. Threads stored under the earlier default stay
-- reachable by such a request: `unnamed` marks them, computed once because bindings never change.
ALTER TABLE clockgrove.channel_bindings
  ADD COLUMN unnamed boolean GENERATED ALWAYS AS (channel = 'browser') STORED;
ALTER TABLE clockgrove.channel_bindings
  ALTER COLUMN unnamed DROP EXPRESSION,
  ALTER COLUMN unnamed SET DEFAULT false,
  ALTER COLUMN unnamed SET NOT NULL;
CREATE UNIQUE INDEX channel_bindings_unnamed_thread ON clockgrove.channel_bindings USING btree (tenant_id, world_id, timeline_id, principal_id, thread_id) WHERE unnamed;
