CREATE OR REPLACE FUNCTION clockgrove.owns_player_journal_key(t text, w text, p text) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO 'pg_catalog', 'clockgrove' AS $$
  SELECT p = clockgrove.runtime_principal_id() AND EXISTS (
      SELECT 1 FROM clockgrove.world_memberships m
      JOIN clockgrove.timelines l USING (tenant_id, world_id, timeline_id)
      WHERE m.tenant_id=t AND m.world_id=w AND m.principal_id=p
        AND l.kind='live' AND l.retired_at IS NULL AND clockgrove.membership_in_force(m)
        AND 'runtime:world-command'=ANY(m.grants)
        AND ((clockgrove.runtime_can_access(t, 'public_scene')
              AND m.privacy_ceiling->'allowedCategories' ? 'public_scene')
          OR (clockgrove.runtime_can_access(t, 'conversation')
              AND m.privacy_ceiling->'allowedCategories' ? 'conversation'))
      FOR SHARE OF m
    )
$$;

-- Old rows and births during the writer rollout are ineligible. Only the
-- table owner can provision an encrypted world, and only at birth.
ALTER TABLE clockgrove.worlds ADD COLUMN encrypted_player_journal boolean NOT NULL DEFAULT false;

CREATE FUNCTION clockgrove.guard_player_journal_format() RETURNS trigger
LANGUAGE plpgsql SET search_path TO 'pg_catalog' AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.encrypted_player_journal IS DISTINCT FROM OLD.encrypted_player_journal THEN
      RAISE EXCEPTION 'The player journal format is fixed at world creation';
    END IF;
  ELSIF NEW.encrypted_player_journal AND NOT pg_has_role(
    (SELECT relowner FROM pg_class WHERE oid=TG_RELID), 'USAGE'
  ) THEN
    RAISE EXCEPTION 'Only privileged provisioning may enable encrypted player journals'
      USING ERRCODE='42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION clockgrove.guard_player_journal_format() FROM PUBLIC;
CREATE TRIGGER player_journal_format BEFORE INSERT OR UPDATE OF encrypted_player_journal
ON clockgrove.worlds FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_player_journal_format();

-- Internal step of privileged cleanup. Call for all affected worlds in one
-- transaction. Any refusal rolls back the entire set. Return only deferral.
CREATE FUNCTION clockgrove.retire_player_journal(t text, w text, p text) RETURNS boolean
LANGUAGE plpgsql SET search_path TO 'pg_catalog', 'clockgrove' AS $$
DECLARE eligible boolean;
BEGIN
  IF p IS NULL OR p = '' THEN
    RAISE EXCEPTION 'A player is required';
  END IF;
  SELECT encrypted_player_journal INTO STRICT eligible FROM clockgrove.worlds
    WHERE tenant_id=t AND world_id=w FOR NO KEY UPDATE;
  IF NOT eligible THEN
    RAISE EXCEPTION 'This world predates player erasure. Its owner can recreate it to support erasure.';
  END IF;

  -- DELETE needs a fresh snapshot after waiting for a first key INSERT
  -- whose RLS check holds the membership FOR SHARE until commit.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Player retirement requires read committed isolation';
  END IF;
  UPDATE clockgrove.world_memberships SET revoked_at=statement_timestamp()
    WHERE tenant_id=t AND world_id=w AND principal_id=p AND revoked_at IS NULL;
  DELETE FROM clockgrove.player_journal_keys
    WHERE tenant_id=t AND world_id=w AND principal_id=p;
  RETURN clockgrove.erase_player_moderation(t,w,p);
END $$;
REVOKE ALL ON FUNCTION clockgrove.retire_player_journal(text,text,text) FROM PUBLIC;
