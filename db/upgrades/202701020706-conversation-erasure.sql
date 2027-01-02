CREATE OR REPLACE FUNCTION clockgrove.moderation_case_window(t text, c text, g clockgrove.moderation_case_grants)
    RETURNS TABLE(sequence integer, role text, message_id text, content_artifact_id text, flagged boolean,
      envelope bytea)
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
#variable_conflict use_column
DECLARE k record; earlier integer; flagged_at integer; pending text;
BEGIN
  SELECT * INTO k FROM clockgrove.moderation_cases mc WHERE mc.tenant_id=t AND mc.case_id=c;
  SELECT greatest(g.earlier_messages, coalesce(max(w.earlier_messages),0)) INTO earlier
    FROM clockgrove.moderation_case_widenings w
   WHERE w.tenant_id=t AND w.grant_id=g.grant_id AND w.approved_at IS NOT NULL;
  SELECT cm.sequence INTO flagged_at FROM clockgrove.conversation_messages cm
   WHERE cm.tenant_id=t AND cm.session_id=k.session_id AND cm.message_id=k.message_id AND cm.role='caretaker';
  IF flagged_at IS NULL AND k.session_id IS NOT NULL THEN
    -- Anchored on the input's own position, never the session's end at review time: its turn's
    -- input revision, or else the messages committed before the turn was accepted.
    SELECT f.input_artifact_id,
           coalesce(f.input_revision, (SELECT max(e.sequence) FROM clockgrove.conversation_messages e
              WHERE e.tenant_id=t AND e.session_id=k.session_id AND e.created_at<f.created_at), 0)+1
      INTO pending, flagged_at FROM clockgrove.conversation_turn_fibers f
     WHERE f.tenant_id=t AND f.session_id=k.session_id AND f.message_id=k.message_id
       AND f.world_id=k.world_id AND f.principal_id=k.principal_id;
    IF pending IS NULL THEN flagged_at := NULL; END IF;
  END IF;
  IF flagged_at IS NULL THEN
    SELECT e.sequence INTO flagged_at FROM clockgrove.moderation_case_evidence e
     WHERE e.tenant_id=t AND e.case_id=c AND e.flagged;
  END IF;
  RETURN QUERY
    WITH live AS (
      SELECT cm.sequence AS at, cm.role AS who, cm.message_id AS id, cm.content_artifact_id AS artifact
        FROM clockgrove.conversation_messages cm
       WHERE cm.tenant_id=t AND cm.session_id=k.session_id AND flagged_at IS NOT NULL
         AND (pending IS NULL OR cm.sequence<flagged_at)
      UNION ALL
      SELECT flagged_at, 'caretaker'::text, k.message_id, pending WHERE pending IS NOT NULL
    ), sealed AS (
      SELECT e.sequence AS at, e.role AS who, e.message_id AS id, e.envelope AS bytes
        FROM clockgrove.moderation_case_evidence e WHERE e.tenant_id=t AND e.case_id=c
    ), pos AS (
      -- A sealed position is served from its sealed copy, any other from the conversation.
      SELECT s.at, s.who, s.id, NULL::text AS artifact, s.bytes FROM sealed s
      UNION ALL
      SELECT l.at, l.who, l.id, l.artifact, NULL::bytea FROM live l
       WHERE NOT k.erasure_pending AND NOT EXISTS (SELECT 1 FROM sealed o WHERE o.at=l.at)
    )
    SELECT p.at, p.who, p.id, p.artifact, p.at=flagged_at, p.bytes
      FROM pos p
     WHERE flagged_at IS NOT NULL
       AND (p.at=flagged_at
         OR p.at IN (SELECT q.at FROM pos q WHERE q.at<flagged_at ORDER BY q.at DESC LIMIT earlier)
         OR p.at=(SELECT r.at FROM pos r WHERE r.at>flagged_at AND r.who='actor' ORDER BY r.at LIMIT 1))
     ORDER BY 1;
END $$;

