-- A conversation's channel is an opaque handle its client chooses (issue 2085): the engine keeps no
-- list of them. Stored conversations keep the handle they have.
ALTER TABLE clockgrove.conversation_sessions
  DROP CONSTRAINT conversation_sessions_channel_check,
  ADD CONSTRAINT conversation_sessions_channel_check CHECK (((octet_length(channel) >= 1) AND (octet_length(channel) <= 256))),
  ALTER COLUMN channel SET DEFAULT 'default'::text;
ALTER TABLE clockgrove.channel_bindings
  DROP CONSTRAINT channel_bindings_channel_check,
  ADD CONSTRAINT channel_bindings_channel_check CHECK (((octet_length(channel) >= 1) AND (octet_length(channel) <= 256)));
