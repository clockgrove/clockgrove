CREATE OR REPLACE FUNCTION clockgrove.queue_player_media(t text,w text,id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  PERFORM clockgrove.require_media_account(t,w);
  INSERT INTO clockgrove.media_gone AS gone (tenant_id,world_id,item_id,principal_id,deletes_as)
    SELECT t,c.world_id,id::text,c.sender,'owner' FROM clockgrove.player_media_checks c
    JOIN clockgrove.media_items i ON (i.tenant_id,i.world_id,i.item_id,i.principal_id)=(t,c.world_id,id::text,c.sender)
    WHERE c.tenant_id=t AND c.world_id=ANY(clockgrove.media_account_worlds(t,w)) AND c.job=id AND c.state IN ('file','words') AND i.state<>'erased'
    ON CONFLICT (tenant_id,world_id,item_id) DO UPDATE SET next_at=least(gone.next_at,statement_timestamp());
  RETURN FOUND;
END $$;
