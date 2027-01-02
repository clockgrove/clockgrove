-- Shared scenes live in the town. The dispatching world may settle its own
-- reservation even after the asker leaves or the private world expires.
CREATE TABLE clockgrove.media_shelf (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('painting','reader','sound')),
  key text NOT NULL,
  dispatch uuid,
  origin_world text NOT NULL,
  budget_world text NOT NULL,
  state text NOT NULL CHECK (state IN ('making','kept','failed','qualified')),
  reserved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ceiling bigint CHECK (ceiling BETWEEN 1 AND 9007199254740991),
  spent bigint CHECK (spent BETWEEN 0 AND ceiling),
  frame bytea CHECK (octet_length(frame) BETWEEN 1 AND 33554432), -- factory frameLimit
  failure text,
  told text[] NOT NULL DEFAULT '{}',
  holder text,
  persona text,
  personas text[] NOT NULL,
  things text[] NOT NULL,
  place text,
  light text,
  scene jsonb,
  sound_name text,
  sound_model text,
  sound_type text,
  CONSTRAINT media_shelf_shape CHECK (
    (kind='painting' AND state<>'qualified' AND dispatch IS NOT NULL AND ceiling IS NOT NULL
      AND place IS NOT NULL AND light IS NOT NULL AND scene IS NOT NULL)
    OR (kind='sound' AND state='kept' AND dispatch IS NULL AND ceiling IS NULL AND spent=0
      AND origin_world=world_id AND budget_world=world_id AND holder IS NULL
      AND sound_name IS NOT NULL AND sound_model IS NOT NULL AND sound_type IS NOT NULL
      AND place IS NULL AND light IS NULL AND scene IS NULL)
    OR (kind='reader' AND state='qualified' AND dispatch IS NULL AND ceiling IS NULL AND spent=0
      AND origin_world=world_id AND budget_world=world_id AND holder IS NULL
      AND place IS NULL AND light IS NULL AND scene IS NULL)
  ),
  PRIMARY KEY (tenant_id,world_id,kind,key),
  UNIQUE (tenant_id,dispatch),
  FOREIGN KEY (tenant_id,world_id) REFERENCES clockgrove.worlds,
  CHECK ((state = 'making') = (spent IS NULL)),
  CHECK ((state = 'kept') = (frame IS NOT NULL)),
  CHECK ((state = 'failed') = (failure IS NOT NULL)),
  CHECK (holder IS NOT NULL OR (persona IS NULL AND personas = '{}' AND things = '{}'))
);
ALTER TABLE clockgrove.media_shelf ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.media_shelf FORCE ROW LEVEL SECURITY;

-- Private-game withdrawals bar stale looks without ending the host world's undo history.
CREATE TABLE clockgrove.media_shelf_withdrawals (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  object_id text NOT NULL,
  PRIMARY KEY (tenant_id,world_id,object_id),
  FOREIGN KEY (tenant_id,world_id) REFERENCES clockgrove.worlds
);
ALTER TABLE clockgrove.media_shelf_withdrawals ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.media_shelf_withdrawals FORCE ROW LEVEL SECURITY;

CREATE FUNCTION clockgrove.begin_media_shelf(t text,w text,player text,m text,
  job uuid,allowance bigint,reserve bigint,details jsonb)
