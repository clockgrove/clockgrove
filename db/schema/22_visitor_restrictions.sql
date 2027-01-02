-- Serialize a removal with new memberships, even in a space with no row to lock.
CREATE FUNCTION clockgrove.lock_visitor_admission(t text,w text,person text) RETURNS void
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
DECLARE town text;
BEGIN
  -- A private admission joins the town's retirement fence before taking
  -- local moderation locks or inserting membership foreign keys.
  SELECT k.town_world_id INTO town FROM clockgrove_birth.kept_worlds k
    WHERE (k.tenant_id,k.world_id)=(t,w);
  IF town IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array(t,town,p)::text,3395))
      FROM unnest(clockgrove.visitor_principals(t,town,person)) p ORDER BY p COLLATE "C";
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array(t,w,p)::text,3395))
    FROM unnest(clockgrove.visitor_principals(t,w,person)) p ORDER BY p COLLATE "C";
END $$;
REVOKE ALL ON FUNCTION clockgrove.lock_visitor_admission(text,text,text) FROM PUBLIC;

CREATE FUNCTION clockgrove.guard_visitor_admission() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  PERFORM clockgrove.lock_visitor_admission(NEW.tenant_id,NEW.world_id,NEW.principal_id);
  -- A transaction snapshot taken before the lock wait could miss a newly
  -- committed request. Eligible worlds require a fresh admission snapshot.
  IF current_setting('transaction_isolation') <> 'read committed' AND NOT EXISTS (
    SELECT FROM clockgrove.worlds h WHERE (h.tenant_id,h.world_id)=(NEW.tenant_id,NEW.world_id)
      AND NOT h.encrypted_player_journal
  ) THEN
    RAISE EXCEPTION 'Player admission requires read committed isolation';
  END IF;
  IF EXISTS (
    SELECT FROM clockgrove.pending_player_erasures e
    WHERE e.tenant_id=NEW.tenant_id AND e.world_id=coalesce((
      SELECT k.town_world_id FROM clockgrove_birth.kept_worlds k
      WHERE (k.tenant_id,k.world_id)=(NEW.tenant_id,NEW.world_id)
    ),NEW.world_id) AND NEW.principal_id IN (e.principal_id,e.linked_id)
  ) THEN
    RAISE EXCEPTION 'player removed' USING ERRCODE='42501';
  END IF;
  IF clockgrove.visitor_restricted(NEW.tenant_id,NEW.world_id,NEW.principal_id,'remove') THEN
    RAISE EXCEPTION 'player removed' USING ERRCODE='42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION clockgrove.guard_visitor_admission() FROM PUBLIC;
CREATE TRIGGER guard_visitor_admission BEFORE INSERT OR UPDATE OF tenant_id,world_id,principal_id,revoked_at
  ON clockgrove.world_memberships FOR EACH ROW WHEN (NEW.revoked_at IS NULL)
  EXECUTE FUNCTION clockgrove.guard_visitor_admission();

CREATE FUNCTION clockgrove.suspend_visitor(t text,w text,person text) RETURNS void
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
DECLARE
  people text[] := clockgrove.visitor_principals(t,w,person);
BEGIN
  UPDATE clockgrove.world_memberships m
    SET revoked_at=statement_timestamp(), banned_at=statement_timestamp()
    WHERE (m.tenant_id,m.world_id)=(t,w) AND m.principal_id=ANY(people)
      AND clockgrove.membership_in_force(m);
END $$;
REVOKE ALL ON FUNCTION clockgrove.suspend_visitor(text,text,text) FROM PUBLIC;

-- Overlapping removals share the first suspension. Restore only its own timestamps,
-- never an independent ban or a revocation that happened in the meantime.
CREATE FUNCTION clockgrove.restore_visitor(t text,w text,person text) RETURNS void
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
DECLARE
  people text[] := clockgrove.visitor_principals(t,w,person);
BEGIN
  IF clockgrove.visitor_restricted(t,w,person,'remove') THEN RETURN; END IF;
  -- Undo the suspension without undoing the family's independent erasure.
  UPDATE clockgrove.world_memberships m SET banned_at=NULL,
    revoked_at=CASE WHEN EXISTS (
      SELECT FROM clockgrove.pending_player_erasures e
      WHERE e.tenant_id=t AND e.world_id=coalesce((
        SELECT k.town_world_id FROM clockgrove_birth.kept_worlds k
        WHERE (k.tenant_id,k.world_id)=(t,w)
      ),w) AND m.principal_id IN (e.principal_id,e.linked_id)
    ) THEN m.revoked_at END
    WHERE (m.tenant_id,m.world_id)=(t,w) AND m.principal_id=ANY(people)
      AND clockgrove.membership_in_force(m,true) AND m.revoked_at=m.banned_at
      AND EXISTS (SELECT FROM clockgrove.visitor_moderator_actions a
        WHERE (a.tenant_id,a.world_id,a.action,a.recorded_at)=(t,w,'remove',m.banned_at)
          AND a.speaker=ANY(people));
END $$;
REVOKE ALL ON FUNCTION clockgrove.restore_visitor(text,text,text) FROM PUBLIC;