CREATE OR REPLACE FUNCTION clockgrove.retire_moderation_principal(t text, w text, p text, budget integer) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE c text; n integer := 0;
BEGIN
  PERFORM 1 FROM clockgrove.moderation_cases mc
    WHERE mc.tenant_id=t AND mc.world_id=w AND mc.principal_id=p ORDER BY mc.case_id FOR UPDATE;
  PERFORM pg_advisory_xact_lock(hashtext('principal-sanction:'||t||':'||w||':'||p));
  IF coalesce(clockgrove.moderation_principal_life_ended_at(t,w,p), 'infinity'::timestamptz)
       > statement_timestamp() - interval '2 years'
    OR EXISTS (SELECT 1 FROM clockgrove.moderation_cases mc
      WHERE mc.tenant_id=t AND mc.world_id=w AND mc.principal_id=p
        AND (mc.erasure_pending OR clockgrove.moderation_case_held(mc.tenant_id, mc.case_id)))
    OR (SELECT count(*) FROM clockgrove.moderation_cases mc
      WHERE mc.tenant_id=t AND mc.world_id=w AND mc.principal_id=p AND mc.evidence_shredded_at IS NULL)
       > budget
    THEN RETURN NULL; END IF;
  FOR c IN SELECT mc.case_id FROM clockgrove.moderation_cases mc
    WHERE mc.tenant_id=t AND mc.world_id=w AND mc.principal_id=p AND mc.evidence_shredded_at IS NULL LOOP
    PERFORM clockgrove.shred_moderation_case(t,c);
    n := n + 1;
  END LOOP;
  PERFORM set_config('clockgrove.moderation_retention', 'retire', true);
  DELETE FROM clockgrove.principal_sanctions ps WHERE ps.tenant_id=t AND ps.world_id=w AND ps.principal_id=p;
  DELETE FROM clockgrove.principal_sanction_statements s WHERE s.tenant_id=t AND s.world_id=w AND s.principal_id=p;
  DELETE FROM clockgrove.principal_sanction_journal j WHERE j.tenant_id=t AND j.world_id=w AND j.principal_id=p;
  DELETE FROM clockgrove.moderation_legal_holds x
   WHERE x.tenant_id=t AND x.case_id IN (SELECT mc.case_id FROM clockgrove.moderation_cases mc
     WHERE mc.tenant_id=t AND mc.world_id=w AND mc.principal_id=p);
  DELETE FROM clockgrove.moderation_case_audit a
   WHERE a.tenant_id=t AND a.case_id IN (SELECT mc.case_id FROM clockgrove.moderation_cases mc
     WHERE mc.tenant_id=t AND mc.world_id=w AND mc.principal_id=p);
  DELETE FROM clockgrove.moderation_case_widenings v
   WHERE v.tenant_id=t AND v.case_id IN (SELECT mc.case_id FROM clockgrove.moderation_cases mc
     WHERE mc.tenant_id=t AND mc.world_id=w AND mc.principal_id=p);
  DELETE FROM clockgrove.moderation_case_grants g
   WHERE g.tenant_id=t AND g.case_id IN (SELECT mc.case_id FROM clockgrove.moderation_cases mc
     WHERE mc.tenant_id=t AND mc.world_id=w AND mc.principal_id=p);
  DELETE FROM clockgrove.moderation_cases mc WHERE mc.tenant_id=t AND mc.world_id=w AND mc.principal_id=p;
  PERFORM set_config('clockgrove.moderation_retention', '', true);
  RETURN n;
END $$;

CREATE OR REPLACE FUNCTION clockgrove.retire_moderation_records() RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE k record; p record; shredded integer := 0; retired integer := 0; n integer;
BEGIN
  FOR k IN
    SELECT mc.tenant_id, mc.world_id, mc.principal_id, mc.case_id, mc.state, action.erase_now
      FROM clockgrove.moderation_cases mc
      CROSS JOIN LATERAL (
        SELECT mc.erasure_pending AND NOT clockgrove.moderation_case_sanctioned(mc.tenant_id, mc.case_id) AS erase_now
      ) action
     WHERE clockgrove.moderation_case_held(mc.tenant_id, mc.case_id) IS NOT TRUE
       AND (action.erase_now OR (NOT mc.erasure_pending AND mc.evidence_shredded_at IS NULL AND (
            mc.opened_at <= statement_timestamp() - interval '2 years'
         OR mc.closed_reason='dismissed'
         OR (SELECT r.decided_at FROM clockgrove.principal_sanction_journal r
              WHERE r.tenant_id=mc.tenant_id AND r.world_id=mc.world_id AND r.principal_id=mc.principal_id
                AND r.reason_code='reversed'
                AND r.decided_at > (SELECT max(j.decided_at) FROM clockgrove.principal_sanction_journal j
                  WHERE j.tenant_id=mc.tenant_id AND j.case_id=mc.case_id)
              ORDER BY r.decided_at LIMIT 1)
            <= statement_timestamp() - interval '1 year')))
     ORDER BY mc.opened_at, mc.case_id LIMIT 100
     FOR UPDATE OF mc SKIP LOCKED
  LOOP
    IF k.erase_now THEN
      IF clockgrove.erase_moderation_case(k.tenant_id,k.world_id,k.principal_id,k.case_id) THEN
        shredded := shredded + 1;
      END IF;
      CONTINUE;
    END IF;
    -- A hold committed after the query read the holds and before it locked the case keeps it.
    CONTINUE WHEN clockgrove.moderation_case_held(k.tenant_id, k.case_id);
    IF k.state='open' THEN
      UPDATE clockgrove.moderation_cases SET state='closed', closed_at=statement_timestamp(), closed_reason='expired'
       WHERE tenant_id=k.tenant_id AND case_id=k.case_id;
    END IF;
    PERFORM clockgrove.shred_moderation_case(k.tenant_id, k.case_id);
    shredded := shredded + 1;
  END LOOP;
  FOR p IN
    SELECT DISTINCT mc.tenant_id, mc.world_id, mc.principal_id FROM clockgrove.moderation_cases mc
     WHERE clockgrove.moderation_principal_life_ended_at(mc.tenant_id, mc.world_id, mc.principal_id)
           <= statement_timestamp() - interval '2 years'
       AND NOT EXISTS (SELECT 1 FROM clockgrove.moderation_cases held
         WHERE held.tenant_id=mc.tenant_id AND held.world_id=mc.world_id AND held.principal_id=mc.principal_id
           AND (held.erasure_pending OR clockgrove.moderation_case_held(held.tenant_id, held.case_id)))
     ORDER BY 1, 2, 3 LIMIT 100
  LOOP
    n := clockgrove.retire_moderation_principal(p.tenant_id, p.world_id, p.principal_id, 100 - shredded);
    IF n IS NOT NULL THEN
      shredded := shredded + n;
      retired := retired + 1;
    END IF;
  END LOOP;
  RETURN jsonb_build_object('shredded', shredded, 'retired', retired);
END $$;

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
CREATE OR REPLACE FUNCTION clockgrove.retire_player_journal(t text, w text, p text) RETURNS boolean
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
