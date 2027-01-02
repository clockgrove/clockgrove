-- A player's preference follows them across places, independent of physical undo.
ALTER TABLE clockgrove.member_feed_cursors
  ADD COLUMN guest_assists boolean NOT NULL DEFAULT true;
