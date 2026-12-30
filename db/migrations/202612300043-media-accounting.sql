-- Keep demand on the job until its price is known. A painting keeps accumulating
-- asks after settlement so the author can rank scenes across painter changes.
ALTER TABLE clockgrove.world_media ADD COLUMN joins bigint NOT NULL DEFAULT 0;
ALTER TABLE clockgrove.media_shelf ADD COLUMN asks bigint NOT NULL DEFAULT 1,
  ADD COLUMN make_reason text;
CREATE INDEX media_painted_places ON clockgrove.media_shelf(tenant_id,world_id,place,light)
  WHERE kind='painting' AND holder IS NULL AND state='kept';

CREATE TABLE clockgrove.media_counters (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('painting','sound')),
  outcome text NOT NULL CHECK (outcome IN ('shipped','missing','shelf','joined','made','failed')),
  reason text NOT NULL CHECK (reason IN ('','first','differs','look-changed','private')),
  total bigint NOT NULL CHECK (total >= 0),
  microusd numeric NOT NULL CHECK (microusd >= 0),
  PRIMARY KEY (tenant_id,world_id,kind,outcome,reason),
  FOREIGN KEY (tenant_id,world_id) REFERENCES clockgrove.worlds ON DELETE CASCADE
);
ALTER TABLE clockgrove.media_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.media_counters FORCE ROW LEVEL SECURITY;

CREATE FUNCTION clockgrove.count_media(t text,town text,k text,o text,amount numeric,
  why text DEFAULT '',n bigint DEFAULT 1) RETURNS void
LANGUAGE sql SET search_path TO pg_catalog AS $$
  INSERT INTO clockgrove.media_counters VALUES(t,town,k,o,why,n,amount)
  ON CONFLICT (tenant_id,world_id,kind,outcome,reason) DO UPDATE
    SET total=media_counters.total+excluded.total, microusd=media_counters.microusd+excluded.microusd
$$;
REVOKE ALL ON FUNCTION clockgrove.count_media(text,text,text,text,numeric,text,bigint) FROM PUBLIC;

CREATE FUNCTION clockgrove.shipped_media(t text,w text,k text,cost bigint) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  PERFORM clockgrove.require_media_account(t,w);
  PERFORM clockgrove.count_media(t,clockgrove.governing_world(t,w),k,
    CASE WHEN cost IS NULL THEN 'missing' ELSE 'shipped' END,coalesce(cost,0));
