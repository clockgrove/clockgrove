ALTER TABLE clockgrove.moderation_cases ADD COLUMN erasure_pending boolean DEFAULT false NOT NULL;
CREATE INDEX moderation_cases_pending ON clockgrove.moderation_cases (opened_at) WHERE erasure_pending;

-- Only the current sanction protects evidence. Reversals have no case of their own.
CREATE FUNCTION clockgrove.moderation_case_sanctioned(t text, c text) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT EXISTS (
    SELECT FROM clockgrove.principal_sanction_journal j
    JOIN clockgrove.principal_sanctions s
      ON (s.tenant_id,s.world_id,s.principal_id,s.entry_id)=(j.tenant_id,j.world_id,j.principal_id,j.entry_id)
    WHERE j.tenant_id=t AND j.case_id=c)
$$;

REVOKE ALL ON FUNCTION clockgrove.moderation_case_sanctioned(text,text) FROM PUBLIC;

-- Caller holds the case FOR UPDATE, as do hold placement and sanction application.
-- Recheck both after locking, including on recovery. Leave no subject tombstone.
CREATE FUNCTION clockgrove.erase_moderation_case(t text, w text, p text, c text) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  IF clockgrove.moderation_case_held(t,c) OR clockgrove.moderation_case_sanctioned(t,c) THEN
    UPDATE clockgrove.moderation_cases SET erasure_pending=true
     WHERE tenant_id=t AND case_id=c AND NOT erasure_pending;
    RETURN false;
  END IF;
  PERFORM clockgrove.shred_moderation_case(t,c);
  PERFORM set_config('clockgrove.moderation_retention', 'retire', true);
  -- A lift statement follows its case. Keep reversals still referenced by held statements.
  DELETE FROM clockgrove.principal_sanction_journal j
   WHERE j.tenant_id=t AND j.world_id=w AND j.principal_id=p
     AND (j.case_id=c OR (j.case_id IS NULL AND NOT EXISTS (
       SELECT FROM clockgrove.principal_sanction_statements s
       WHERE s.tenant_id=t AND s.entry_id=j.entry_id)));
  DELETE FROM clockgrove.moderation_legal_holds WHERE tenant_id=t AND case_id=c;
  DELETE FROM clockgrove.moderation_case_audit WHERE tenant_id=t AND case_id=c;
  DELETE FROM clockgrove.moderation_case_widenings WHERE tenant_id=t AND case_id=c;
  DELETE FROM clockgrove.moderation_case_grants WHERE tenant_id=t AND case_id=c;
  DELETE FROM clockgrove.moderation_cases WHERE tenant_id=t AND case_id=c;
  PERFORM set_config('clockgrove.moderation_retention', '', true);
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION clockgrove.erase_moderation_case(text,text,text,text) FROM PUBLIC;

-- Internal to the authorized erasure transaction after revocation. Only report
-- whether any evidence remains, never its kind, count or reason.
CREATE FUNCTION clockgrove.erase_player_moderation(t text, w text, p text) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE c text; deferred boolean := false;
BEGIN
  FOR c IN SELECT case_id FROM clockgrove.moderation_cases
    WHERE tenant_id=t AND world_id=w AND principal_id=p ORDER BY case_id FOR UPDATE
  LOOP
    IF NOT clockgrove.erase_moderation_case(t,w,p,c) THEN deferred := true; END IF;
  END LOOP;
  RETURN deferred;
END $$;

REVOKE ALL ON FUNCTION clockgrove.erase_player_moderation(text,text,text) FROM PUBLIC;

-- Tier 3: retires a principal's content-free record in a world (cases, grants, widenings, audit,
-- holds, sanction journal, statements and status), shredding any evidence left first, and answers
-- how many cases it shredded. It locks the principal's cases first (as hold placement, dismissal
-- and sanctions lock theirs), then the principal's sanction lock, and only then rechecks that the
-- principal's life there ended 2 years ago, that no case is held and that the evidence left fits
-- `budget` cases; otherwise it changes nothing and answers null. The audit's and journal's
-- append-only triggers admit these deletes only under this transaction-local setting. Called only
-- by the sweep.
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

REVOKE ALL ON FUNCTION clockgrove.retire_moderation_principal(text,text,text,integer) FROM PUBLIC;

-- Pending player erasure bypasses age thresholds once neither a hold nor a sanction applies.
-- The scheduled sweep, on the database clock, at most 100 cases shredded and 100 principals a run;
-- the next run takes the rest. Shreds (closing an open case as `expired`) each case without a hold
-- in force, rechecked under the case's lock, that was dismissed while held, whose principal's
-- sanction was lifted at least a year after the case's last sanction entry, or that opened 2 years
-- ago; then retires the record of each principal whose life in the world ended 2 years ago and
-- none of whose cases is held, while the cases its retirement shreds fit the 100 (a principal whose
-- evidence does not waits for a later run). Answers how many cases and principals it handled.
CREATE OR REPLACE FUNCTION clockgrove.retire_moderation_records() RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE k record; p record; shredded integer := 0; retired integer := 0; n integer;
BEGIN
  FOR k IN
    SELECT mc.tenant_id, mc.world_id, mc.principal_id, mc.case_id, mc.state, mc.erasure_pending
      FROM clockgrove.moderation_cases mc
     WHERE (mc.erasure_pending OR mc.evidence_shredded_at IS NULL)
       AND clockgrove.moderation_case_held(mc.tenant_id, mc.case_id) IS NOT TRUE
       AND CASE WHEN mc.erasure_pending THEN NOT clockgrove.moderation_case_sanctioned(mc.tenant_id, mc.case_id)
         ELSE mc.opened_at <= statement_timestamp() - interval '2 years'
         OR mc.closed_reason='dismissed'
         OR (SELECT r.decided_at FROM clockgrove.principal_sanction_journal r
              WHERE r.tenant_id=mc.tenant_id AND r.world_id=mc.world_id AND r.principal_id=mc.principal_id
                AND r.reason_code='reversed'
                AND r.decided_at > (SELECT max(j.decided_at) FROM clockgrove.principal_sanction_journal j
                  WHERE j.tenant_id=mc.tenant_id AND j.case_id=mc.case_id)
              ORDER BY r.decided_at LIMIT 1)
            <= statement_timestamp() - interval '1 year' END
     ORDER BY mc.opened_at, mc.case_id LIMIT 100
     FOR UPDATE OF mc SKIP LOCKED
  LOOP
    IF k.erasure_pending THEN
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
