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

ALTER TABLE clockgrove.player_media_checks ADD COLUMN writing_until timestamptz;

-- A put can outlive both the check and its world. Transfer the writer's
-- lease to the removal queue on deletion. A lost reply or worker leaves
-- cleanup due after one ordinary removal retry interval.
CREATE FUNCTION clockgrove.player_media_write(t text,w text,id uuid,player text,action text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE deadline timestamptz;
BEGIN
  PERFORM clockgrove.require_media_account(t,w);
  IF action NOT IN ('start','renew','stored') OR action IS NULL THEN RETURN false; END IF;
  IF action <> 'stored' THEN deadline := clock_timestamp()+interval '5 minutes'; END IF;
  UPDATE clockgrove.player_media_checks SET writing_until=deadline
    WHERE tenant_id=t AND world_id=w AND job=id AND sender=player AND state='pending'
      AND CASE WHEN action='start' THEN writing_until IS NULL AND expires_at>clock_timestamp()
               ELSE writing_until IS NOT NULL END;
  IF FOUND THEN RETURN true; END IF;
  IF action <> 'start' THEN
    UPDATE clockgrove.player_media_removals SET next_at=coalesce(deadline,clock_timestamp())
      WHERE tenant_id=t AND digest=clockgrove.media_world_digest(t,w) AND job=id AND attempts=0;
  END IF;
  RETURN false;
END $$;
REVOKE ALL ON FUNCTION clockgrove.player_media_write(text,text,uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.player_media_write(text,text,uuid,text,text) TO clockgrove_runtime;

CREATE OR REPLACE FUNCTION clockgrove.queue_player_media_removal() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  INSERT INTO clockgrove.player_media_removals(tenant_id,digest,job,next_at)
    VALUES(OLD.tenant_id,clockgrove.media_world_digest(OLD.tenant_id,OLD.world_id),OLD.job,
      coalesce(OLD.writing_until,statement_timestamp()));
  RETURN OLD;
END $$;
