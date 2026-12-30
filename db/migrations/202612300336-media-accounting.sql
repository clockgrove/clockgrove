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

CREATE OR REPLACE FUNCTION clockgrove.delete_kept_worlds(t text, doomed text[]) RETURNS void
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  -- Wait for in-flight foreign key references before taking the deletion snapshot.
  PERFORM 1 FROM clockgrove.worlds WHERE tenant_id = t AND world_id = ANY (doomed) FOR UPDATE;
  WITH d1 AS (DELETE FROM clockgrove.actor_activation_policies WHERE tenant_id = t AND world_id = ANY (doomed)),
  d2 AS (DELETE FROM clockgrove.actor_activations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d3 AS (DELETE FROM clockgrove.actor_beliefs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d4 AS (DELETE FROM clockgrove.actor_document_versions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d5 AS (DELETE FROM clockgrove.actor_documents WHERE tenant_id = t AND world_id = ANY (doomed)),
  d6 AS (DELETE FROM clockgrove.actor_mute_changes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d7 AS (DELETE FROM clockgrove.actor_mutes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d8 AS (DELETE FROM clockgrove.actor_policy_bindings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d9 AS (DELETE FROM clockgrove.actor_policy_retirements WHERE tenant_id = t AND world_id = ANY (doomed)),
  d10 AS (DELETE FROM clockgrove.actor_process_segments WHERE tenant_id = t AND process_id IN (SELECT process_id FROM clockgrove.actor_processes WHERE tenant_id = t AND world_id = ANY (doomed))),
  d11 AS (DELETE FROM clockgrove.actor_processes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d12 AS (DELETE FROM clockgrove.actor_relationships WHERE tenant_id = t AND world_id = ANY (doomed)),
  d13 AS (DELETE FROM clockgrove.actor_reply_shadow WHERE tenant_id = t AND world_id = ANY (doomed)),
  d14 AS (DELETE FROM clockgrove.agent_runs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d15 AS (DELETE FROM clockgrove.artifact_data_keys WHERE tenant_id = t AND world_id = ANY (doomed)),
  d16 AS (DELETE FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed)),
  d17 AS (DELETE FROM clockgrove.artifact_tombstones WHERE tenant_id = t AND world_id = ANY (doomed)),
  d18 AS (DELETE FROM clockgrove.authoring_workflow_events WHERE tenant_id = t AND authority_decision_id IN (SELECT authority_decision_id FROM clockgrove.authority_decisions WHERE tenant_id = t AND world_id = ANY (doomed))),
  d19 AS (DELETE FROM clockgrove.authoring_workflow_transitions WHERE tenant_id = t AND run_id IN (SELECT run_id FROM clockgrove.authoring_workflows WHERE tenant_id = t AND world_id = ANY (doomed))),
  d20 AS (DELETE FROM clockgrove.authoring_workflows WHERE tenant_id = t AND world_id = ANY (doomed)),
  d21 AS (DELETE FROM clockgrove.authority_decisions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d22 AS (DELETE FROM clockgrove.changeset_applications WHERE tenant_id = t AND (branch_timeline_id, changeset_id) IN (SELECT branch_timeline_id, changeset_id FROM clockgrove.changesets WHERE tenant_id = t AND world_id = ANY (doomed))),
  d23 AS (DELETE FROM clockgrove.changesets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d24 AS (DELETE FROM clockgrove.channel_bindings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d25 AS (DELETE FROM clockgrove.clock_admissions WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d26 AS (DELETE FROM clockgrove.cognitive_embeddings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d27 AS (DELETE FROM clockgrove.cognitive_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d28 AS (DELETE FROM clockgrove.cognitive_search WHERE tenant_id = t AND world_id = ANY (doomed)),
  d29 AS (DELETE FROM clockgrove.command_receipts WHERE tenant_id = t AND target_address ->> 'worldId' = ANY (doomed)),
  d30 AS (DELETE FROM clockgrove.compiled_policy_artifacts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d31 AS (DELETE FROM clockgrove.consolidation_jobs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d32 AS (DELETE FROM clockgrove.consolidation_wake_inputs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d33 AS (DELETE FROM clockgrove.context_manifests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d34 AS (DELETE FROM clockgrove.conversation_messages WHERE tenant_id = t AND (content_artifact_id, privacy_class) IN (SELECT artifact_id, privacy_class FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed))),
  d35 AS (DELETE FROM clockgrove.conversation_participants WHERE tenant_id = t AND session_id IN (SELECT session_id FROM clockgrove.conversation_sessions WHERE tenant_id = t AND world_id = ANY (doomed))),
  d36 AS (DELETE FROM clockgrove.conversation_sessions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d37 AS (DELETE FROM clockgrove.conversation_turn_fibers WHERE tenant_id = t AND world_id = ANY (doomed)),
  d38 AS (DELETE FROM clockgrove.conversation_turns WHERE tenant_id = t AND (session_id, input_sequence) IN (SELECT session_id, sequence FROM clockgrove.conversation_messages WHERE tenant_id = t AND (content_artifact_id, privacy_class) IN (SELECT artifact_id, privacy_class FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed)))),
  d39 AS (DELETE FROM clockgrove.decision_call_recoveries WHERE tenant_id = t AND world_id = ANY (doomed)),
  d40 AS (DELETE FROM clockgrove.decision_calls WHERE tenant_id = t AND world_id = ANY (doomed)),
  d41 AS (DELETE FROM clockgrove.decision_cognition_reads WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d42 AS (DELETE FROM clockgrove.decision_utility_inputs WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d43 AS (DELETE FROM clockgrove.deliveries WHERE tenant_id = t AND world_id = ANY (doomed)),
  d44 AS (DELETE FROM clockgrove.delivery_consent WHERE tenant_id = t AND world_id = ANY (doomed)),
  d45 AS (DELETE FROM clockgrove.delivery_sink_receipts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d46 AS (DELETE FROM clockgrove.document_change_sets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_earlier_places AS (DELETE FROM clockgrove.earlier_places WHERE tenant_id = t AND world_id = ANY (doomed)),
  d47 AS (DELETE FROM clockgrove.effect_approvals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d48 AS (DELETE FROM clockgrove.effect_attempts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d49 AS (DELETE FROM clockgrove.effect_intents WHERE tenant_id = t AND world_id = ANY (doomed)),
  d50 AS (DELETE FROM clockgrove.effect_resolutions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d51 AS (DELETE FROM clockgrove.embedding_routes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d52 AS (DELETE FROM clockgrove.embedding_sweeps WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_taken_back AS (DELETE FROM clockgrove.taken_back WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_taken_back_rows AS (DELETE FROM clockgrove.taken_back_rows WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_undo_images AS (DELETE FROM clockgrove.undo_images WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d_undo_lines AS (DELETE FROM clockgrove.undo_lines WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_undo_points AS (DELETE FROM clockgrove.undo_points WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_undo_requests AS (DELETE FROM clockgrove.undo_requests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d53 AS (DELETE FROM clockgrove.event_dispatches WHERE tenant_id = t AND world_id = ANY (doomed)),
  d54 AS (DELETE FROM clockgrove.journal_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d55 AS (DELETE FROM clockgrove.feature_model_calls WHERE tenant_id = t AND world_id = ANY (doomed)),
  d56 AS (DELETE FROM clockgrove.field_guide_operations WHERE tenant_id = t AND proposal_artifact_id IN (SELECT artifact_id FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed))),
  d_fork_points AS (DELETE FROM clockgrove.fork_points WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_fork_rows AS (DELETE FROM clockgrove.fork_row_changes WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d_fork_decay AS (DELETE FROM clockgrove.fork_relationship_decay WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d57 AS (DELETE FROM clockgrove.fork_manifests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d58 AS (DELETE FROM clockgrove.graph_claims WHERE tenant_id = t AND world_id = ANY (doomed)),
  d59 AS (DELETE FROM clockgrove.graph_edges WHERE tenant_id = t AND world_id = ANY (doomed)),
  d60 AS (DELETE FROM clockgrove.graph_evidence WHERE tenant_id = t AND world_id = ANY (doomed)),
  d61 AS (DELETE FROM clockgrove.graph_nodes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d62 AS (DELETE FROM clockgrove.graph_proposal_decisions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d63 AS (DELETE FROM clockgrove.graph_proposals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d64 AS (DELETE FROM clockgrove.graph_provider_refusals WHERE tenant_id = t AND request_id IN (SELECT request_id FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed))),
  d_player_attempt_words AS (DELETE FROM clockgrove.player_attempt_words WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_player_history AS (DELETE FROM clockgrove.player_history WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_hint_requests AS (DELETE FROM clockgrove.hint_requests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_hint_rulings AS (DELETE FROM clockgrove.hint_rulings WHERE tenant_id = t AND town_id = ANY (doomed)),
  d65 AS (DELETE FROM clockgrove.ingestion_chunks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d66 AS (DELETE FROM clockgrove.ingestion_deletions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d67 AS (DELETE FROM clockgrove.ingestion_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d68 AS (DELETE FROM clockgrove.ingestion_reconcile_picks WHERE tenant_id = t AND request_id IN (SELECT request_id FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed))),
  d69 AS (DELETE FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d70 AS (DELETE FROM clockgrove.inspector_accesses WHERE tenant_id = t AND world_id = ANY (doomed)),
  d70_words AS (DELETE FROM clockgrove.living_report_words WHERE tenant_id = t AND world_id = ANY (doomed)),
  d70_reports AS (DELETE FROM clockgrove.living_reports WHERE tenant_id = t AND world_id = ANY (doomed)),
  d71 AS (DELETE FROM clockgrove.mcp_bindings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d72 AS (DELETE FROM clockgrove.mcp_installations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d73 AS (DELETE FROM clockgrove.mcp_read_admissions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d74 AS (DELETE FROM clockgrove.mcp_read_retry_refusals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d75 AS (DELETE FROM clockgrove.mcp_read_switches WHERE tenant_id = t AND world_id = ANY (doomed)),
  d76 AS (DELETE FROM clockgrove.mcp_read_turn_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d77 AS (DELETE FROM clockgrove.media_deletions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d78 AS (DELETE FROM clockgrove.media_consents WHERE tenant_id = t AND world_id = ANY (doomed)),
  d79_gone AS (DELETE FROM clockgrove.media_gone WHERE tenant_id = t AND world_id = ANY (doomed)),
  d79 AS (DELETE FROM clockgrove.media_items WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80 AS (DELETE FROM clockgrove.media_uploads WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_addresses AS (DELETE FROM clockgrove.member_news_addresses WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_news AS (DELETE FROM clockgrove.member_news WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_places AS (DELETE FROM clockgrove.member_news_places WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_signals AS (DELETE FROM clockgrove.member_news_signals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d81 AS (DELETE FROM clockgrove.media_forgettings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d82 AS (DELETE FROM clockgrove.media_forgotten_runs WHERE tenant_id = t AND world_id = ANY (doomed)),
  game_writings AS (DELETE FROM clockgrove.game_writings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d82_writings AS (DELETE FROM clockgrove.media_writings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d83 AS (DELETE FROM clockgrove.member_feed_cursors WHERE tenant_id = t AND world_id = ANY (doomed)),
  d84 AS (DELETE FROM clockgrove.model_breaker_transitions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d85 AS (DELETE FROM clockgrove.model_calls WHERE tenant_id = t AND world_id = ANY (doomed)),
  d86 AS (DELETE FROM clockgrove.model_delivery_heads WHERE tenant_id = t AND world_id = ANY (doomed)),
  d87 AS (DELETE FROM clockgrove.moderation_case_audit WHERE tenant_id = t AND world_id = ANY (doomed)),
  d88 AS (DELETE FROM clockgrove.moderation_case_evidence WHERE tenant_id = t AND world_id = ANY (doomed)),
  d89 AS (DELETE FROM clockgrove.moderation_case_grants WHERE tenant_id = t AND world_id = ANY (doomed)),
  d90 AS (DELETE FROM clockgrove.moderation_case_keys WHERE tenant_id = t AND world_id = ANY (doomed)),
  d91 AS (DELETE FROM clockgrove.moderation_case_widenings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d92 AS (DELETE FROM clockgrove.moderation_cases WHERE tenant_id = t AND world_id = ANY (doomed)),
  d93 AS (DELETE FROM clockgrove.moderation_eval_label_settings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d94 AS (DELETE FROM clockgrove.moderation_eval_labels WHERE tenant_id = t AND world_id = ANY (doomed)),
  d95 AS (DELETE FROM clockgrove.moderation_legal_holds WHERE tenant_id = t AND world_id = ANY (doomed)),
  d96 AS (DELETE FROM clockgrove.moderation_shadow WHERE tenant_id = t AND world_id = ANY (doomed)),
  d97 AS (DELETE FROM clockgrove.offer_presentations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d97_owners AS (DELETE FROM clockgrove.owner_placements WHERE tenant_id = t AND world_id = ANY (doomed)),
  d98 AS (DELETE FROM clockgrove.partition_cognition WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d99 AS (DELETE FROM clockgrove.partition_schedules WHERE tenant_id = t AND world_id = ANY (doomed)),
  d100 AS (DELETE FROM clockgrove.partition_state_rows WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d101 AS (DELETE FROM clockgrove.partition_states WHERE tenant_id = t AND world_id = ANY (doomed)),
  d102 AS (DELETE FROM clockgrove.perception_cursors WHERE tenant_id = t AND world_id = ANY (doomed)),
  d103 AS (DELETE FROM clockgrove.pilot_turn_budgets WHERE tenant_id = t AND session_id IN (SELECT session_id FROM clockgrove.conversation_sessions WHERE tenant_id = t AND world_id = ANY (doomed))),
  d104 AS (DELETE FROM clockgrove.pilot_world_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d105 AS (DELETE FROM clockgrove.preview_activity_receipts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d106 AS (DELETE FROM clockgrove.preview_installation_denials WHERE tenant_id = t AND world_id = ANY (doomed)),
  d107 AS (DELETE FROM clockgrove.preview_model_binding_denials WHERE tenant_id = t AND world_id = ANY (doomed)),
  d108 AS (DELETE FROM clockgrove.principal_sanction_journal WHERE tenant_id = t AND world_id = ANY (doomed)),
  d109 AS (DELETE FROM clockgrove.principal_sanction_statements WHERE tenant_id = t AND world_id = ANY (doomed)),
  d110 AS (DELETE FROM clockgrove.principal_sanctions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d111 AS (DELETE FROM clockgrove.promotions WHERE tenant_id = t AND authority_decision_id IN (SELECT authority_decision_id FROM clockgrove.authority_decisions WHERE tenant_id = t AND world_id = ANY (doomed))),
  d112 AS (DELETE FROM clockgrove.referee_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d113 AS (DELETE FROM clockgrove.rerun_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d114 AS (DELETE FROM clockgrove.retrieval_cache WHERE tenant_id = t AND world_id = ANY (doomed)),
  d115 AS (DELETE FROM clockgrove.rule_firings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d116 AS (DELETE FROM clockgrove.rule_pass_cursors WHERE tenant_id = t AND world_id = ANY (doomed)),
  d117 AS (DELETE FROM clockgrove.run_steps WHERE tenant_id = t AND run_id IN (SELECT run_id FROM clockgrove.agent_runs WHERE tenant_id = t AND world_id = ANY (doomed))),
  d118 AS (DELETE FROM clockgrove.runtime_operator_actions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d119 AS (DELETE FROM clockgrove.snapshot_cognition WHERE tenant_id = t AND snapshot_id IN (SELECT snapshot_id FROM clockgrove.snapshots WHERE tenant_id = t AND world_id = ANY (doomed))),
  d120 AS (DELETE FROM clockgrove.snapshots WHERE tenant_id = t AND world_id = ANY (doomed)),
  d121 AS (DELETE FROM clockgrove.streams WHERE tenant_id = t AND world_id = ANY (doomed)),
  d122 AS (DELETE FROM clockgrove.tenant_principals WHERE tenant_id = t AND system_world_id = ANY (doomed)),
  d123 AS (DELETE FROM clockgrove.timeline_partitions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d124 AS (DELETE FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed)),
  d124_choices AS (DELETE FROM clockgrove.turn_choices WHERE tenant_id = t AND world_id = ANY (doomed)),
  d125 AS (DELETE FROM clockgrove.turn_memory_selections WHERE tenant_id = t AND (session_id, message_id) IN (SELECT session_id, message_id FROM clockgrove.conversation_turn_fibers WHERE tenant_id = t AND world_id = ANY (doomed))),
  d126 AS (DELETE FROM clockgrove.usage_admission_hooks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d127 AS (DELETE FROM clockgrove.usage_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d128 AS (DELETE FROM clockgrove.usage_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d129 AS (DELETE FROM clockgrove.usage_reservations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d130 AS (DELETE FROM clockgrove.usage_tallies WHERE tenant_id = t AND world_id = ANY (doomed)),
  d131 AS (DELETE FROM clockgrove.usage_webhooks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d132 AS (DELETE FROM clockgrove.visitor_moderation_settings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d133 AS (DELETE FROM clockgrove.visitor_moderator_actions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d134 AS (DELETE FROM clockgrove.visitor_reviews WHERE tenant_id = t AND world_id = ANY (doomed)),
  d134_waiting AS (DELETE FROM clockgrove.waiting_acts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135 AS (DELETE FROM clockgrove.wake_triage WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_checks AS (DELETE FROM clockgrove.player_media_checks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_counters AS (DELETE FROM clockgrove.media_counters WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_counts AS (DELETE FROM clockgrove.player_media_counts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_media AS (DELETE FROM clockgrove.world_media WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_shelf_withdrawals AS (DELETE FROM clockgrove.media_shelf_withdrawals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_shelf AS (DELETE FROM clockgrove.media_shelf WHERE tenant_id = t AND world_id = ANY (doomed)),
  d136 AS (DELETE FROM clockgrove.world_memberships WHERE tenant_id = t AND world_id = ANY (doomed)),
  d137 AS (DELETE FROM clockgrove.world_modes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d138 AS (DELETE FROM clockgrove.world_offers WHERE tenant_id = t AND world_id = ANY (doomed)),
  d139 AS (DELETE FROM clockgrove_birth.birth_cognitive_seed_refs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d140 AS (DELETE FROM clockgrove_birth.birth_random_streams WHERE tenant_id = t AND world_id = ANY (doomed)),
  d141 AS (DELETE FROM clockgrove_birth.birth_schedules WHERE tenant_id = t AND world_id = ANY (doomed)),
  d142 AS (DELETE FROM clockgrove_birth.birth_space_state WHERE tenant_id = t AND world_id = ANY (doomed)),
  d143 AS (DELETE FROM clockgrove_birth.birth_state_sections WHERE tenant_id = t AND world_id = ANY (doomed)),
  owner_history AS (DELETE FROM clockgrove_birth.owner_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d144 AS (DELETE FROM clockgrove_birth.pack_installations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d145 AS (DELETE FROM clockgrove_birth.provisioning_cases WHERE tenant_id = t AND world_id = ANY (doomed)),
  d146 AS (DELETE FROM clockgrove_birth.world_birth_states WHERE tenant_id = t AND world_id = ANY (doomed)),
  guest_places AS (DELETE FROM clockgrove_management.guest_places WHERE tenant_id = t AND world_id = ANY (doomed)),
  d147 AS (DELETE FROM clockgrove_mcp.credentials WHERE tenant_id = t AND world_id = ANY (doomed)),
  d148 AS (DELETE FROM clockgrove_birth.world_invitations WHERE tenant_id = t AND world_id = ANY (doomed))
  DELETE FROM clockgrove.worlds WHERE tenant_id = t AND world_id = ANY (doomed);
END $$;
