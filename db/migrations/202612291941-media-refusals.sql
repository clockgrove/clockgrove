ALTER TABLE clockgrove.rerun_budgets
  ADD COLUMN media_refusal text CHECK (media_refusal IN ('credit','key','rate')),
  ADD COLUMN media_retry_at timestamptz,
  ADD COLUMN media_probe uuid;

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
  RETURN CASE WHEN FOUND THEN 'reserved' ELSE 'spent' END;
END $$;
REVOKE ALL ON FUNCTION clockgrove.reserve_making(text,text,uuid,bigint) FROM PUBLIC;

-- An older in-flight success cannot cancel a newer pause. A lost probe expires on its own.
CREATE FUNCTION clockgrove.settle_making(t text,town text,job uuid,refund bigint,refusal text,worked boolean)
RETURNS void LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  UPDATE clockgrove.rerun_budgets SET charged_microusd=charged_microusd-refund
    WHERE tenant_id=t AND world_id=town AND purpose='media';
  IF refusal IS NOT NULL OR worked THEN
    UPDATE clockgrove.rerun_budgets
      SET media_refusal=refusal,media_probe=NULL,
          media_retry_at=CASE WHEN refusal IN ('credit','key') THEN clock_timestamp()+interval '5 minutes' END
      WHERE tenant_id=t AND world_id=town AND purpose='media'
        AND (media_retry_at IS NULL OR media_probe=job);
  END IF;
END $$;
REVOKE ALL ON FUNCTION clockgrove.settle_making(text,text,uuid,bigint,text,boolean) FROM PUBLIC;

DROP FUNCTION clockgrove.finish_world_media(text,text,uuid,bigint,bytea);
CREATE OR REPLACE FUNCTION clockgrove.begin_world_media(t text,w text,player text,kind text,m text,
  job uuid,allowance bigint,reserve bigint,automatic boolean)
RETURNS TABLE(status text, result bytea) LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE town text := clockgrove.governing_world(t,w); active boolean;
BEGIN
  IF clockgrove.runtime_can_access(t,'operator_evidence') IS NOT TRUE
     OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w
     OR clockgrove.world_is_ready(t,w) IS NOT TRUE THEN
    RAISE EXCEPTION 'world media refused' USING ERRCODE='42501';
  END IF;
  -- A collection cannot reserve, supersede or extend the lifetime of a job.
  IF job IS NULL THEN
    SELECT frame, pending AND NOT superseded AND reserved_at > clock_timestamp() - interval '5 minutes'
      INTO result, active FROM clockgrove.world_media
      WHERE tenant_id=t AND world_id=w AND holder=player AND medium=kind AND moment=m AND expires_at IS NULL;
    status := CASE WHEN result IS NOT NULL THEN 'kept' WHEN active THEN 'pending' ELSE 'refused' END;
    RETURN QUERY SELECT status, result;
    RETURN;
  END IF;
  -- The upsert locks this world's media account through lookup and admission.
  INSERT INTO clockgrove.rerun_budgets(tenant_id,world_id,purpose,limit_microusd)
    VALUES(t,town,'media',allowance)
    ON CONFLICT (tenant_id,world_id,purpose) DO UPDATE SET limit_microusd=excluded.limit_microusd;
  DELETE FROM clockgrove.world_media WHERE tenant_id=t AND world_id=w AND expires_at<=now();
  -- Cover the 190s factory deadline plus startup and settlement. A lost host
  -- must not prevent an explicit retry forever or permit an automatic retry.
  SELECT frame, pending AND NOT superseded AND reserved_at > clock_timestamp() - interval '5 minutes'
    INTO result, active FROM clockgrove.world_media
    WHERE tenant_id=t AND world_id=w AND holder=player AND medium=kind AND moment=m AND expires_at IS NULL;
  IF FOUND AND result IS NULL AND (automatic OR active) THEN
    status := CASE WHEN automatic THEN 'attempted' ELSE 'pending' END;
    RETURN QUERY SELECT status, result;
    RETURN;
  END IF;
  UPDATE clockgrove.world_media SET superseded=true
    WHERE tenant_id=t AND world_id=w AND holder=player AND medium=kind AND pending AND NOT superseded;
  IF result IS NOT NULL THEN
    status := 'kept';
  ELSE
    status := clockgrove.reserve_making(t,town,job,reserve);
    IF status='reserved' THEN
      UPDATE clockgrove.world_media SET expires_at=now()+interval '24 hours'
        WHERE tenant_id=t AND world_id=w AND holder=player AND medium=kind AND moment=m AND expires_at IS NULL;
      INSERT INTO clockgrove.world_media(tenant_id,world_id,dispatch,holder,medium,moment,ceiling,budget_world)
        VALUES(t,w,job,player,kind,m,reserve,town);
    END IF;
  END IF;
  RETURN QUERY SELECT status, result;
