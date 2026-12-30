CREATE CONSTRAINT TRIGGER irreversible_use_ends_undo AFTER INSERT ON clockgrove.journal_events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.event_type = 'visitor.use' AND NEW.payload @> '{"confirmed":true,"irreversible":true}'::jsonb)
  EXECUTE FUNCTION clockgrove.end_undo('timeline');
