-- Only the world accounting principal handles these opaque command frames. The runtime
-- resolves the player and moment, and checks current entitlement before releasing bytes.
CREATE TABLE clockgrove.world_media (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  budget_world text NOT NULL,
  dispatch uuid NOT NULL,
  holder text NOT NULL,
  medium text NOT NULL CHECK (medium IN ('picture','sound')),
  moment text NOT NULL,
  ceiling bigint NOT NULL CHECK (ceiling BETWEEN 1 AND 9007199254740991),
  pending boolean NOT NULL DEFAULT true,
  superseded boolean NOT NULL DEFAULT false,
  frame bytea CHECK (octet_length(frame) BETWEEN 1 AND 33554432), -- factory frameLimit
  spent bigint CHECK (spent BETWEEN 0 AND ceiling),
  -- One current result or attempt marker per moment. Only replaced attempts expire,
  -- leaving time for a late settlement after the replacement was dispatched.
  expires_at timestamptz,
  reserved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  busy boolean NOT NULL DEFAULT false,
  things text[],
  PRIMARY KEY (tenant_id,world_id,dispatch),
  FOREIGN KEY (tenant_id,world_id) REFERENCES clockgrove.worlds
);
ALTER TABLE clockgrove.world_media ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.world_media FORCE ROW LEVEL SECURITY;
CREATE INDEX world_media_expiry ON clockgrove.world_media (tenant_id,world_id,expires_at) WHERE expires_at IS NOT NULL;
CREATE UNIQUE INDEX world_media_attempt ON clockgrove.world_media (tenant_id,world_id,holder,medium,moment)
  WHERE expires_at IS NULL;
CREATE UNIQUE INDEX world_media_pending ON clockgrove.world_media (tenant_id,world_id,holder,medium)
  WHERE pending AND NOT superseded;

