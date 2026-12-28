ALTER TABLE clockgrove.member_feed_cursors
  ADD COLUMN look_partition_id text,
  ADD COLUMN look_sequence bigint CHECK (look_sequence >= 0),
  ADD CONSTRAINT visitor_look_position CHECK ((look_partition_id IS NULL) = (look_sequence IS NULL));
