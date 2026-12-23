-- What the world keeps of a media desk item (issue 1926): the desk's random id, its kind and its
-- checked words, for the sender only. Never the file: the desk keeps that in the owner's bucket.
-- `state` is `kept` (the desk keeps the file), `words` (the desk erased the file, the words stay) or
-- `erased` (a marker with no words, so the item's receipt is never accepted again).
CREATE TABLE clockgrove.media_desk_items (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  item_id text NOT NULL
    CHECK (item_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  principal_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('photo', 'sound')),
  state text NOT NULL CHECK (state IN ('kept', 'words', 'erased')),
  words text CHECK (char_length(words) BETWEEN 1 AND 65536),
  recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  CHECK ((state = 'erased') = (words IS NULL)),
  PRIMARY KEY (tenant_id, world_id, item_id),
  FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove.worlds(tenant_id, world_id) ON DELETE CASCADE
);
ALTER TABLE clockgrove.media_desk_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.media_desk_items FORCE ROW LEVEL SECURITY;
CREATE POLICY media_desk_item_sender ON clockgrove.media_desk_items
  USING (clockgrove.has_runtime_context(tenant_id) AND principal_id = clockgrove.runtime_principal_id())
  WITH CHECK (clockgrove.has_runtime_context(tenant_id) AND principal_id = clockgrove.runtime_principal_id());
GRANT SELECT, INSERT, DELETE ON clockgrove.media_desk_items TO clockgrove_runtime;
