-- A seat follows its player across places. Keep one journal position per place.
ALTER TABLE clockgrove.member_feed_cursors
  ADD COLUMN guest_game_positions jsonb NOT NULL DEFAULT '{}';
