-- Queue only an attached player item in the credential's world. The normal
-- withdrawal worker takes the item lock and forgets all derived material.
CREATE FUNCTION clockgrove.queue_player_media(t text,w text,id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  PERFORM clockgrove.require_media_account(t,w);
  INSERT INTO clockgrove.media_desk_gone AS gone (tenant_id,world_id,item_id,principal_id)
    SELECT t,w,id::text,c.sender FROM clockgrove.player_media_checks c
    JOIN clockgrove.media_desk_items i ON (i.tenant_id,i.world_id,i.item_id,i.principal_id)=(t,w,id::text,c.sender)
    WHERE c.tenant_id=t AND c.world_id=w AND c.job=id AND c.state IN ('file','words') AND i.state<>'erased'
    ON CONFLICT (tenant_id,world_id,item_id) DO UPDATE SET next_at=least(gone.next_at,statement_timestamp());
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION clockgrove.queue_player_media(text,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.queue_player_media(text,text,uuid) TO clockgrove_runtime;

-- Both a withdrawal and a sender replacing an unplaced item with an
-- erased marker must leave a storage obligation in the same commit.
CREATE FUNCTION clockgrove.retire_player_media() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  DELETE FROM clockgrove.player_media_checks WHERE tenant_id=NEW.tenant_id AND world_id=NEW.world_id
    AND job=NEW.item_id::uuid AND sender=NEW.principal_id AND state IN ('file','words');
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION clockgrove.retire_player_media() FROM PUBLIC;
CREATE TRIGGER retire_player_media AFTER INSERT OR UPDATE OF state ON clockgrove.media_desk_items
  FOR EACH ROW WHEN (NEW.state='erased') EXECUTE FUNCTION clockgrove.retire_player_media();

-- Recovery can run after either upload binding has been disabled.
CREATE FUNCTION clockgrove.player_media_attached(t text,w text,id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  PERFORM clockgrove.require_media_account(t,w);
  RETURN EXISTS (SELECT FROM clockgrove.player_media_checks WHERE tenant_id=t AND world_id=w
    AND job=id AND state IN ('file','words'));
END $$;
REVOKE ALL ON FUNCTION clockgrove.player_media_attached(text,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.player_media_attached(text,text,uuid) TO clockgrove_runtime;

CREATE OR REPLACE FUNCTION clockgrove.player_media_report(t text,w text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  PERFORM clockgrove.require_media_account(t,w);
  RETURN jsonb_build_object(
    'counts',coalesce((SELECT jsonb_object_agg(outcome,total) FROM clockgrove.player_media_counts
      WHERE tenant_id=t AND world_id=w),'{}'),
    'chargedMicrousd',coalesce((SELECT charged_microusd FROM clockgrove.rerun_budgets
      WHERE tenant_id=t AND world_id=clockgrove.governing_world(t,w) AND purpose='media'),0),
    'appeals',coalesce((SELECT jsonb_agg(jsonb_build_object('id',job,'sender',sender,'category',category,
      'mode',mode,'at',appealed_at,'status',appeal) ORDER BY appealed_at DESC,job)
      FROM clockgrove.player_media_checks WHERE tenant_id=t AND world_id=w AND appeal IS NOT NULL),'[]'),
    -- Show the same page size as the withdrawal worker, including requests
    -- that have not yet reached object cleanup.
    'withdrawals',coalesce((SELECT jsonb_agg(page) FROM (
      SELECT item_id AS item,tries AS attempts,next_at FROM clockgrove.media_desk_gone
        WHERE tenant_id=t AND world_id=w ORDER BY next_at,item_id LIMIT 20) page),'[]'),
    'removals',coalesce((SELECT jsonb_agg(page) FROM (
      SELECT job,attempts,next_at FROM clockgrove.player_media_removals
        WHERE tenant_id=t AND digest=clockgrove.media_world_digest(t,w)
        ORDER BY next_at,job LIMIT 20) page),'[]'));
END $$;