END $$;
REVOKE ALL ON FUNCTION clockgrove.shipped_media(text,text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.shipped_media(text,text,text,bigint) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.media_totals(t text,town text,k text) RETURNS jsonb
LANGUAGE sql STABLE SET search_path TO pg_catalog AS $$
  SELECT jsonb_build_object(
    'shipped',coalesce(sum(total) FILTER (WHERE outcome='shipped'),0),
    'shelf',coalesce(sum(total) FILTER (WHERE outcome='shelf'),0),
    'joined',coalesce(sum(total) FILTER (WHERE outcome='joined'),0),
    'made',coalesce(sum(total) FILTER (WHERE outcome='made'),0),
    'failed',coalesce(sum(total) FILTER (WHERE outcome='failed'),0),
    'madeMicrousd',coalesce(sum(microusd) FILTER (WHERE outcome='made'),0),
    'failedMicrousd',coalesce(sum(microusd) FILTER (WHERE outcome='failed'),0),
    'savedMicrousd',coalesce(sum(microusd) FILTER (WHERE outcome IN ('shipped','shelf','joined')),0)
  ) || CASE WHEN k='painting' THEN jsonb_build_object(
    'missing',coalesce(sum(total) FILTER (WHERE outcome='missing'),0),
    'reasons',jsonb_build_object(
      'first',coalesce(sum(total) FILTER (WHERE outcome='made' AND reason='first'),0),
      'differs',coalesce(sum(total) FILTER (WHERE outcome='made' AND reason='differs'),0),
      'look-changed',coalesce(sum(total) FILTER (WHERE outcome='made' AND reason='look-changed'),0),
      'private',coalesce(sum(total) FILTER (WHERE outcome='made' AND reason='private'),0)))
    ELSE '{}'::jsonb END
  FROM clockgrove.media_counters WHERE tenant_id=t AND world_id=town AND kind=k
$$;
REVOKE ALL ON FUNCTION clockgrove.media_totals(text,text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION clockgrove.begin_world_media(t text,w text,player text,kind text,m text,
  job uuid,allowance bigint,reserve bigint,automatic boolean,shown text[] DEFAULT '{}', sources text[] DEFAULT '{}')
RETURNS TABLE(status text, result bytea) LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE town text := clockgrove.governing_world(t,w); active boolean; was_busy boolean; bill bigint; prior uuid;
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
      RETURN QUERY SELECT 'refused'::text,NULL::bytea;
      RETURN;
    END IF;
  END IF;
  -- A collection cannot reserve, supersede or extend the lifetime of a job.
  IF job IS NULL THEN
    SELECT frame, busy, pending AND NOT superseded AND reserved_at > clock_timestamp() - interval '5 minutes'
      INTO result, was_busy, active FROM clockgrove.world_media
      WHERE tenant_id=t AND world_id=w AND holder=player AND medium=kind AND moment=m AND expires_at IS NULL;
    status := CASE WHEN result IS NOT NULL THEN 'kept' WHEN was_busy THEN 'busy' WHEN active THEN 'pending' ELSE 'refused' END;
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
  SELECT frame, busy, spent, dispatch, pending AND NOT superseded AND reserved_at > clock_timestamp() - interval '5 minutes'
    INTO result, was_busy, bill, prior, active FROM clockgrove.world_media
    WHERE tenant_id=t AND world_id=w AND holder=player AND medium=kind AND moment=m AND expires_at IS NULL;
  IF FOUND AND cardinality(shown)>0 THEN
    -- Two recordings can have identical words and therefore the same frame.
    UPDATE clockgrove.world_media SET things=ARRAY(SELECT DISTINCT id FROM unnest(things || shown) id)
      WHERE tenant_id=t AND world_id=w AND holder=player AND medium=kind AND moment=m
        AND expires_at IS NULL AND NOT things @> shown;
  END IF;
  IF was_busy IS NOT NULL AND NOT was_busy AND result IS NULL AND (automatic OR active) THEN
    IF kind='sound' AND NOT automatic THEN
      UPDATE clockgrove.world_media SET joins=joins+1 WHERE tenant_id=t AND world_id=w AND dispatch=prior;
      PERFORM clockgrove.count_media(t,town,'sound','joined',0);
    END IF;
    status := CASE WHEN automatic THEN 'attempted' ELSE 'pending' END;
    RETURN QUERY SELECT status, result;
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
      -- A busy receipt has no outstanding work or frame to retain.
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
  RETURN QUERY SELECT status, result;
END $$;

CREATE OR REPLACE FUNCTION clockgrove.finish_world_media(t text,w text,job uuid,cost bigint,answer bytea,refusal text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE k text; joined bigint; bill bigint; held bigint; dropped boolean; town text; was_busy boolean := coalesce(refusal='busy',false);
BEGIN
  IF clockgrove.runtime_can_access(t,'operator_evidence') IS NOT TRUE
     OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w THEN
    RAISE EXCEPTION 'world media refused' USING ERRCODE='42501';
  END IF;
  -- Local overload must never pause the town as a provider refusal.
  IF was_busy THEN refusal := NULL; END IF;
  -- Lock in admission order. Consume the hold once, even when another request won delivery.
  SELECT budget_world INTO town FROM clockgrove.world_media WHERE tenant_id=t AND world_id=w AND dispatch=job;
  PERFORM FROM clockgrove.rerun_budgets WHERE tenant_id=t AND world_id=town AND purpose='media' FOR UPDATE;
  UPDATE clockgrove.world_media SET pending=false,busy=was_busy,
    spent=CASE WHEN cost BETWEEN 0 AND ceiling THEN cost ELSE ceiling END,
    expires_at=CASE WHEN refusal IS NOT NULL AND answer IS NULL THEN now() ELSE expires_at END,
    frame=CASE WHEN NOT superseded THEN answer END
    WHERE tenant_id=t AND world_id=w AND dispatch=job AND pending AND (expires_at IS NULL OR expires_at>now())
    RETURNING ceiling,superseded,medium,joins,spent INTO held,dropped,k,joined,bill;
  IF NOT FOUND THEN RETURN false; END IF;
  IF k='sound' AND NOT was_busy THEN
    PERFORM clockgrove.count_media(t,town,k,CASE WHEN answer IS NULL THEN 'failed' ELSE 'made' END,bill);
    IF joined>0 AND answer IS NOT NULL AND NOT dropped THEN
      PERFORM clockgrove.count_media(t,town,k,'joined',bill::numeric*joined,'',0);
    END IF;
  END IF;
  PERFORM clockgrove.settle_making(t,town,job,
    CASE WHEN cost BETWEEN 0 AND held THEN held-cost ELSE 0 END,refusal,answer IS NOT NULL);
  RETURN NOT dropped;
END $$;

CREATE OR REPLACE FUNCTION clockgrove.player_media_report(t text,w text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE town text := clockgrove.governing_world(t,w);
BEGIN
  PERFORM clockgrove.require_media_account(t,w);
  RETURN jsonb_build_object(
    'paintings',clockgrove.media_totals(t,town,'painting'),
    'sounds',clockgrove.media_totals(t,town,'sound'),
    'scenes',coalesce((SELECT jsonb_agg(ranked ORDER BY asks DESC,place,light,scene) FROM (
      SELECT place,light,scene,sum(asks) AS asks FROM clockgrove.media_shelf
        WHERE tenant_id=t AND world_id=town AND kind='painting' AND holder IS NULL AND state='kept'
        GROUP BY place,light,scene) ranked),'[]'),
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
      SELECT item_id AS item,tries AS attempts,next_at FROM clockgrove.media_gone
        WHERE tenant_id=t AND world_id=w ORDER BY next_at,item_id LIMIT 20) page),'[]'),
    'removals',coalesce((SELECT jsonb_agg(page) FROM (
      SELECT job,attempts,next_at FROM clockgrove.player_media_removals
        WHERE tenant_id=t AND digest=clockgrove.media_world_digest(t,w)
        ORDER BY next_at,job LIMIT 20) page),'[]'));
END $$;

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
  PERFORM clockgrove.settle_making(t,town,job,refund,refusal,answer IS NOT NULL);
  RETURN true;
END $$;
