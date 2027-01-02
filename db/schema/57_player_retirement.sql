-- Only privileged provisioning can opt a world into encrypted journals at birth.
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

-- Session keys are shared within a world and privacy class. Remove only the
-- artifacts of the selected threads, including those already hidden by deletion.
-- The existing erased-object sweep owns bucket retries.
CREATE FUNCTION clockgrove.erase_player_conversations(t text, family text[], subjects text[]) RETURNS void
LANGUAGE plpgsql SET search_path TO 'pg_catalog', 'clockgrove' AS $$
DECLARE threads text[];
BEGIN
  SELECT array_agg(locked.session_id) INTO threads FROM (
    SELECT s.session_id FROM clockgrove.conversation_sessions s
    WHERE s.tenant_id=t AND s.world_id=ANY(family)
      AND EXISTS (SELECT FROM clockgrove.conversation_participants cp
        WHERE cp.tenant_id=t AND cp.session_id IN (s.session_id,s.wake_of) AND cp.principal_id=ANY(subjects))
    ORDER BY s.session_id FOR UPDATE
  ) locked;
  IF threads IS NULL THEN RETURN; END IF;

  UPDATE clockgrove.conversation_sessions SET state='deleted', updated_at=statement_timestamp()
    WHERE tenant_id=t AND session_id=ANY(threads) AND state<>'deleted';

  WITH contents(artifact_id) AS (
    SELECT title_artifact_id FROM clockgrove.conversation_sessions
      WHERE tenant_id=t AND session_id=ANY(threads)
    UNION ALL SELECT content_artifact_id FROM clockgrove.conversation_messages
      WHERE tenant_id=t AND session_id=ANY(threads)
    UNION ALL SELECT unnest(ARRAY[input_artifact_id,inbound_artifact_id,reply_artifact_id,
                                  proposal_artifact_id,research_artifact_id])
      FROM clockgrove.conversation_turn_fibers WHERE tenant_id=t AND session_id=ANY(threads)
    UNION ALL SELECT content_artifact_id FROM clockgrove.deliveries
      WHERE tenant_id=t AND session_id=ANY(threads)
  )
  UPDATE clockgrove.artifact_references a SET inline_content=NULL, erased_at=statement_timestamp()
    WHERE a.tenant_id=t AND a.world_id=ANY(family) AND a.erased_at IS NULL
      AND a.privacy_class IN ('conversation','private_cognition')
      AND a.artifact_id IN (SELECT artifact_id FROM contents);
END $$;
REVOKE ALL ON FUNCTION clockgrove.erase_player_conversations(text,text[],text[]) FROM PUBLIC;

