-- Segment offsets and millisecond ranges belong to the checked words, even after file erasure.
ALTER TABLE clockgrove.media_desk_items ADD COLUMN times jsonb,
  ADD CONSTRAINT media_times_with_words CHECK (
    times IS NULL OR (kind = 'sound' AND words IS NOT NULL AND jsonb_typeof(times) = 'array')
  );

-- Both a player's withdrawal and a desk disappearance clear words in place.
CREATE FUNCTION clockgrove.clear_media_times() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  NEW.times := NULL;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.clear_media_times() FROM PUBLIC;
CREATE TRIGGER media_times_erased BEFORE UPDATE OF words ON clockgrove.media_desk_items
  FOR EACH ROW WHEN (NEW.words IS DISTINCT FROM OLD.words)
  EXECUTE FUNCTION clockgrove.clear_media_times();
