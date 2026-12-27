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

-- Compare only a desk page. Include every living world, even archived and shared ones.
CREATE FUNCTION clockgrove.queue_orphan_media(page jsonb) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  INSERT INTO clockgrove_birth.expired_media (digest, sender, upload, subject)
    SELECT p.digest, 'world', false, p.item
      FROM jsonb_to_recordset(page) AS p(digest text, item text)
     WHERE NOT EXISTS (SELECT FROM clockgrove.worlds w
       WHERE clockgrove.media_world_digest(w.tenant_id,w.world_id) = p.digest)
     LIMIT 50
    ON CONFLICT DO NOTHING
$$;

-- One cron interval before a failed or interrupted claim is due again. No locks over HTTP.
CREATE FUNCTION clockgrove.claim_expired_media()
RETURNS TABLE(digest text, sender text, upload boolean, subject text)
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH due AS (
    SELECT m.digest, m.upload, m.subject FROM clockgrove_birth.expired_media m
     WHERE m.next_at <= statement_timestamp() ORDER BY m.next_at LIMIT 20 FOR UPDATE SKIP LOCKED
  )
  UPDATE clockgrove_birth.expired_media m SET next_at = statement_timestamp() + interval '5 minutes'
    FROM due WHERE (m.digest,m.upload,m.subject) = (due.digest,due.upload,due.subject)
    RETURNING m.digest,m.sender,m.upload,m.subject
$$;

CREATE FUNCTION clockgrove.confirm_expired_media(d text, ticket boolean, id text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  DELETE FROM clockgrove_birth.expired_media WHERE digest = d AND upload = ticket AND subject = id
$$;
REVOKE ALL ON FUNCTION clockgrove.queue_orphan_media(jsonb), clockgrove.claim_expired_media(),
  clockgrove.confirm_expired_media(text,boolean,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.queue_orphan_media(jsonb), clockgrove.claim_expired_media(),
  clockgrove.confirm_expired_media(text,boolean,text) TO clockgrove_runtime;
