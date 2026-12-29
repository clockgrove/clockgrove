-- No deployed world used the separate file store. Never discard a pending deletion.
DO $$
BEGIN
  IF EXISTS (SELECT FROM clockgrove_birth.expired_media) THEN
    RAISE EXCEPTION 'unresolved legacy media deletions';
  END IF;
END $$;
DROP TABLE clockgrove_birth.expired_media;
DROP INDEX clockgrove.worlds_media_digest, clockgrove.media_desk_items_kept_idx;
ALTER TABLE clockgrove.media_desk_items DROP COLUMN compared_at, DROP COLUMN missing;

ALTER TABLE clockgrove.media_desk_items RENAME TO media_items;
ALTER TABLE clockgrove.media_desk_consents RENAME TO media_consents;
ALTER TABLE clockgrove.media_desk_tickets RENAME TO media_uploads;
ALTER TABLE clockgrove.media_uploads RENAME COLUMN ticket_id TO upload_id;
ALTER TABLE clockgrove.media_desk_gone RENAME TO media_gone;

ALTER INDEX clockgrove.media_desk_tickets_open RENAME TO media_uploads_open;
ALTER INDEX clockgrove.media_desk_tickets_by_player RENAME TO media_uploads_by_player;
ALTER INDEX clockgrove.media_desk_gone_next_idx RENAME TO media_gone_next_idx;
ALTER POLICY media_desk_item_sender ON clockgrove.media_items RENAME TO media_item_sender;
ALTER POLICY media_desk_consent_player ON clockgrove.media_consents RENAME TO media_consent_player;
ALTER POLICY media_desk_ticket_player ON clockgrove.media_uploads RENAME TO media_upload_player;
ALTER TRIGGER media_desk_gone_ends_undo ON clockgrove.media_gone RENAME TO media_gone_ends_undo;
ALTER TRIGGER media_desk_items_end_undo ON clockgrove.media_items RENAME TO media_items_end_undo;

ALTER FUNCTION clockgrove.media_desk_room(text,text,text) RENAME TO media_room;
ALTER FUNCTION clockgrove.media_desk_closed(text,text,text) RENAME TO media_closed;
ALTER FUNCTION clockgrove.media_desk_gone_due(integer,text) RENAME TO media_gone_due;
ALTER FUNCTION clockgrove.desk_withdraws(text,text,text) RENAME TO world_withdraws;

-- Table renames leave generated constraint names and SQL in function bodies unchanged.
DO $$
DECLARE
  one record;
  body text;
BEGIN
  FOR one IN SELECT conrelid::regclass AS relation, conname FROM pg_constraint
    WHERE conrelid IN ('clockgrove.media_items'::regclass, 'clockgrove.media_consents'::regclass,
      'clockgrove.media_uploads'::regclass, 'clockgrove.media_gone'::regclass)
    AND starts_with(conname, 'media_desk_')
  LOOP
    EXECUTE format('ALTER TABLE %s RENAME CONSTRAINT %I TO %I', one.relation, one.conname,
      replace(replace(one.conname, 'media_desk_', 'media_'), 'ticket', 'upload'));
  END LOOP;

  FOR body IN SELECT pg_get_functiondef(oid) FROM pg_proc
    WHERE pronamespace = 'clockgrove'::regnamespace AND prokind = 'f'
      AND strpos(prosrc, 'media_desk_') > 0
  LOOP
    body := replace(body, 'media_desk_tickets', 'media_uploads');
    body := replace(body, 'media_desk_', 'media_');
    EXECUTE regexp_replace(body, '\mdesk\M', 'media', 'g');
  END LOOP;
END $$;

ALTER TABLE clockgrove.player_media_checks DROP CONSTRAINT player_media_checks_category_check,
  ADD CONSTRAINT player_media_checks_category_check CHECK (category IN ('too-large','unsupported-type','photos-off',
    'not-accepted','sexual-content','bank-card','id-document','personal-text','child','words',
    'no-words','violence','hate','bad-language','edited','check-failed','timeout','budget','busy','matched'));
