DROP TRIGGER usage_events_no_update_delete ON clockgrove.usage_events;
CREATE TRIGGER usage_events_no_delete BEFORE DELETE ON clockgrove.usage_events FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE FUNCTION clockgrove.erasing_usage(t text,w text,p text) RETURNS boolean
LANGUAGE sql SET search_path TO pg_catalog AS $$
  SELECT EXISTS (
    SELECT FROM clockgrove.pending_player_erasures e
    WHERE e.tenant_id=t AND e.world_id=coalesce((
      SELECT k.town_world_id FROM clockgrove_birth.kept_worlds k
      WHERE (k.tenant_id,k.world_id)=(t,w)
    ),w) AND p IN (e.principal_id,e.linked_id)
  );
$$;
REVOKE ALL ON FUNCTION clockgrove.erasing_usage(text,text,text) FROM PUBLIC;

-- Keep meter deduplication stable across erasure. Only run_step embeds
-- a readable run identifier in its source key. Seal that link at creation.
CREATE FUNCTION clockgrove.prepare_player_usage() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM clockgrove.worlds h
      WHERE (h.tenant_id,h.world_id)=(NEW.tenant_id,NEW.world_id)
        AND h.encrypted_player_journal) THEN
    RETURN NEW;
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Player usage requires read committed isolation';
  END IF;
  IF NEW.source='run_step' THEN
    NEW.event_id := 'run_step:' || encode(sha256(convert_to(NEW.event_id,'UTF8')), 'hex');
  END IF;
  -- Deferred delivery already holds membership. Visitor admission precedes
  -- membership in retirement, so synchronize only on the town usage lock.
  PERFORM clockgrove.usage_admission_lock(NEW.tenant_id,NEW.world_id);
  IF clockgrove.erasing_usage(NEW.tenant_id,NEW.world_id,NEW.principal_id) THEN
    NEW.principal_id := 'system:anonymous-visitor';
    NEW.persona_id := NULL;
    NEW.session_id := 'system:anonymous-visitor';
    NEW.run_id := NULL;
    NEW.root_run_id := NULL;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION clockgrove.prepare_player_usage() FROM PUBLIC;
CREATE TRIGGER prepare_player_usage BEFORE INSERT ON clockgrove.usage_events
  FOR EACH ROW EXECUTE FUNCTION clockgrove.prepare_player_usage();

-- Keep the original delete and truncate guards. Only an owner write for a pending request
-- may remove attribution, and every billing field must remain identical.
CREATE FUNCTION clockgrove.guard_usage_update() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  IF pg_has_role((SELECT relowner FROM pg_class WHERE oid=TG_RELID),'USAGE')
      AND clockgrove.erasing_usage(OLD.tenant_id,OLD.world_id,OLD.principal_id) THEN
    OLD.principal_id := 'system:anonymous-visitor';
    OLD.persona_id := NULL;
    OLD.session_id := 'system:anonymous-visitor';
    OLD.run_id := NULL;
    OLD.root_run_id := NULL;
    IF NEW IS NOT DISTINCT FROM OLD THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION 'usage_events rows are immutable' USING ERRCODE='CG006';
END $$;
REVOKE ALL ON FUNCTION clockgrove.guard_usage_update() FROM PUBLIC;
CREATE TRIGGER usage_events_guard_update BEFORE UPDATE ON clockgrove.usage_events
  FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_usage_update();

CREATE FUNCTION clockgrove.retire_player_usage() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
DECLARE
  family text[];
  subjects text[] := ARRAY[NEW.principal_id,NEW.linked_id];
BEGIN
  -- Drain earlier inserts before reading their attribution. Later inserts
  -- check the pending request after this transaction commits.
  PERFORM clockgrove.usage_admission_lock(NEW.tenant_id,NEW.world_id);
  SELECT ARRAY[NEW.world_id] || ARRAY(
    SELECT k.world_id FROM clockgrove_birth.kept_worlds k
      WHERE k.tenant_id=NEW.tenant_id AND k.town_world_id=NEW.world_id
  ) INTO family;
  UPDATE clockgrove.usage_budgets SET principal_id='system:anonymous-visitor'
    WHERE tenant_id=NEW.tenant_id AND world_id=ANY(family) AND principal_id=ANY(subjects);
  -- A NULL URL disables the space's limit. Keep its configuration so an
  -- active hook refuses admission until an authorized registrar replaces it.
  UPDATE clockgrove.usage_admission_hooks SET principal_id='system:anonymous-visitor'
    WHERE tenant_id=NEW.tenant_id AND world_id=ANY(family) AND principal_id=ANY(subjects);
  DELETE FROM clockgrove.usage_reservations
    WHERE tenant_id=NEW.tenant_id AND world_id=ANY(family) AND principal_id=ANY(subjects);
  DELETE FROM clockgrove.usage_tallies u
    WHERE u.tenant_id=NEW.tenant_id AND u.world_id=ANY(family)
      AND ((u.scope='player' AND u.subject_id=ANY(subjects))
        OR (u.scope='session' AND u.subject_id IN (
          SELECT e.session_id FROM clockgrove.usage_events e
          WHERE e.tenant_id=NEW.tenant_id AND e.world_id=ANY(family) AND e.principal_id=ANY(subjects)
        )));
  UPDATE clockgrove.usage_events SET principal_id='system:anonymous-visitor',
    persona_id=NULL,session_id='system:anonymous-visitor',run_id=NULL,root_run_id=NULL
    WHERE tenant_id=NEW.tenant_id AND world_id=ANY(family) AND principal_id=ANY(subjects);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.retire_player_usage() FROM PUBLIC;
CREATE TRIGGER retire_player_usage AFTER INSERT OR UPDATE ON clockgrove.pending_player_erasures
  FOR EACH ROW EXECUTE FUNCTION clockgrove.retire_player_usage();