-- Keep only fixed causes in the receipt and the owner's report.
CREATE FUNCTION clockgrove.media_usage_refusal(reason text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path TO pg_catalog AS $$
  SELECT reason IS NOT NULL AND reason IN ('branch_stopped','preview_model_budget_exhausted',
    'usage_admission_refused','usage_admission_unavailable','usage_budget_exhausted',
    'usage_budget_unknown','world_mode_paused','world_mode_restricted');
$$;
REVOKE ALL ON FUNCTION clockgrove.media_usage_refusal(text) FROM PUBLIC;

CREATE FUNCTION clockgrove.making_failure(reason text)
RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path TO pg_catalog AS $$
  SELECT CASE WHEN clockgrove.media_usage_refusal(reason) OR reason IN ('off','budget','unqualified','failed','unmarked','mismatch','cant-tell',
    'timeout','overflow','dark','unchanged','invalid','nothing','superseded','short','no-radio','no-sounds',
    'busy','key','credit','rate','not-configured','cancelled','provider','output','check','quiet','unclear') THEN reason
    WHEN reason='budget-spent' THEN 'budget' ELSE 'failed' END;
$$;
REVOKE ALL ON FUNCTION clockgrove.making_failure(text) FROM PUBLIC;

-- Called only inside the two admission functions with the governing account locked.
-- Use the lost-job window as a cooldown and lease one probe for the same interval.
CREATE FUNCTION clockgrove.reserve_making(t text,town text,job uuid,reserve bigint)
RETURNS text LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  IF EXISTS (SELECT FROM clockgrove.rerun_budgets WHERE tenant_id=t AND world_id=town
             AND purpose='media' AND media_retry_at>clock_timestamp()) THEN
    RETURN 'paused';
  END IF;
  UPDATE clockgrove.rerun_budgets
    SET charged_microusd=charged_microusd+reserve,
        media_probe=CASE WHEN media_retry_at IS NOT NULL THEN job END,
        media_retry_at=CASE WHEN media_retry_at IS NOT NULL THEN clock_timestamp()+interval '5 minutes' END
    WHERE tenant_id=t AND world_id=town AND purpose='media'
      AND reserve>0 AND reserve<=limit_microusd-charged_microusd;
  IF FOUND THEN RETURN 'reserved'; END IF;
  UPDATE clockgrove.rerun_budgets SET media_failure='budget'
    WHERE tenant_id=t AND world_id=town AND purpose='media' AND media_failure IS DISTINCT FROM 'budget';
  RETURN 'spent';
END $$;
REVOKE ALL ON FUNCTION clockgrove.reserve_making(text,text,uuid,bigint) FROM PUBLIC;

-- An older in-flight success cannot cancel a newer pause. A lost probe expires on its own.
CREATE FUNCTION clockgrove.settle_making(t text,town text,job uuid,refund bigint,refusal text,worked boolean)
RETURNS void LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  UPDATE clockgrove.rerun_budgets SET charged_microusd=charged_microusd-refund,
      media_failure=CASE WHEN media_retry_at IS NULL OR media_probe=job
        THEN clockgrove.making_failure(coalesce(refusal,CASE WHEN NOT worked THEN 'failed' END))
        ELSE media_failure END
    WHERE tenant_id=t AND world_id=town AND purpose='media';
  IF refusal NOT IN ('credit','key','rate') THEN refusal := NULL; END IF;
  IF refusal IS NOT NULL OR worked THEN
    UPDATE clockgrove.rerun_budgets
      SET media_refusal=refusal,media_probe=NULL,
          media_retry_at=CASE WHEN refusal IN ('credit','key') THEN clock_timestamp()+interval '5 minutes' END
      WHERE tenant_id=t AND world_id=town AND purpose='media'
        AND (media_retry_at IS NULL OR media_probe=job);
  END IF;
END $$;
REVOKE ALL ON FUNCTION clockgrove.settle_making(text,text,uuid,bigint,text,boolean) FROM PUBLIC;

CREATE FUNCTION clockgrove.begin_world_media(t text,w text,player text,kind text,m text,
  job uuid,allowance bigint,reserve bigint,automatic boolean,shown text[] DEFAULT '{}', sources text[] DEFAULT '{}')
RETURNS TABLE(status text, result bytea, failure_reason text) LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE town text := clockgrove.governing_world(t,w); active boolean; was_busy boolean; bill bigint; prior uuid;
  abandoned bigint; charged numeric;
BEGIN
  IF clockgrove.runtime_can_access(t,'operator_evidence') IS NOT TRUE
     OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w
     OR clockgrove.world_is_ready(t,w) IS NOT TRUE THEN
    RAISE EXCEPTION 'world media refused' USING ERRCODE='42501';
  END IF;
  -- Resolve only the event IDs the listener perceived. No transcript or
  -- journal content is returned or passed to the factory by this lookup.
  IF cardinality(sources)>0 THEN
    shown := shown || ARRAY(SELECT DISTINCT payload->>'objectId' FROM clockgrove.journal_events
      WHERE tenant_id=t AND world_id=w AND event_id=ANY(sources)
        AND event_type='visitor.media' AND payload ? 'mediaId');
  END IF;
  IF cardinality(shown)>0 THEN
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('brought-media/' || t || '/' || w, 1930));
    IF EXISTS (SELECT FROM clockgrove.media_forgettings
               WHERE tenant_id=t AND world_id=w AND object_id=ANY(shown))
       OR EXISTS (SELECT FROM clockgrove.media_shelf_withdrawals
                  WHERE tenant_id=t AND world_id=w AND object_id=ANY(shown))
       OR EXISTS (SELECT FROM clockgrove.journal_events
                  WHERE tenant_id=t AND world_id=w AND event_type='visitor.withdrawn'
                    AND payload->>'objectId'=ANY(shown)) THEN
      RETURN QUERY SELECT 'refused'::text,NULL::bytea,NULL::text;
      RETURN;
    END IF;
  END IF;
  -- A collection cannot reserve, supersede or extend the lifetime of a job.
  IF job IS NULL THEN
    SELECT frame, busy, failure, pending AND NOT superseded AND reserved_at > clock_timestamp() - interval '5 minutes'
      INTO result, was_busy, failure_reason, active FROM clockgrove.world_media
      WHERE tenant_id=t AND world_id=w AND holder=player AND medium=kind AND moment=m AND expires_at IS NULL;
    status := CASE WHEN result IS NOT NULL THEN 'kept' WHEN was_busy THEN 'busy' WHEN active THEN 'pending'
                   WHEN failure_reason IS NOT NULL THEN 'failed' ELSE 'refused' END;
    RETURN QUERY SELECT status, result, failure_reason;
    RETURN;
  END IF;
  -- The upsert locks this world's media account through lookup and admission.
  INSERT INTO clockgrove.rerun_budgets(tenant_id,world_id,purpose,limit_microusd)
    VALUES(t,town,'media',allowance)
    ON CONFLICT (tenant_id,world_id,purpose) DO UPDATE SET limit_microusd=excluded.limit_microusd;
  -- Until expiry a late settlement can still refund the hold. Only charge
  -- failures for pending sounds removed here, under the same lock as settlement.
  SELECT count(*),sum(ceiling) INTO abandoned,charged FROM clockgrove.world_media
    WHERE tenant_id=t AND world_id=w AND expires_at<=now() AND medium='sound' AND pending;
  DELETE FROM clockgrove.world_media WHERE tenant_id=t AND world_id=w AND expires_at<=now();
  IF abandoned>0 THEN
    PERFORM clockgrove.count_media(t,town,'sound','failed',charged,'',abandoned);
  END IF;
  -- Cover the 190s factory deadline plus startup and settlement. A lost host
  -- must not prevent an explicit retry forever or permit an automatic retry.
  SELECT frame, busy, failure, spent, dispatch, pending AND NOT superseded AND reserved_at > clock_timestamp() - interval '5 minutes'
    INTO result, was_busy, failure_reason, bill, prior, active FROM clockgrove.world_media
    WHERE tenant_id=t AND world_id=w AND holder=player AND medium=kind AND moment=m AND expires_at IS NULL;
  IF FOUND AND cardinality(shown)>0 THEN
    -- Two recordings can have identical words and therefore the same frame.
    UPDATE clockgrove.world_media SET things=ARRAY(SELECT DISTINCT id FROM unnest(things || shown) id)
      WHERE tenant_id=t AND world_id=w AND holder=player AND medium=kind AND moment=m
        AND expires_at IS NULL AND NOT things @> shown;
  END IF;
  -- A fresh request may recheck temporary refusals. Never repeat paid budget failures.
  IF failure_reason IN ('key','credit','rate') OR clockgrove.media_usage_refusal(failure_reason)
     OR (bill=0 AND failure_reason IN ('budget','not-configured')) THEN
    was_busy := true;
  END IF;
  IF automatic AND NOT was_busy AND failure_reason IS NOT NULL THEN
    RETURN QUERY SELECT 'failed'::text,NULL::bytea,failure_reason;
    RETURN;
  END IF;
  failure_reason := NULL;
  IF was_busy IS NOT NULL AND NOT was_busy AND result IS NULL AND (automatic OR active) THEN
    IF kind='sound' AND NOT automatic THEN
      UPDATE clockgrove.world_media SET joins=joins+1 WHERE tenant_id=t AND world_id=w AND dispatch=prior;
      PERFORM clockgrove.count_media(t,town,'sound','joined',0);
    END IF;
    status := CASE WHEN automatic THEN 'attempted' ELSE 'pending' END;
    RETURN QUERY SELECT status, result, failure_reason;
    RETURN;
  END IF;
  UPDATE clockgrove.world_media SET superseded=true
    WHERE tenant_id=t AND world_id=w AND holder=player AND medium=kind AND pending AND NOT superseded;
  IF result IS NOT NULL THEN
    status := 'kept';
    IF kind='sound' THEN
      PERFORM clockgrove.count_media(t,town,'sound','shelf',bill);
    END IF;
  ELSE
    status := clockgrove.reserve_making(t,town,job,reserve);
    IF status='reserved' THEN
      -- A retryable receipt has no outstanding work or frame to retain.
      IF was_busy THEN
        DELETE FROM clockgrove.world_media
          WHERE tenant_id=t AND world_id=w AND holder=player AND medium=kind AND moment=m AND expires_at IS NULL;
      END IF;
      UPDATE clockgrove.world_media SET expires_at=now()+interval '24 hours'
        WHERE tenant_id=t AND world_id=w AND holder=player AND medium=kind AND moment=m AND expires_at IS NULL;
      INSERT INTO clockgrove.world_media(tenant_id,world_id,dispatch,holder,medium,moment,ceiling,budget_world,things)
        VALUES(t,w,job,player,kind,m,reserve,town,shown);
    END IF;
  END IF;
  RETURN QUERY SELECT status, result, failure_reason;