-- The caller authorizes one player in the town. Neither the list of worlds
-- nor the player's other identity is supplied by the requester.
CREATE FUNCTION clockgrove.retire_player_journal(t text, w text, p text) RETURNS boolean
LANGUAGE plpgsql SET search_path TO 'pg_catalog', 'clockgrove' AS $$
DECLARE
  town text := w;
  player text := p;
  subjects text[];
  family text[];
  undo_key bigint;
  busy_member tid;
  child record;
  evidence record;
  deferred boolean := false;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Player retirement requires read committed isolation';
  END IF;
  IF player IS NULL OR player = '' OR player LIKE 'system:%' THEN
    RAISE EXCEPTION 'A player is required';
  END IF;

  -- Undo takes its line before reading worlds FOR SHARE. Never wait for
  -- that line with family rows locked. A failed probe unwinds this block,
  -- including revocations, before waiting. Each retry holds one more line
  -- and resolves the claim and family again under READ COMMITTED.
  LOOP
    BEGIN
      family := ARRAY[town];
      -- claim_guest holds the town FOR SHARE. Read the mapping in a fresh
      -- snapshot after any claim in progress has finished.
      PERFORM FROM clockgrove.worlds h WHERE h.tenant_id=t AND h.world_id=town
        AND h.encrypted_player_journal FOR NO KEY UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'This world does not encrypt player journals. Its owner can recreate it to support erasure.';
      END IF;
      IF EXISTS (SELECT FROM clockgrove_birth.kept_worlds k
                 WHERE k.tenant_id=t AND k.world_id=town) THEN
        RAISE EXCEPTION 'Request player erasure in the town that started this world.';
      END IF;
      PERFORM clockgrove.lock_visitor_admission(t,town,player);
      -- A retry must still retire both identities after cleanup removes the claim.
      SELECT array_remove(ARRAY[e.principal_id,e.linked_id],NULL) INTO subjects
        FROM clockgrove.pending_player_erasures e
        WHERE e.tenant_id=t AND e.world_id=town AND player IN (e.principal_id,e.linked_id);
      IF NOT FOUND THEN
        subjects := clockgrove.visitor_principals(t,town,player);
      END IF;

      -- Private birth only permits a town as parent. Include former players
      -- and watchers even when no current membership would identify them.
      FOR child IN
        SELECT h.world_id, h.encrypted_player_journal
        FROM clockgrove_birth.kept_worlds k JOIN clockgrove.worlds h USING (tenant_id,world_id)
        WHERE k.tenant_id=t AND k.town_world_id=town
        ORDER BY h.world_id FOR NO KEY UPDATE OF h
      LOOP
        IF NOT child.encrypted_player_journal THEN
          RAISE EXCEPTION 'A private world does not encrypt player journals. Its owner can recreate it to support erasure.';
        END IF;
        family := array_append(family,child.world_id);
      END LOOP;

      -- A sealing writer holds its membership FOR SHARE before it takes the
      -- world FOR SHARE. Probe without waiting while we hold the world. The
      -- two scans share a snapshot, so only a locked tuple can be missing.
      WITH members AS (
        SELECT m.ctid AS id FROM clockgrove.world_memberships m
        WHERE tenant_id=t AND world_id=ANY(family) AND principal_id=ANY(subjects)
          AND clockgrove.membership_in_force(m)
      ), acquired AS (
        SELECT live.ctid AS id FROM clockgrove.world_memberships live JOIN members ON members.id=live.ctid
        WHERE clockgrove.membership_in_force(live)
        FOR NO KEY UPDATE OF live SKIP LOCKED
      )
      SELECT members.id INTO busy_member FROM members LEFT JOIN acquired USING (id)
      WHERE acquired.id IS NULL LIMIT 1;
      IF FOUND THEN
        RAISE EXCEPTION 'Membership in use' USING ERRCODE='CG570';
      END IF;

      -- Drain every membership before destroying any key. DELETE then sees
      -- first contributions that committed while the UPDATE was waiting.
      UPDATE clockgrove.world_memberships SET revoked_at=statement_timestamp()
        WHERE tenant_id=t AND world_id=ANY(family) AND principal_id=ANY(subjects) AND revoked_at IS NULL;

      -- A take-back can move a receipt between live history, a before-image
      -- and a discarded row. Wait for that move before reading any of them.
      FOR undo_key IN
        SELECT hashtextextended('undo/' || t || '/' || l.timeline_id, 2172)
        FROM clockgrove.undo_lines l WHERE l.tenant_id=t AND l.world_id=ANY(family)
        AND (EXISTS (SELECT FROM clockgrove.player_history h WHERE h.tenant_id=t AND h.world_id=l.world_id
               AND h.timeline_id=l.timeline_id AND h.principal_id=ANY(subjects))
          OR EXISTS (SELECT FROM clockgrove.undo_images i WHERE i.tenant_id=t AND i.timeline_id=l.timeline_id
               AND i.store='player_history' AND i.row_key->>'principal_id'=ANY(subjects))
          OR EXISTS (SELECT FROM clockgrove.taken_back_rows r WHERE r.tenant_id=t AND r.timeline_id=l.timeline_id
               AND r.store='player_history' AND r.held->>'principal_id'=ANY(subjects)))
        ORDER BY l.timeline_id
      LOOP
        IF NOT pg_try_advisory_xact_lock_shared(undo_key) THEN
          RAISE EXCEPTION 'Undo in progress' USING ERRCODE='CG569';
        END IF;
      END LOOP;
      EXIT;
    EXCEPTION WHEN SQLSTATE 'CG570' THEN
      -- Family locks have rolled back. Wait for just this tuple, then
      -- release it too before retrying in family order with a fresh snapshot.
      BEGIN
        PERFORM FROM clockgrove.world_memberships busy WHERE busy.ctid=busy_member
          AND clockgrove.membership_in_force(busy) FOR NO KEY UPDATE;
        RAISE EXCEPTION 'Retry family' USING ERRCODE='CG571';
      EXCEPTION WHEN SQLSTATE 'CG571' THEN NULL;
      END;
    WHEN SQLSTATE 'CG569' THEN
      PERFORM pg_advisory_xact_lock_shared(undo_key);
    END;
  END LOOP;

  DELETE FROM clockgrove.player_journal_keys
    WHERE tenant_id=t AND world_id=ANY(family) AND principal_id=ANY(subjects);

  DELETE FROM clockgrove.player_history
    WHERE tenant_id=t AND world_id=ANY(family) AND principal_id=ANY(subjects);
  -- DELETE itself records a before-image. Include insert markers (was IS NULL).
  DELETE FROM clockgrove.undo_images
    WHERE tenant_id=t AND store='player_history' AND row_key->>'world_id'=ANY(family)
      AND row_key->>'principal_id'=ANY(subjects);
  DELETE FROM clockgrove.taken_back_rows
    WHERE tenant_id=t AND world_id=ANY(family) AND store='player_history'
      AND held->>'principal_id'=ANY(subjects);

  -- An attempt can have a ruling without a history row. Keep the ruling.
  DELETE FROM clockgrove.player_attempt_words
    WHERE tenant_id=t AND world_id=ANY(family) AND principal_id=ANY(subjects);
  DELETE FROM clockgrove.waiting_acts
    WHERE tenant_id=t AND world_id=ANY(family) AND principal_id=ANY(subjects);
  -- Report words and news places, addresses and signals cascade.
  DELETE FROM clockgrove.living_reports
    WHERE tenant_id=t AND world_id=ANY(family) AND principal_id=ANY(subjects);
  DELETE FROM clockgrove.member_news
    WHERE tenant_id=t AND world_id=ANY(family) AND principal_id=ANY(subjects);
  DELETE FROM clockgrove.member_feed_cursors
    WHERE tenant_id=t AND world_id=ANY(family) AND principal_id=ANY(subjects);
  DELETE FROM clockgrove.turn_choices
    WHERE tenant_id=t AND world_id=ANY(family) AND principal_id=ANY(subjects);
  DELETE FROM clockgrove.earlier_places
    WHERE tenant_id=t AND world_id=ANY(family) AND principal_id=ANY(subjects);
  DELETE FROM clockgrove.hint_requests
    WHERE tenant_id=t AND world_id=ANY(family) AND principal_id=ANY(subjects);
  DELETE FROM clockgrove.hint_rulings
    WHERE tenant_id=t AND town_id=town AND principal_id=ANY(subjects);
  DELETE FROM clockgrove.player_mutes
    WHERE tenant_id=t AND world_id=ANY(family)
      AND (principal_id=ANY(subjects) OR muted_id=ANY(subjects));

  FOR evidence IN
    SELECT DISTINCT world_id, principal_id FROM clockgrove.moderation_cases
    WHERE tenant_id=t AND world_id=ANY(family) AND principal_id=ANY(subjects)
    ORDER BY world_id, principal_id
  LOOP
    -- A hold must never short-circuit cleanup in the remaining scopes.
    IF clockgrove.erase_player_moderation(t,evidence.world_id,evidence.principal_id) THEN
      deferred := true;
    END IF;
  END LOOP;
  PERFORM clockgrove.erase_player_conversations(t,family,subjects);
  RETURN deferred;
END $$;
REVOKE ALL ON FUNCTION clockgrove.retire_player_journal(text,text,text) FROM PUBLIC;
