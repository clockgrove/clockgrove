-- Same UTF-8 bytes as worldDigest. Fixing the encoding makes this expression indexable.
CREATE FUNCTION clockgrove.media_world_digest(t text, w text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path TO pg_catalog AS $$
  SELECT encode(sha256(convert_to(t,'UTF8') || '\x00'::bytea || convert_to(w,'UTF8')), 'hex')
$$;
CREATE INDEX worlds_media_digest ON clockgrove.worlds (clockgrove.media_world_digest(tenant_id,world_id));

-- Outside the world cascade. Historical inventory has only the issuer digest, no tenant name.
CREATE TABLE clockgrove_birth.expired_media (
  tenant_id text,
  digest text NOT NULL,
  sender text NOT NULL,
  upload boolean NOT NULL,
  subject text NOT NULL,
  next_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (digest, upload, subject)
);
ALTER TABLE clockgrove_birth.expired_media ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove_birth.expired_media FORCE ROW LEVEL SECURITY;
CREATE INDEX expired_media_due ON clockgrove_birth.expired_media (next_at);
