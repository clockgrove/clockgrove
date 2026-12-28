-- One private deal sequence per town. Birth streams stay fixed when the town deals again.
ALTER TABLE clockgrove.worlds ADD COLUMN private_deal_cursor text;
ALTER TABLE clockgrove_birth.world_birth_states ADD COLUMN deal_streams jsonb;
