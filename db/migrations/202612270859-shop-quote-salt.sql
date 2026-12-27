-- Only new installations can contain player listings with tills.
ALTER TABLE clockgrove_birth.pack_installations ADD COLUMN shop_quote_salt uuid;
ALTER TABLE clockgrove_birth.pack_installations ALTER COLUMN shop_quote_salt SET DEFAULT gen_random_uuid();
