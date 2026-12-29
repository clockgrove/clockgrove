-- The games store keeps keys and passes outside PostgreSQL. Keep only the world digest until
-- that store confirms deletion, including when a sweep fails between the two databases.
CREATE TABLE clockgrove_birth.expired_play (
  digest text PRIMARY KEY,
  expired_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
ALTER TABLE clockgrove_birth.expired_play ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove_birth.expired_play FORCE ROW LEVEL SECURITY;
CREATE INDEX expired_play_oldest ON clockgrove_birth.expired_play (expired_at);

CREATE FUNCTION clockgrove.retire_world_play() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  INSERT INTO clockgrove_birth.expired_play (digest)
    VALUES (clockgrove.media_world_digest(OLD.tenant_id, OLD.world_id)) ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.retire_world_play() FROM PUBLIC;
CREATE TRIGGER retire_world_play AFTER DELETE ON clockgrove_birth.kept_worlds
  FOR EACH ROW EXECUTE FUNCTION clockgrove.retire_world_play();

-- The caller holds the transaction until the games store has deleted the batch.
CREATE FUNCTION clockgrove.take_expired_play(p_limit integer) RETURNS SETOF text
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE retired text;
BEGIN
  FOR retired IN
    SELECT digest FROM clockgrove_birth.expired_play
    ORDER BY expired_at LIMIT greatest(p_limit, 0) FOR UPDATE SKIP LOCKED
  LOOP
    DELETE FROM clockgrove_birth.expired_play WHERE digest = retired;
    RETURN QUERY SELECT retired;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION clockgrove.take_expired_play(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.take_expired_play(integer) TO clockgrove_runtime;
