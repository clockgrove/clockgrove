ALTER TABLE clockgrove.artifact_references ADD COLUMN removal_attempted_at timestamptz;
CREATE INDEX artifact_removal_order_idx ON clockgrove.artifact_references
  (coalesce(removal_attempted_at, erased_at)) WHERE erased_at IS NOT NULL AND storage_key IS NOT NULL;

CREATE OR REPLACE FUNCTION clockgrove.sweep_forgotten_media() RETURNS TABLE(storage_key text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  due record;
  runs text[];
BEGIN
  FOR due IN SELECT f.tenant_id AS t, f.world_id AS w, f.object_id AS thing FROM clockgrove.media_forgettings AS f
    WHERE f.swept_at IS NULL AND f.forgotten_at <= statement_timestamp() - interval '1 hour'
    ORDER BY f.forgotten_at LIMIT 20
  LOOP
    CONTINUE WHEN NOT pg_try_advisory_xact_lock(hashtextextended('brought-media/' || due.t || '/' || due.w, 1930));
    SELECT coalesce(array_agg(f.run_id), '{}') INTO runs FROM clockgrove.media_forgotten_runs AS f
     WHERE (f.tenant_id, f.world_id, f.object_id) = (due.t, due.w, due.thing);
    PERFORM 1 FROM clockgrove.conversation_sessions AS open WHERE open.tenant_id = due.t AND open.session_id IN (
        SELECT r.session_id FROM clockgrove.agent_runs AS r WHERE r.tenant_id = due.t AND r.run_id = ANY (runs))
      ORDER BY open.session_id FOR UPDATE;
    PERFORM clockgrove.end_forgotten_runs(due.t, runs, true);
    PERFORM clockgrove.scrub_run_documents(due.t, runs);
    PERFORM clockgrove.erase_unclaimed_prompts(due.t, due.w, statement_timestamp() - interval '15 minutes');
    UPDATE clockgrove.media_forgettings AS f SET swept_at = statement_timestamp()
     WHERE (f.tenant_id, f.world_id, f.object_id) = (due.t, due.w, due.thing);
  END LOOP;
  RETURN QUERY WITH due_objects AS (
    SELECT kept.tenant_id, kept.artifact_id FROM clockgrove.artifact_references AS kept
     WHERE kept.erased_at IS NOT NULL AND kept.storage_key IS NOT NULL
     ORDER BY coalesce(kept.removal_attempted_at, kept.erased_at) LIMIT 100 FOR UPDATE SKIP LOCKED
  )
  UPDATE clockgrove.artifact_references AS kept SET removal_attempted_at = statement_timestamp()
    FROM due_objects AS d WHERE (kept.tenant_id, kept.artifact_id) = (d.tenant_id, d.artifact_id)
    RETURNING kept.storage_key;
END $$;

DROP FUNCTION clockgrove.take_expired_object();
-- Move an attempt behind waiting objects and outside this pass, even when its deletion fails.
-- Hold the key until the caller confirms deletion or commits the failed attempt.
CREATE FUNCTION clockgrove.take_expired_object(cutoff timestamptz)
RETURNS TABLE(storage_key text, tenant_id text, removal_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  taken clockgrove_birth.expired_objects;
BEGIN
  SELECT * INTO taken FROM clockgrove_birth.expired_objects o
   WHERE o.expired_at < cutoff ORDER BY o.expired_at LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stored-object/' || taken.storage_key, 2164));
  IF EXISTS (SELECT FROM clockgrove.artifact_references a
    WHERE a.tenant_id = taken.tenant_id AND a.storage_key = taken.storage_key AND a.erased_at IS NULL)
  THEN
    DELETE FROM clockgrove_birth.expired_objects o WHERE (o.tenant_id, o.removal_id) = (taken.tenant_id, taken.removal_id);
    RETURN QUERY SELECT NULL::text, taken.tenant_id, taken.removal_id;
  ELSE
    UPDATE clockgrove_birth.expired_objects o SET expired_at = statement_timestamp()
     WHERE (o.tenant_id, o.removal_id) = (taken.tenant_id, taken.removal_id);
    RETURN QUERY SELECT taken.storage_key, taken.tenant_id, taken.removal_id;
  END IF;
END $$;
REVOKE ALL ON FUNCTION clockgrove.take_expired_object(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.take_expired_object(timestamptz) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.expired_object_deleted(t text, id uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  DELETE FROM clockgrove_birth.expired_objects o WHERE (o.tenant_id, o.removal_id) = (t, id)
$$;
REVOKE ALL ON FUNCTION clockgrove.expired_object_deleted(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.expired_object_deleted(text, uuid) TO clockgrove_runtime;

-- A send response may be lost. The item, unlike the list of recent receipts,
-- lives until acknowledged or swept. Collection and expiration lock the same row.
ALTER TABLE clockgrove.media_items ADD COLUMN collect_by timestamptz;
CREATE INDEX media_collection_due ON clockgrove.media_items(collect_by) WHERE collect_by IS NOT NULL;
CREATE INDEX media_upload_item ON clockgrove.media_uploads(tenant_id,world_id,item_id) WHERE item_id IS NOT NULL;
CREATE POLICY media_item_live ON clockgrove.media_items AS RESTRICTIVE FOR SELECT
  USING (collect_by IS NULL OR collect_by > statement_timestamp());

CREATE FUNCTION clockgrove.collect_player_item(t text,w text,item text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE THEN RETURN false; END IF;
  UPDATE clockgrove.media_items SET collect_by=NULL
    WHERE tenant_id=t AND world_id=w AND item_id=item AND principal_id=clockgrove.runtime_principal_id()
      AND collect_by > statement_timestamp();
  RETURN FOUND OR EXISTS (SELECT FROM clockgrove.media_items
    WHERE tenant_id=t AND world_id=w AND item_id=item AND principal_id=clockgrove.runtime_principal_id()
      AND collect_by IS NULL);
END $$;
REVOKE ALL ON FUNCTION clockgrove.collect_player_item(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.collect_player_item(text,text,text) TO clockgrove_runtime;

-- A player can bring the item straight from send without polling collect.
CREATE FUNCTION clockgrove.collect_brought_item() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  UPDATE clockgrove.media_items SET collect_by=NULL WHERE tenant_id=NEW.tenant_id AND world_id=NEW.world_id
    AND item_id=NEW.payload->>'mediaId' AND collect_by IS NOT NULL;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.collect_brought_item() FROM PUBLIC;
CREATE TRIGGER collect_brought AFTER INSERT ON clockgrove.journal_events
  FOR EACH ROW WHEN (NEW.event_type='visitor.brought') EXECUTE FUNCTION clockgrove.collect_brought_item();

CREATE OR REPLACE FUNCTION clockgrove.claim_player_media_removals() RETURNS TABLE(id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE due_item record;
BEGIN
  -- Share the existing page size. A concurrent bring holds the item's shared lock.
  -- Unclaimed items never entered the journal. Retire the check directly
  -- without ending undo for unrelated play or accumulating erased markers.
  FOR due_item IN
    SELECT tenant_id,world_id,item_id,principal_id FROM clockgrove.media_items
      WHERE collect_by<=statement_timestamp() ORDER BY collect_by LIMIT 20 FOR UPDATE SKIP LOCKED
  LOOP
    CONTINUE WHEN NOT pg_try_advisory_xact_lock(hashtextextended(
      'media_items/' || due_item.tenant_id || '/' || due_item.world_id || '/' || due_item.item_id,1926));
    DELETE FROM clockgrove.media_items
      WHERE tenant_id=due_item.tenant_id AND world_id=due_item.world_id AND item_id=due_item.item_id;
    DELETE FROM clockgrove.player_media_checks
      WHERE tenant_id=due_item.tenant_id AND world_id=due_item.world_id AND job=due_item.item_id::uuid
        AND sender=due_item.principal_id AND state IN ('file','words');
    DELETE FROM clockgrove.media_uploads
      WHERE tenant_id=due_item.tenant_id AND world_id=due_item.world_id AND item_id=due_item.item_id;
  END LOOP;
  DELETE FROM clockgrove.player_media_checks WHERE job IN (
    SELECT job FROM clockgrove.player_media_checks WHERE expires_at<=statement_timestamp()
    ORDER BY expires_at LIMIT 20 FOR UPDATE SKIP LOCKED);
  RETURN QUERY WITH due AS (
    SELECT job FROM clockgrove.player_media_removals WHERE next_at<=statement_timestamp()
      ORDER BY next_at LIMIT 20 FOR UPDATE SKIP LOCKED
  )
  UPDATE clockgrove.player_media_removals r SET next_at=statement_timestamp()+interval '5 minutes',
    attempts=attempts+1 FROM due WHERE r.job=due.job RETURNING r.job;
END $$;

ALTER TABLE clockgrove.world_media ADD COLUMN things text[];
DROP FUNCTION clockgrove.begin_world_media(text,text,text,text,text,uuid,bigint,bigint,boolean);
CREATE FUNCTION clockgrove.begin_world_media(t text,w text,player text,kind text,m text,
  job uuid,allowance bigint,reserve bigint,automatic boolean,shown text[] DEFAULT '{}', sources text[] DEFAULT '{}')
RETURNS TABLE(status text, result bytea) LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE town text := clockgrove.governing_world(t,w); active boolean; was_busy boolean;
BEGIN
  IF clockgrove.runtime_can_access(t,'operator_evidence') IS NOT TRUE
     OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w
     OR clockgrove.world_is_ready(t,w) IS NOT TRUE THEN
    RAISE EXCEPTION 'world media refused' USING ERRCODE='42501';
  END IF;
  -- Resolve only the event IDs the listener perceived. No transcript or
  -- journal content is returned or passed to the factory by this lookup.
  IF cardinality(sources)>0 THEN
    shown := shown || ARRAY(SELECT DISTINCT payload->>'objectId' FROM clockgrove.journal_events
      WHERE tenant_id=t AND world_id=w AND event_id=ANY(sources)
        AND event_type='visitor.media' AND payload ? 'mediaId');
  END IF;
  IF cardinality(shown)>0 THEN
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('brought-media/' || t || '/' || w, 1930));
    IF EXISTS (SELECT FROM clockgrove.media_forgettings
               WHERE tenant_id=t AND world_id=w AND object_id=ANY(shown))
       OR EXISTS (SELECT FROM clockgrove.media_shelf_withdrawals
                  WHERE tenant_id=t AND world_id=w AND object_id=ANY(shown))
       OR EXISTS (SELECT FROM clockgrove.journal_events
                  WHERE tenant_id=t AND world_id=w AND event_type='visitor.withdrawn'
                    AND payload->>'objectId'=ANY(shown)) THEN
      RETURN QUERY SELECT 'refused'::text,NULL::bytea;
      RETURN;
    END IF;
  END IF;
  -- A collection cannot reserve, supersede or extend the lifetime of a job.
  IF job IS NULL THEN
    SELECT frame, busy, pending AND NOT superseded AND reserved_at > clock_timestamp() - interval '5 minutes'
      INTO result, was_busy, active FROM clockgrove.world_media
      WHERE tenant_id=t AND world_id=w AND holder=player AND medium=kind AND moment=m AND expires_at IS NULL;
    status := CASE WHEN result IS NOT NULL THEN 'kept' WHEN was_busy THEN 'busy' WHEN active THEN 'pending' ELSE 'refused' END;
    RETURN QUERY SELECT status, result;
    RETURN;
  END IF;
  -- The upsert locks this world's media account through lookup and admission.
  INSERT INTO clockgrove.rerun_budgets(tenant_id,world_id,purpose,limit_microusd)
    VALUES(t,town,'media',allowance)
    ON CONFLICT (tenant_id,world_id,purpose) DO UPDATE SET limit_microusd=excluded.limit_microusd;
  DELETE FROM clockgrove.world_media WHERE tenant_id=t AND world_id=w AND expires_at<=now();
  -- Cover the 190s factory deadline plus startup and settlement. A lost host
  -- must not prevent an explicit retry forever or permit an automatic retry.
  SELECT frame, busy, pending AND NOT superseded AND reserved_at > clock_timestamp() - interval '5 minutes'
    INTO result, was_busy, active FROM clockgrove.world_media
    WHERE tenant_id=t AND world_id=w AND holder=player AND medium=kind AND moment=m AND expires_at IS NULL;
  IF FOUND AND cardinality(shown)>0 THEN
    -- Two recordings can have identical words and therefore the same frame.
    UPDATE clockgrove.world_media SET things=ARRAY(SELECT DISTINCT id FROM unnest(things || shown) id)
      WHERE tenant_id=t AND world_id=w AND holder=player AND medium=kind AND moment=m
        AND expires_at IS NULL AND NOT things @> shown;
  END IF;
  IF was_busy IS NOT NULL AND NOT was_busy AND result IS NULL AND (automatic OR active) THEN
    status := CASE WHEN automatic THEN 'attempted' ELSE 'pending' END;
    RETURN QUERY SELECT status, result;
    RETURN;
  END IF;
  UPDATE clockgrove.world_media SET superseded=true
    WHERE tenant_id=t AND world_id=w AND holder=player AND medium=kind AND pending AND NOT superseded;
  IF result IS NOT NULL THEN
    status := 'kept';
  ELSE
    status := clockgrove.reserve_making(t,town,job,reserve);
    IF status='reserved' THEN
      -- A busy receipt has no outstanding work or frame to retain.
      IF was_busy THEN
        DELETE FROM clockgrove.world_media
          WHERE tenant_id=t AND world_id=w AND holder=player AND medium=kind AND moment=m AND expires_at IS NULL;
      END IF;
      UPDATE clockgrove.world_media SET expires_at=now()+interval '24 hours'
        WHERE tenant_id=t AND world_id=w AND holder=player AND medium=kind AND moment=m AND expires_at IS NULL;
      INSERT INTO clockgrove.world_media(tenant_id,world_id,dispatch,holder,medium,moment,ceiling,budget_world,things)
        VALUES(t,w,job,player,kind,m,reserve,town,shown);
    END IF;
  END IF;
  RETURN QUERY SELECT status, result;
END $$;
REVOKE ALL ON FUNCTION clockgrove.begin_world_media(text,text,text,text,text,uuid,bigint,bigint,boolean,text[],text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.begin_world_media(text,text,text,text,text,uuid,bigint,bigint,boolean,text[],text[]) TO clockgrove_runtime;

CREATE OR REPLACE FUNCTION clockgrove.delete_media_shelf_thing(t text,w text,id text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.runtime_can_access(t,'operator_evidence') IS NOT TRUE
     OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w THEN
    RAISE EXCEPTION 'media shelf refused' USING ERRCODE='42501';
  END IF;
  -- Private games sweep their own media in SQLite. The insert trigger removes
  -- existing paintings and the marker bars a look read before withdrawal.
  PERFORM pg_advisory_xact_lock(hashtextextended('brought-media/' || t || '/' || w, 1930));
  IF NOT EXISTS (SELECT FROM clockgrove.worlds WHERE tenant_id=t AND world_id=w) THEN RETURN; END IF;
  INSERT INTO clockgrove.media_shelf_withdrawals(tenant_id,world_id,object_id)
    VALUES(t,w,id) ON CONFLICT DO NOTHING;
END $$;
CREATE OR REPLACE FUNCTION clockgrove.forget_shelf_thing() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE gone text;
BEGIN
  IF TG_TABLE_NAME IN ('media_forgettings','media_shelf_withdrawals') THEN
    gone := NEW.object_id;
  ELSE
    gone := NEW.payload->>'objectId';
  END IF;
  -- Discard reservations too, so a late factory reply cannot restore a frame.
  -- Frames without provenance predate dependency tracking.
  PERFORM pg_advisory_xact_lock(hashtextextended('brought-media/' || NEW.tenant_id || '/' || NEW.world_id, 1930));
  DELETE FROM clockgrove.world_media WHERE tenant_id=NEW.tenant_id AND world_id=NEW.world_id
    AND (things IS NULL OR gone=ANY(things));
  DELETE FROM clockgrove.media_shelf
    WHERE tenant_id=NEW.tenant_id AND world_id=NEW.world_id AND gone=ANY(things);
  RETURN NULL;
END $$;
