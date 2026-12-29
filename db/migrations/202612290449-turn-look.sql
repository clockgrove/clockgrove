ALTER TABLE clockgrove.turn_choices ADD COLUMN last_look jsonb;
GRANT UPDATE (last_look) ON clockgrove.turn_choices TO clockgrove_runtime;
