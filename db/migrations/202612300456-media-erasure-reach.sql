ALTER TABLE clockgrove.media_gone ADD COLUMN deletes_as text NOT NULL DEFAULT 'world'
  CHECK (deletes_as IN ('bringer', 'owner', 'world'));

DROP FUNCTION clockgrove.world_withdraws(text,text,text);
CREATE FUNCTION clockgrove.world_withdraws(t text, w text, thing text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT gone.deletes_as FROM clockgrove.journal_events AS e JOIN clockgrove.media_gone AS gone
      ON (gone.tenant_id, gone.world_id, gone.item_id) = (t, w, e.payload ->> 'mediaId')
   WHERE clockgrove.has_runtime_context(t) AND clockgrove.runtime_principal_id() = 'system:world:' || w
     AND NOT clockgrove.brought_media_held(t, w, thing)
     AND e.tenant_id = t AND e.world_id = w AND e.event_type = 'visitor.brought' AND e.payload ->> 'objectId' = thing
   LIMIT 1
$$;
REVOKE ALL ON FUNCTION clockgrove.world_withdraws(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.world_withdraws(text,text,text) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.erase_former_media(t text, w text, key text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  queued text;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE OR EXISTS (
    SELECT 1 FROM clockgrove.world_memberships AS m
     WHERE m.tenant_id = t AND m.world_id = w AND m.principal_id = clockgrove.runtime_principal_id()
       AND clockgrove.membership_in_force(m)) THEN RETURN NULL; END IF;
  INSERT INTO clockgrove.media_gone AS gone (tenant_id, world_id, item_id, principal_id, deletes_as)
    SELECT t, w, own.item_id, own.principal_id, 'bringer' FROM clockgrove.media_items AS own
     WHERE own.tenant_id = t AND own.world_id = w AND own.principal_id = clockgrove.runtime_principal_id()
       AND own.state <> 'erased'
       AND (key IN (own.item_id, 'brought.' || left(encode(sha256(convert_to(own.item_id, 'UTF8')), 'hex'), 32))
         OR EXISTS (SELECT 1 FROM clockgrove.media_uploads AS sent WHERE sent.tenant_id = t AND sent.world_id = w
           AND sent.item_id = own.item_id AND sent.principal_id = own.principal_id AND sent.upload_id = key))
    ON CONFLICT (tenant_id, world_id, item_id) DO UPDATE SET next_at = least(gone.next_at, statement_timestamp())
    RETURNING gone.item_id INTO queued;
  RETURN queued;
END $$;
REVOKE ALL ON FUNCTION clockgrove.erase_former_media(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.erase_former_media(text,text,text) TO clockgrove_runtime;

CREATE OR REPLACE FUNCTION clockgrove.forget_brought_media(t text, w text, item text) RETURNS TABLE(storage_key text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  thing text;
  bringer text;
  deleter text;
BEGIN
  SELECT e.payload ->> 'objectId', e.principal_id INTO thing, bringer FROM clockgrove.journal_events AS e
   WHERE e.tenant_id = t AND e.world_id = w AND e.event_type = 'visitor.brought' AND e.payload ->> 'mediaId' = item LIMIT 1;
  IF thing IS NULL THEN RETURN; END IF;
  deleter := clockgrove.begun_deletion_as(t, w, item, bringer);
  IF deleter IS NULL THEN
    RAISE EXCEPTION 'media deletion not begun' USING ERRCODE = '42501';
  END IF;
  INSERT INTO clockgrove.media_gone AS gone (tenant_id, world_id, item_id, principal_id, deletes_as)
    VALUES (t, w, item, bringer, deleter)
    ON CONFLICT (tenant_id, world_id, item_id) DO UPDATE SET next_at = least(gone.next_at, statement_timestamp());
  RETURN QUERY SELECT erased.storage_key FROM clockgrove.forget_media_thing(t, w, item, thing) AS erased;
END $$;

CREATE FUNCTION clockgrove.media_account_worlds(t text,w text) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT array_append(ARRAY(SELECT k.world_id FROM clockgrove_birth.kept_worlds k
    WHERE k.tenant_id=t AND k.town_world_id=w), w)
$$;
REVOKE ALL ON FUNCTION clockgrove.media_account_worlds(text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION clockgrove.decide_player_media(t text,w text,id uuid,decision text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  PERFORM clockgrove.require_media_account(t,w);
  UPDATE clockgrove.player_media_checks SET appeal=decision
    WHERE tenant_id=t AND world_id=ANY(clockgrove.media_account_worlds(t,w)) AND job=id AND appeal='open' AND decision IN ('upheld','overturned');
  RETURN FOUND;
END $$;

CREATE OR REPLACE FUNCTION clockgrove.player_media_report(t text,w text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  town text := clockgrove.governing_world(t,w);
  worlds text[] := clockgrove.media_account_worlds(t,w);
BEGIN
  PERFORM clockgrove.require_media_account(t,w);
  RETURN jsonb_build_object(
    'paintings',clockgrove.media_totals(t,town,'painting'),
    'sounds',clockgrove.media_totals(t,town,'sound'),
    'scenes',coalesce((SELECT jsonb_agg(ranked ORDER BY asks DESC,place,light,scene) FROM (
      SELECT place,light,scene,sum(asks) AS asks FROM clockgrove.media_shelf
        WHERE tenant_id=t AND world_id=town AND kind='painting' AND holder IS NULL AND state='kept'
        GROUP BY place,light,scene) ranked),'[]'),
    'counts',coalesce((SELECT jsonb_object_agg(outcome,held) FROM (
      SELECT outcome,sum(total) AS held FROM clockgrove.player_media_counts
        WHERE tenant_id=t AND world_id=ANY(worlds) GROUP BY outcome) summed),'{}'),
    'providerRefusal',(SELECT media_refusal FROM clockgrove.rerun_budgets
      WHERE tenant_id=t AND world_id=clockgrove.governing_world(t,w) AND purpose='media'),
    'chargedMicrousd',coalesce((SELECT charged_microusd FROM clockgrove.rerun_budgets
      WHERE tenant_id=t AND world_id=clockgrove.governing_world(t,w) AND purpose='media'),0),
    -- Each world keeps up to 1,000 appeals. One report holds as many, open ones first.
    'appeals',coalesce((SELECT jsonb_agg(jsonb_build_object('id',job,'worldId',world_id,'sender',sender,
      'category',category,'mode',mode,'at',appealed_at,'status',appeal) ORDER BY appealed_at DESC,job) FROM (
      SELECT * FROM clockgrove.player_media_checks
        WHERE tenant_id=t AND world_id=ANY(worlds) AND appeal IS NOT NULL
        ORDER BY (appeal='open') DESC,appealed_at DESC,job LIMIT 1000) page),'[]'),
    -- Show the same page size as the withdrawal worker, including requests
    -- that have not yet reached object cleanup.
    'withdrawals',coalesce((SELECT jsonb_agg(page) FROM (
      SELECT item_id AS item,world_id AS "worldId",tries AS attempts,next_at FROM clockgrove.media_gone
        WHERE tenant_id=t AND world_id=ANY(worlds) ORDER BY next_at,item_id LIMIT 20) page),'[]'),
    'removals',coalesce((SELECT jsonb_agg(page) FROM (
      SELECT job,world AS "worldId",attempts,next_at FROM unnest(worlds) AS world
        JOIN clockgrove.player_media_removals ON tenant_id=t AND digest=clockgrove.media_world_digest(t,world)
        ORDER BY next_at,job LIMIT 20) page),'[]'));
END $$;

CREATE OR REPLACE FUNCTION clockgrove.queue_player_media(t text,w text,id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  PERFORM clockgrove.require_media_account(t,w);
  INSERT INTO clockgrove.media_gone AS gone (tenant_id,world_id,item_id,principal_id)
    SELECT t,c.world_id,id::text,c.sender FROM clockgrove.player_media_checks c
    JOIN clockgrove.media_items i ON (i.tenant_id,i.world_id,i.item_id,i.principal_id)=(t,c.world_id,id::text,c.sender)
    WHERE c.tenant_id=t AND c.world_id=ANY(clockgrove.media_account_worlds(t,w)) AND c.job=id AND c.state IN ('file','words') AND i.state<>'erased'
    ON CONFLICT (tenant_id,world_id,item_id) DO UPDATE SET next_at=least(gone.next_at,statement_timestamp());
  RETURN FOUND;
END $$;
