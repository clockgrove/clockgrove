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