RETURNS TABLE(status text,result bytea,failure_reason text,qualified boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  town text := clockgrove.governing_world(t,w);
  personal boolean := (details->>'personal')::boolean;
  shelf text := CASE WHEN personal THEN w ELSE town END;
  owner_id text := CASE WHEN personal THEN player END;
  shown text[] := ARRAY(SELECT jsonb_array_elements_text(details->'things'));
  visitors text[] := ARRAY(SELECT jsonb_array_elements_text(details->'personas'));
  prior clockgrove.media_shelf%ROWTYPE;
  why text;
BEGIN
  IF clockgrove.runtime_can_access(t,'operator_evidence') IS NOT TRUE
     OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w
     OR clockgrove.world_is_ready(t,w) IS NOT TRUE THEN
    RAISE EXCEPTION 'media shelf refused' USING ERRCODE='42501';
  END IF;
  IF cardinality(shown) > 0 THEN
    -- Serialize a stale look with forget_media_thing, even if the row does not yet exist.
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('brought-media/' || t || '/' || w, 1930));
    IF EXISTS (SELECT FROM clockgrove.media_forgettings
               WHERE tenant_id=t AND world_id=w AND object_id=ANY(shown))
       OR EXISTS (SELECT FROM clockgrove.media_shelf_withdrawals
                  WHERE tenant_id=t AND world_id=w AND object_id=ANY(shown))
       OR EXISTS (SELECT FROM clockgrove.journal_events
                  WHERE tenant_id=t AND world_id=w AND event_type='visitor.withdrawn'
                    AND payload->>'objectId'=ANY(shown)) THEN
      RETURN QUERY SELECT 'refused'::text,NULL::bytea,NULL::text,false;
      RETURN;
    END IF;
  END IF;
  -- The same lock as begin_world_media serializes even the first ask across worlds.
  INSERT INTO clockgrove.rerun_budgets(tenant_id,world_id,purpose,limit_microusd)
    VALUES(t,town,'media',allowance)
    ON CONFLICT (tenant_id,world_id,purpose) DO UPDATE SET limit_microusd=excluded.limit_microusd;
  SELECT * INTO prior FROM clockgrove.media_shelf
    WHERE tenant_id=t AND world_id=shelf AND kind='painting' AND key=m FOR UPDATE;
  IF FOUND AND prior.holder IS DISTINCT FROM owner_id THEN
    status := 'refused';
  ELSIF prior.state='kept' THEN
    status := 'kept';
    result := prior.frame;
  ELSIF prior.state='making' AND prior.reserved_at > clock_timestamp() - interval '5 minutes' THEN
    -- Same factory deadline, startup and settlement window as begin_world_media.
    status := 'pending';
  ELSIF prior.state='failed' AND prior.failure<>'provider' AND NOT player=ANY(prior.told) THEN
    UPDATE clockgrove.media_shelf SET told=array_append(told,player)
      WHERE tenant_id=t AND dispatch=prior.dispatch;
    status := 'failed';
    failure_reason := prior.failure;
  ELSE
    status := clockgrove.reserve_making(t,town,job,reserve);
    IF status='reserved' THEN
      -- Replacing a lost dispatch leaves its whole reserve charged. Its late
      -- response can no longer match a job, even on a retry of the same scene.
      IF prior.state='making' THEN
        PERFORM clockgrove.count_media(t,town,'painting','failed',prior.ceiling);
      END IF;
      DELETE FROM clockgrove.media_shelf WHERE tenant_id=t AND dispatch=prior.dispatch;
      IF personal THEN
        why := 'private';
      ELSE
        SELECT CASE WHEN bool_or(scene=details->'scene') THEN 'look-changed'
                    WHEN count(*)>0 THEN 'differs' ELSE 'first' END INTO why
          FROM clockgrove.media_shelf
          WHERE tenant_id=t AND world_id=town AND kind='painting' AND holder IS NULL AND state='kept'
            AND place=details#>>'{scene,place}' AND light=details#>>'{scene,light}';
      END IF;
      INSERT INTO clockgrove.media_shelf(tenant_id,world_id,kind,key,dispatch,origin_world,budget_world,
        state,ceiling,holder,persona,personas,things,place,light,scene,make_reason)
      VALUES(t,shelf,'painting',m,job,w,town,'making',reserve,owner_id,
        CASE WHEN personal THEN details->>'persona' END,visitors,shown,
        details#>>'{scene,place}',details#>>'{scene,light}',details->'scene',why);
      qualified := EXISTS (SELECT FROM clockgrove.media_shelf
        WHERE tenant_id=t AND world_id=town AND kind='reader' AND key=details->>'readerKey');
    END IF;
  END IF;
  IF status IN ('kept','pending') THEN
    UPDATE clockgrove.media_shelf SET asks=asks+1 WHERE tenant_id=t AND dispatch=prior.dispatch;
    PERFORM clockgrove.count_media(t,town,'painting',
      CASE WHEN status='kept' THEN 'shelf' ELSE 'joined' END,coalesce(prior.spent,0));
  END IF;
  -- Different things or visitors can have identical visible names and artwork.
  -- Retain every depicted id so erasing any of them removes this private frame.
  IF personal AND status IN ('kept','pending')
     AND (NOT prior.things @> shown OR NOT prior.personas @> visitors) THEN
    UPDATE clockgrove.media_shelf
      SET things=ARRAY(SELECT DISTINCT id FROM unnest(prior.things || shown) id ORDER BY id),
          personas=ARRAY(SELECT DISTINCT id FROM unnest(prior.personas || visitors) id ORDER BY id)
      WHERE tenant_id=t AND dispatch=prior.dispatch;
  END IF;
  RETURN QUERY SELECT status, result, failure_reason, qualified;
END $$;
REVOKE ALL ON FUNCTION clockgrove.begin_media_shelf(text,text,text,text,uuid,bigint,bigint,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.begin_media_shelf(text,text,text,text,uuid,bigint,bigint,jsonb) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.finish_media_shelf(t text,w text,job uuid,cost bigint,answer bytea,reason text,
  reader_key text,qualified boolean,refusal text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE town text; refund bigint; bill bigint; joined bigint; why text;
BEGIN
  IF clockgrove.runtime_can_access(t,'operator_evidence') IS NOT TRUE
     OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w THEN
    RAISE EXCEPTION 'media shelf refused' USING ERRCODE='42501';
  END IF;
  SELECT budget_world INTO town FROM clockgrove.media_shelf
    WHERE tenant_id=t AND origin_world=w AND dispatch=job;
  PERFORM FROM clockgrove.rerun_budgets WHERE tenant_id=t AND world_id=town AND purpose='media' FOR UPDATE;
  IF reason IN ('busy','budget') OR clockgrove.media_usage_refusal(reason) THEN
    SELECT ceiling INTO refund FROM clockgrove.media_shelf
      WHERE tenant_id=t AND origin_world=w AND dispatch=job AND state='making' FOR UPDATE;
    IF FOUND THEN
      DELETE FROM clockgrove.media_shelf WHERE tenant_id=t AND dispatch=job;
    END IF;
  ELSE
    UPDATE clockgrove.media_shelf
      SET spent=CASE WHEN cost BETWEEN 0 AND ceiling THEN cost ELSE ceiling END,
          state=CASE WHEN answer IS NULL THEN 'failed' ELSE 'kept' END, frame=answer,
          failure=CASE WHEN refusal IS NOT NULL AND answer IS NULL THEN 'provider'
                       WHEN answer IS NULL THEN clockgrove.making_failure(coalesce(reason,'failed')) END
      WHERE tenant_id=t AND origin_world=w AND dispatch=job AND state='making'
      RETURNING ceiling-spent,spent,asks-1,make_reason INTO refund,bill,joined,why;
    IF FOUND THEN
      IF answer IS NULL THEN
        PERFORM clockgrove.count_media(t,town,'painting','failed',bill);
      ELSE
        PERFORM clockgrove.count_media(t,town,'painting','made',bill,coalesce(why,'first'));
        IF joined>0 THEN
          PERFORM clockgrove.count_media(t,town,'painting','joined',bill::numeric*joined,'',0);
        END IF;
      END IF;
    END IF;
  END IF;
  IF refund IS NULL THEN RETURN false; END IF;
  IF qualified THEN
    INSERT INTO clockgrove.media_shelf(tenant_id,world_id,kind,key,origin_world,budget_world,
      state,spent,personas,things)
    VALUES(t,town,'reader',reader_key,town,town,'qualified',0,'{}','{}')
    ON CONFLICT (tenant_id,world_id,kind,key) DO NOTHING;
  ELSIF NOT qualified THEN
    DELETE FROM clockgrove.media_shelf
      WHERE tenant_id=t AND world_id=town AND kind='reader' AND key=reader_key;
  END IF;
  PERFORM clockgrove.settle_making(t,town,job,refund,coalesce(refusal,reason),answer IS NOT NULL);
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION clockgrove.finish_media_shelf(text,text,uuid,bigint,bytea,text,text,boolean,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.finish_media_shelf(text,text,uuid,bigint,bytea,text,text,boolean,text) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.tell_media_failure(t text,w text,job uuid,player text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.runtime_can_access(t,'operator_evidence') IS NOT TRUE
     OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w THEN
    RAISE EXCEPTION 'media shelf refused' USING ERRCODE='42501';
  END IF;
  UPDATE clockgrove.media_shelf SET told=array_append(told,player)
    WHERE tenant_id=t AND origin_world=w AND dispatch=job AND state='failed' AND NOT player=ANY(told);
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION clockgrove.tell_media_failure(text,text,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.tell_media_failure(text,text,uuid,text) TO clockgrove_runtime;

-- Delete in-flight rows too. A late settlement cannot recreate an erased frame.
CREATE FUNCTION clockgrove.delete_media_shelf_persona(t text,w text,p text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.runtime_can_access(t,'operator_evidence') IS NOT TRUE
     OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w THEN
    RAISE EXCEPTION 'media shelf refused' USING ERRCODE='42501';
  END IF;
  DELETE FROM clockgrove.media_shelf WHERE tenant_id=t AND world_id=w
    AND (persona=p OR holder=p OR p=ANY(personas));
END $$;
REVOKE ALL ON FUNCTION clockgrove.delete_media_shelf_persona(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.delete_media_shelf_persona(text,text,text) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.delete_media_shelf_thing(t text,w text,id text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.runtime_can_access(t,'operator_evidence') IS NOT TRUE
     OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w THEN
    RAISE EXCEPTION 'media shelf refused' USING ERRCODE='42501';
  END IF;
  -- Private games sweep their own media in SQLite. The insert trigger removes
  -- existing paintings and the marker bars a look read before withdrawal.
  PERFORM pg_advisory_xact_lock(hashtextextended('brought-media/' || t || '/' || w, 1930));
  INSERT INTO clockgrove.media_shelf_withdrawals(tenant_id,world_id,object_id)
    VALUES(t,w,id) ON CONFLICT DO NOTHING;
END $$;
REVOKE ALL ON FUNCTION clockgrove.delete_media_shelf_thing(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.delete_media_shelf_thing(text,text,text) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.forget_shelf_thing() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE gone text;
BEGIN
  IF TG_TABLE_NAME IN ('media_forgettings','media_shelf_withdrawals') THEN
    gone := NEW.object_id;
  ELSE
    gone := NEW.payload->>'objectId';
  END IF;
  -- Discard reservations too, so a late factory reply cannot restore a frame.
  -- Frames without provenance predate dependency tracking.
  PERFORM pg_advisory_xact_lock(hashtextextended('brought-media/' || NEW.tenant_id || '/' || NEW.world_id, 1930));
  DELETE FROM clockgrove.turn_media WHERE tenant_id=NEW.tenant_id AND world_id=NEW.world_id
    AND gone=ANY(things);
  DELETE FROM clockgrove.world_media WHERE tenant_id=NEW.tenant_id AND world_id=NEW.world_id
    AND (things IS NULL OR gone=ANY(things));
  DELETE FROM clockgrove.media_shelf
    WHERE tenant_id=NEW.tenant_id AND world_id=NEW.world_id AND gone=ANY(things);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.forget_shelf_thing() FROM PUBLIC;
CREATE TRIGGER private_withdrawal_forget_shelf AFTER INSERT ON clockgrove.media_shelf_withdrawals
  FOR EACH ROW EXECUTE FUNCTION clockgrove.forget_shelf_thing();
CREATE TRIGGER media_forgotten_forget_shelf AFTER INSERT ON clockgrove.media_forgettings
  FOR EACH ROW EXECUTE FUNCTION clockgrove.forget_shelf_thing();
CREATE TRIGGER media_withdrawn_forget_shelf AFTER INSERT ON clockgrove.journal_events
  FOR EACH ROW WHEN (NEW.event_type='visitor.withdrawn') EXECUTE FUNCTION clockgrove.forget_shelf_thing();

-- Only an admitted sound dispatch can use its budget town's recordings.
CREATE FUNCTION clockgrove.read_media_sounds(t text,w text,job uuid,model text,held jsonb)
RETURNS TABLE(town text,name text,recording bytea)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.runtime_can_access(t,'operator_evidence') IS NOT TRUE
     OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w THEN
    RAISE EXCEPTION 'sound shelf refused' USING ERRCODE='42501';
  END IF;
  -- Always identify the town, even when the caller already holds every recording.
  RETURN QUERY SELECT m.budget_world,s.sound_name,s.frame
    FROM clockgrove.world_media m LEFT JOIN clockgrove.media_shelf s
      ON s.tenant_id=m.tenant_id AND s.world_id=m.budget_world
      AND s.kind='sound' AND s.sound_model=model
      AND NOT coalesce((held->m.budget_world) ? s.sound_name,false)
    WHERE m.tenant_id=t AND m.world_id=w AND m.dispatch=job AND m.medium='sound' AND m.pending;
END $$;
REVOKE ALL ON FUNCTION clockgrove.read_media_sounds(text,text,uuid,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.read_media_sounds(text,text,uuid,text,jsonb) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.keep_media_sounds(t text,w text,job uuid,model text,made jsonb)
RETURNS TABLE(name text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.runtime_can_access(t,'operator_evidence') IS NOT TRUE
     OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w THEN
    RAISE EXCEPTION 'sound shelf refused' USING ERRCODE='42501';
  END IF;
  RETURN QUERY INSERT INTO clockgrove.media_shelf
    (tenant_id,world_id,kind,key,origin_world,budget_world,state,spent,frame,personas,things,
     sound_name,sound_model,sound_type)
    SELECT t,m.budget_world,'sound',r->>'key',m.budget_world,m.budget_world,'kept',0,
      decode(r->>'data','base64'),'{}','{}',r->>'name',model,r->>'type'
    FROM clockgrove.world_media m CROSS JOIN jsonb_array_elements(made) r
    WHERE m.tenant_id=t AND m.world_id=w AND m.dispatch=job AND m.medium='sound' AND m.pending
    ORDER BY r->>'key'
    ON CONFLICT (tenant_id,world_id,kind,key) DO NOTHING RETURNING sound_name;
END $$;
REVOKE ALL ON FUNCTION clockgrove.keep_media_sounds(text,text,uuid,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.keep_media_sounds(text,text,uuid,text,jsonb) TO clockgrove_runtime;