END $$;
REVOKE ALL ON FUNCTION clockgrove.begin_world_media(text,text,text,text,text,uuid,bigint,bigint,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.begin_world_media(text,text,text,text,text,uuid,bigint,bigint,boolean) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.finish_world_media(t text,w text,job uuid,cost bigint,answer bytea,refusal text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE held bigint; dropped boolean; town text;
BEGIN
  IF clockgrove.runtime_can_access(t,'operator_evidence') IS NOT TRUE
     OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w THEN
    RAISE EXCEPTION 'world media refused' USING ERRCODE='42501';
  END IF;
  -- Lock in admission order. Consume the hold once, even when another request won delivery.
  SELECT budget_world INTO town FROM clockgrove.world_media WHERE tenant_id=t AND world_id=w AND dispatch=job;
  PERFORM FROM clockgrove.rerun_budgets WHERE tenant_id=t AND world_id=town AND purpose='media' FOR UPDATE;
  UPDATE clockgrove.world_media SET pending=false,spent=CASE WHEN cost BETWEEN 0 AND ceiling THEN cost ELSE ceiling END,
    expires_at=CASE WHEN refusal IS NOT NULL AND answer IS NULL THEN now() ELSE expires_at END,
    frame=CASE WHEN NOT superseded THEN answer END
    WHERE tenant_id=t AND world_id=w AND dispatch=job AND pending AND (expires_at IS NULL OR expires_at>now())
    RETURNING ceiling,superseded INTO held,dropped;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM clockgrove.settle_making(t,town,job,
    CASE WHEN cost BETWEEN 0 AND held THEN held-cost ELSE 0 END,refusal,answer IS NOT NULL);
  RETURN NOT dropped;
END $$;
REVOKE ALL ON FUNCTION clockgrove.finish_world_media(text,text,uuid,bigint,bytea,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.finish_world_media(text,text,uuid,bigint,bytea,text) TO clockgrove_runtime;

DROP FUNCTION clockgrove.finish_media_shelf(text,text,uuid,bigint,bytea,text,text,boolean);
CREATE OR REPLACE FUNCTION clockgrove.begin_media_shelf(t text,w text,player text,m text,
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
      DELETE FROM clockgrove.media_shelf WHERE tenant_id=t AND dispatch=prior.dispatch;
      INSERT INTO clockgrove.media_shelf(tenant_id,world_id,kind,key,dispatch,origin_world,budget_world,
        state,ceiling,holder,persona,personas,things,place,light,scene)
      VALUES(t,shelf,'painting',m,job,w,town,'making',reserve,owner_id,
        CASE WHEN personal THEN details->>'persona' END,visitors,shown,
        details#>>'{scene,place}',details#>>'{scene,light}',details->'scene');
      qualified := EXISTS (SELECT FROM clockgrove.media_shelf
        WHERE tenant_id=t AND world_id=town AND kind='reader' AND key=details->>'readerKey');
    END IF;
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
DECLARE town text; refund bigint;
BEGIN
  IF clockgrove.runtime_can_access(t,'operator_evidence') IS NOT TRUE
     OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w THEN
    RAISE EXCEPTION 'media shelf refused' USING ERRCODE='42501';
  END IF;
  SELECT budget_world INTO town FROM clockgrove.media_shelf
    WHERE tenant_id=t AND origin_world=w AND dispatch=job;
  PERFORM FROM clockgrove.rerun_budgets WHERE tenant_id=t AND world_id=town AND purpose='media' FOR UPDATE;
  IF reason IN ('busy','budget') THEN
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
                       WHEN answer IS NULL THEN coalesce(reason,'failed') END
      WHERE tenant_id=t AND origin_world=w AND dispatch=job AND state='making'
      RETURNING ceiling-spent INTO refund;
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
  PERFORM clockgrove.settle_making(t,town,job,refund,refusal,answer IS NOT NULL);
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION clockgrove.finish_media_shelf(text,text,uuid,bigint,bytea,text,text,boolean,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.finish_media_shelf(text,text,uuid,bigint,bytea,text,text,boolean,text) TO clockgrove_runtime;

CREATE OR REPLACE FUNCTION clockgrove.player_media_report(t text,w text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  PERFORM clockgrove.require_media_account(t,w);
  RETURN jsonb_build_object(
    'counts',coalesce((SELECT jsonb_object_agg(outcome,total) FROM clockgrove.player_media_counts
      WHERE tenant_id=t AND world_id=w),'{}'),
    'providerRefusal',(SELECT media_refusal FROM clockgrove.rerun_budgets
      WHERE tenant_id=t AND world_id=clockgrove.governing_world(t,w) AND purpose='media'),
    'chargedMicrousd',coalesce((SELECT charged_microusd FROM clockgrove.rerun_budgets
      WHERE tenant_id=t AND world_id=clockgrove.governing_world(t,w) AND purpose='media'),0),
    'appeals',coalesce((SELECT jsonb_agg(jsonb_build_object('id',job,'sender',sender,'category',category,
      'mode',mode,'at',appealed_at,'status',appeal) ORDER BY appealed_at DESC,job)
      FROM clockgrove.player_media_checks WHERE tenant_id=t AND world_id=w AND appeal IS NOT NULL),'[]'),
    -- Show the same page size as the withdrawal worker, including requests
    -- that have not yet reached object cleanup.
    'withdrawals',coalesce((SELECT jsonb_agg(page) FROM (
      SELECT item_id AS item,tries AS attempts,next_at FROM clockgrove.media_desk_gone
        WHERE tenant_id=t AND world_id=w ORDER BY next_at,item_id LIMIT 20) page),'[]'),
    'removals',coalesce((SELECT jsonb_agg(page) FROM (
      SELECT job,attempts,next_at FROM clockgrove.player_media_removals
        WHERE tenant_id=t AND digest=clockgrove.media_world_digest(t,w)
        ORDER BY next_at,job LIMIT 20) page),'[]'));
END $$;
