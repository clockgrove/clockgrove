-- Players see only their own media agreements and uploads.
-- `notice` is the version of the notice the player said yes to; a changed notice asks again.
-- `finders_open`: that notice says whoever finds what they bring can open its file.
CREATE TABLE clockgrove.media_consents (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  principal_id text NOT NULL,
  notice text NOT NULL CHECK (notice ~ '^[0-9a-f]{64}$'),
  agreed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  finders_open boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id, world_id, principal_id),
  FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove.worlds(tenant_id, world_id) ON DELETE CASCADE
);
ALTER TABLE clockgrove.media_consents ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.media_consents FORCE ROW LEVEL SECURITY;
CREATE POLICY media_consent_player ON clockgrove.media_consents
  USING (clockgrove.has_runtime_context(tenant_id) AND principal_id = clockgrove.runtime_principal_id())
  WITH CHECK (clockgrove.has_runtime_context(tenant_id) AND principal_id = clockgrove.runtime_principal_id());
GRANT SELECT, INSERT, DELETE ON clockgrove.media_consents TO clockgrove_runtime;

-- A passed upload names its item. A refusal or failed check records its outcome.
-- The runtime changes state by deleting and inserting within one transaction.
CREATE TABLE clockgrove.media_uploads (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  upload_id text NOT NULL
    CHECK (upload_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  principal_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('photo', 'sound')),
  state text NOT NULL CHECK (state IN ('checking', 'passed', 'refused', 'unchecked')),
  outcome text CHECK (outcome ~ '^[a-z][a-z-]{0,31}$'),
  item_id text
    CHECK (item_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  CHECK ((state = 'passed') = (item_id IS NOT NULL)),
  CHECK ((state IN ('refused', 'unchecked')) = (outcome IS NOT NULL)),
  PRIMARY KEY (tenant_id, world_id, upload_id),
  FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove.worlds(tenant_id, world_id) ON DELETE CASCADE
);
CREATE INDEX media_uploads_open ON clockgrove.media_uploads
  (tenant_id, world_id, kind, expires_at) WHERE state = 'checking';
CREATE INDEX media_uploads_by_player ON clockgrove.media_uploads
  (tenant_id, world_id, principal_id, issued_at);
ALTER TABLE clockgrove.media_uploads ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.media_uploads FORCE ROW LEVEL SECURITY;
CREATE POLICY media_upload_player ON clockgrove.media_uploads
  USING (clockgrove.has_runtime_context(tenant_id) AND principal_id = clockgrove.runtime_principal_id())
  WITH CHECK (clockgrove.has_runtime_context(tenant_id) AND principal_id = clockgrove.runtime_principal_id());
GRANT SELECT, INSERT, DELETE ON clockgrove.media_uploads TO clockgrove_runtime;

-- Room for one more of a kind: whether a world moderator muted the caller, and how many items of
-- the kind (kept, or kept as words) and unexpired uploads still being checked the caller and the
-- whole world hold. Only counts leave it, and only to a caller with the tenant's runtime context.
CREATE FUNCTION clockgrove.media_room(t text, w text, k text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH held AS (
    SELECT principal_id FROM clockgrove.media_items
      WHERE tenant_id = t AND world_id = w AND kind = k AND state IN ('kept', 'words')
    UNION ALL
    SELECT principal_id FROM clockgrove.media_uploads
      WHERE tenant_id = t AND world_id = w AND kind = k AND state = 'checking'
        AND expires_at > statement_timestamp()
  )
  SELECT jsonb_build_object(
    'muted', clockgrove.visitor_restricted(t,w,clockgrove.runtime_principal_id(),'mute'),
    'mine', (SELECT count(*) FROM held WHERE principal_id = clockgrove.runtime_principal_id()),
    'world', (SELECT count(*) FROM held))
  WHERE clockgrove.has_runtime_context(t)
$$;
REVOKE ALL ON FUNCTION clockgrove.media_room(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.media_room(text, text, text) TO clockgrove_runtime;

-- Whether the caller may open a kept item's file: their own, or one whose sender's yes stands to the
-- current notice that says finders can open it (issue 1931). Nobody opens one that is being erased, as a torn
-- one is (issue 1932). NULL without the tenant's runtime context.
CREATE FUNCTION clockgrove.media_file_opens(t text, w text, item text, current_notice text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT EXISTS (
    SELECT FROM clockgrove.media_items AS kept
     WHERE (kept.tenant_id, kept.world_id, kept.item_id, kept.state) = (t, w, item, 'kept')
       AND NOT EXISTS (SELECT FROM clockgrove.player_mutes AS mute
         WHERE (mute.tenant_id, mute.world_id, mute.principal_id, mute.muted_id) =
           (t, w, clockgrove.runtime_principal_id(), kept.principal_id))
       AND (kept.principal_id = clockgrove.runtime_principal_id() OR EXISTS (
         SELECT FROM clockgrove.media_consents AS yes
          WHERE (yes.tenant_id, yes.world_id, yes.principal_id) = (t, w, kept.principal_id)
            AND yes.finders_open AND yes.notice = current_notice))
       AND NOT EXISTS (SELECT FROM clockgrove.media_gone AS gone
         WHERE (gone.tenant_id, gone.world_id, gone.item_id) = (t, w, item)))
  WHERE clockgrove.has_runtime_context(t)
$$;
REVOKE ALL ON FUNCTION clockgrove.media_file_opens(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.media_file_opens(text, text, text, text) TO clockgrove_runtime;

-- Called under the world and kind lock, both at issue and at attachment.
CREATE FUNCTION clockgrove.media_upload_refusal(t text,w text,k text,per_player bigint,total bigint,reserved text)
RETURNS text LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path TO pg_catalog AS $$
DECLARE room jsonb; held integer := 0;
BEGIN
  room := clockgrove.media_room(t,w,k);
  IF room IS NULL THEN RAISE EXCEPTION 'file capacity unavailable'; END IF;
  IF (room->>'muted')::boolean THEN RETURN 'player_muted'; END IF;
  -- A still-live reservation of this player already holds the item's place.
  IF reserved IS NOT NULL AND EXISTS (
    SELECT FROM clockgrove.media_uploads WHERE tenant_id=t AND world_id=w AND kind=k
      AND upload_id=reserved AND state='checking' AND expires_at>statement_timestamp()
  ) THEN held := 1; END IF;
  IF (room->>'mine')::bigint - held >= per_player THEN RETURN 'player_limit'; END IF;
  IF (room->>'world')::bigint - held >= total THEN RETURN 'world_limit'; END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.media_upload_refusal(text,text,text,bigint,bigint,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.media_upload_refusal(text,text,text,bigint,bigint,text) TO clockgrove_runtime;

-- The lock and count need separate snapshots. A volatile invoker function sees a
-- concurrent winner after waiting, while the player's row policies still apply.
CREATE FUNCTION clockgrove.issue_media_upload(t text,w text,k text,id text,lifetime integer,
  per_player bigint,total bigint,history integer)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path TO pg_catalog AS $$
DECLARE refusal text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('media_uploads/' || t || '/' || w || '/' || k,1929));
  refusal := clockgrove.media_upload_refusal(t,w,k,per_player,total,NULL);
  IF refusal IS NOT NULL THEN RETURN refusal; END IF;
  DELETE FROM clockgrove.media_uploads WHERE tenant_id=t AND world_id=w AND upload_id IN (
    SELECT upload_id FROM clockgrove.media_uploads WHERE tenant_id=t AND world_id=w
      AND (state <> 'checking' OR expires_at <= statement_timestamp())
    ORDER BY issued_at DESC,upload_id OFFSET history);
  INSERT INTO clockgrove.media_uploads
    (tenant_id,world_id,upload_id,principal_id,kind,state,issued_at,expires_at)
    VALUES (t,w,id,clockgrove.runtime_principal_id(),k,'checking',statement_timestamp(),
      statement_timestamp()+make_interval(secs => lifetime));
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.issue_media_upload(text,text,text,text,integer,bigint,bigint,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.issue_media_upload(text,text,text,text,integer,bigint,bigint,integer) TO clockgrove_runtime;
