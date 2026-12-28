CREATE OR REPLACE FUNCTION clockgrove.end_undo() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  gone text;
BEGIN
  SELECT l.timeline_id INTO gone FROM clockgrove.undo_lines l WHERE (l.tenant_id, l.world_id) = (NEW.tenant_id, NEW.world_id);
  IF FOUND THEN
    -- Media erasure applies across the world. A death belongs only to its event timeline.
    IF TG_ARGV[0] = 'timeline' THEN
      IF gone IS DISTINCT FROM NEW.timeline_id THEN RETURN NULL; END IF;
    END IF;
    -- An undo under way ends first, and is not read past.
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('undo/' || NEW.tenant_id || '/' || gone, 2172));
    PERFORM clockgrove.trim_undo(NEW.tenant_id, gone, 0);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.end_undo() FROM PUBLIC;

CREATE CONSTRAINT TRIGGER final_death_ends_undo AFTER INSERT ON clockgrove.journal_events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.event_type = 'visitor.care' AND NEW.payload @> '{"action":{"kind":"fatal"},"finalDeath":true}'::jsonb)
  EXECUTE FUNCTION clockgrove.end_undo('timeline');

CREATE INDEX command_receipts_fatal_idx ON clockgrove.command_receipts
  (tenant_id, (result #>> '{value,refusal,fatalScene}'), committed_at DESC, command_id)
  WHERE result #>> '{value,refusal,fatalScene}' IS NOT NULL;
