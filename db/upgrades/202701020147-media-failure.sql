ALTER TABLE clockgrove.world_media ADD COLUMN failure text;
ALTER TABLE clockgrove.rerun_budgets ADD COLUMN media_failure text;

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
CREATE OR REPLACE FUNCTION clockgrove.reserve_making(t text,town text,job uuid,reserve bigint)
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
CREATE OR REPLACE FUNCTION clockgrove.settle_making(t text,town text,job uuid,refund bigint,refusal text,worked boolean)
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

DROP FUNCTION clockgrove.begin_world_media(text,text,text,text,text,uuid,bigint,bigint,boolean,text[],text[]);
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

CREATE OR REPLACE FUNCTION clockgrove.finish_world_media(t text,w text,job uuid,cost bigint,answer bytea,refusal text)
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

CREATE OR REPLACE FUNCTION clockgrove.finish_media_shelf(t text,w text,job uuid,cost bigint,answer bytea,reason text,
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

CREATE OR REPLACE FUNCTION clockgrove.player_media_report(t text,w text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  town text := clockgrove.governing_world(t,w);
  worlds text[] := clockgrove.media_account_worlds(t,w);
  account record;
BEGIN
  PERFORM clockgrove.require_media_account(t,w);
  SELECT media_failure,media_refusal,charged_microusd INTO account FROM clockgrove.rerun_budgets
    WHERE tenant_id=t AND world_id=town AND purpose='media';
  RETURN jsonb_build_object(
    'paintings',clockgrove.media_totals(t,town,'painting'),
    'sounds',clockgrove.media_totals(t,town,'sound'),
    'scenes',coalesce((SELECT jsonb_agg(ranked ORDER BY asks DESC,place,light,scene) FROM (
      SELECT place,light,scene,sum(asks) AS asks FROM clockgrove.media_shelf
        WHERE tenant_id=t AND world_id=town AND kind='painting' AND holder IS NULL AND state='kept'
        GROUP BY place,light,scene) ranked),'[]'),
    'counts',coalesce((SELECT jsonb_object_agg(outcome,held) FROM (
      SELECT outcome,sum(total) AS held FROM clockgrove.player_media_counts
        WHERE tenant_id=t AND world_id=ANY(worlds) GROUP BY outcome) summed),'{}'),
    'makingFailure',account.media_failure,
    'providerRefusal',account.media_refusal,
    'chargedMicrousd',coalesce(account.charged_microusd,0),
    -- Each world keeps up to 1,000 appeals. One report holds as many, open ones first.
    'appeals',coalesce((SELECT jsonb_agg(jsonb_build_object('id',job,'worldId',world_id,'sender',sender,
      'category',category,'mode',mode,'at',appealed_at,'status',appeal) ORDER BY appealed_at DESC,job) FROM (
      SELECT * FROM clockgrove.player_media_checks
        WHERE tenant_id=t AND world_id=ANY(worlds) AND appeal IS NOT NULL
        ORDER BY (appeal='open') DESC,appealed_at DESC,job LIMIT 1000) page),'[]'),
    -- Show the same page size as the withdrawal worker, including requests
    -- that have not yet reached object cleanup.
    'withdrawals',coalesce((SELECT jsonb_agg(page) FROM (
      SELECT item_id AS item,world_id AS "worldId",tries AS attempts,next_at FROM clockgrove.media_gone
        WHERE tenant_id=t AND world_id=ANY(worlds) ORDER BY next_at,item_id LIMIT 20) page),'[]'),
    'removals',coalesce((SELECT jsonb_agg(page) FROM (
      SELECT job,world AS "worldId",attempts,next_at FROM unnest(worlds) AS world
        JOIN clockgrove.player_media_removals ON tenant_id=t AND digest=clockgrove.media_world_digest(t,world)
        ORDER BY next_at,job LIMIT 20) page),'[]'));
END $$;