END $$;
REVOKE ALL ON FUNCTION clockgrove.begin_world_media(text,text,text,text,text,uuid,bigint,bigint,boolean,text[],text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.begin_world_media(text,text,text,text,text,uuid,bigint,bigint,boolean,text[],text[]) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.finish_world_media(t text,w text,job uuid,cost bigint,answer bytea,refusal text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE k text; joined bigint; bill bigint; held bigint; dropped boolean; town text; was_busy boolean := coalesce(refusal='busy',false);
BEGIN
  IF clockgrove.runtime_can_access(t,'operator_evidence') IS NOT TRUE
     OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w THEN
    RAISE EXCEPTION 'world media refused' USING ERRCODE='42501';
  END IF;
  -- Lock in admission order. Consume the hold once, even when another request won delivery.
  SELECT budget_world INTO town FROM clockgrove.world_media WHERE tenant_id=t AND world_id=w AND dispatch=job;
  PERFORM FROM clockgrove.rerun_budgets WHERE tenant_id=t AND world_id=town AND purpose='media' FOR UPDATE;
  UPDATE clockgrove.world_media SET pending=false,busy=was_busy,
    spent=CASE WHEN cost BETWEEN 0 AND ceiling THEN cost ELSE ceiling END,
    failure=CASE WHEN answer IS NULL THEN clockgrove.making_failure(coalesce(refusal,'failed')) END,
    frame=CASE WHEN NOT superseded THEN answer END
    WHERE tenant_id=t AND world_id=w AND dispatch=job AND pending AND (expires_at IS NULL OR expires_at>now())
    RETURNING ceiling,superseded,medium,joins,spent INTO held,dropped,k,joined,bill;
  IF NOT FOUND THEN RETURN false; END IF;
  IF k='sound' AND NOT was_busy AND NOT clockgrove.media_usage_refusal(refusal) THEN
    PERFORM clockgrove.count_media(t,town,k,CASE WHEN answer IS NULL THEN 'failed' ELSE 'made' END,bill);
    IF joined>0 AND answer IS NOT NULL AND NOT dropped THEN
      PERFORM clockgrove.count_media(t,town,k,'joined',bill::numeric*joined,'',0);
    END IF;
  END IF;
  PERFORM clockgrove.settle_making(t,town,job,
    CASE WHEN cost BETWEEN 0 AND held THEN held-cost ELSE 0 END,refusal,answer IS NOT NULL);
  RETURN NOT dropped;
END $$;
REVOKE ALL ON FUNCTION clockgrove.finish_world_media(text,text,uuid,bigint,bytea,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.finish_world_media(text,text,uuid,bigint,bytea,text) TO clockgrove_runtime;
