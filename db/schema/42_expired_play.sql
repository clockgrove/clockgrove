-- A hosted world can play in several definition stores over its lifetime.
-- A local world uses the single local store (empty definition).
CREATE TABLE clockgrove_birth.expired_play (
  digest text NOT NULL,
  definition text NOT NULL DEFAULT '',
  expired_at timestamptz DEFAULT statement_timestamp(),
  PRIMARY KEY (digest, definition)
);
ALTER TABLE clockgrove_birth.expired_play ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove_birth.expired_play FORCE ROW LEVEL SECURITY;
CREATE INDEX expired_play_oldest ON clockgrove_birth.expired_play (expired_at) WHERE expired_at IS NOT NULL;

-- Serialize first use with deletion. Only a kept world needs a cleanup destination.
CREATE FUNCTION clockgrove.register_world_play(t text, w text, store_digest text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF store_digest !~ '^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'Invalid definition'; END IF;
  PERFORM FROM clockgrove_birth.kept_worlds WHERE tenant_id = t AND world_id = w FOR KEY SHARE;
  IF FOUND THEN
    INSERT INTO clockgrove_birth.expired_play (digest, definition, expired_at)
      VALUES (clockgrove.media_world_digest(t, w), store_digest, NULL) ON CONFLICT DO NOTHING;
  END IF;
END $$;
REVOKE ALL ON FUNCTION clockgrove.register_world_play(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.register_world_play(text,text,text) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.retire_world_play() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE retired text := clockgrove.media_world_digest(OLD.tenant_id, OLD.world_id);
BEGIN
  UPDATE clockgrove_birth.expired_play SET expired_at = statement_timestamp() WHERE digest = retired;
  IF NOT FOUND THEN
    INSERT INTO clockgrove_birth.expired_play (digest) VALUES (retired);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.retire_world_play() FROM PUBLIC;
CREATE TRIGGER retire_world_play AFTER DELETE ON clockgrove_birth.kept_worlds
  FOR EACH ROW EXECUTE FUNCTION clockgrove.retire_world_play();

-- The caller holds the transaction until the games store has deleted the batch.
CREATE FUNCTION clockgrove.take_expired_play(p_limit integer) RETURNS TABLE(digest text, definition text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE retired record;
BEGIN
  FOR retired IN
    SELECT p.digest, p.definition FROM clockgrove_birth.expired_play p WHERE p.expired_at IS NOT NULL
    ORDER BY p.expired_at LIMIT greatest(p_limit, 0) FOR UPDATE SKIP LOCKED
  LOOP
    DELETE FROM clockgrove_birth.expired_play p
      WHERE p.digest = retired.digest AND p.definition = retired.definition;
    RETURN QUERY SELECT retired.digest, retired.definition;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION clockgrove.take_expired_play(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.take_expired_play(integer) TO clockgrove_runtime;
