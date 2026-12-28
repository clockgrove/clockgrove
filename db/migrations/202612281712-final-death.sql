CREATE CONSTRAINT TRIGGER final_death_ends_undo AFTER INSERT ON clockgrove.journal_events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.event_type = 'visitor.care' AND NEW.payload @> '{"action":{"kind":"fatal"},"finalDeath":true}'::jsonb)
  EXECUTE FUNCTION clockgrove.end_undo();

CREATE INDEX command_receipts_fatal_idx ON clockgrove.command_receipts
  (tenant_id, (result #>> '{value,refusal,fatalScene}'), committed_at DESC, command_id)
  WHERE result #>> '{value,refusal,fatalScene}' IS NOT NULL;
