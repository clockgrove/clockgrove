-- Same UTF-8 bytes as worldDigest. Fixing the encoding makes this expression indexable.
CREATE FUNCTION clockgrove.media_world_digest(t text, w text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path TO pg_catalog AS $$
  SELECT encode(sha256(convert_to(t,'UTF8') || '\x00'::bytea || convert_to(w,'UTF8')), 'hex')
$$;
