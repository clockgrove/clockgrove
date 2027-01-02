-- The UUID is generated here, never taken from the request. It names both the
-- intake and its possible clean object. Checked words live on the player's item.
CREATE TABLE clockgrove.player_media_checks (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  job uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sender text NOT NULL CHECK (sender <> ''),
  kind text NOT NULL CHECK (kind IN ('photo','sound')),
  mode text NOT NULL CHECK (mode IN ('open','invited')),
  budget_world text NOT NULL,
  ceiling bigint NOT NULL CHECK (ceiling BETWEEN 1 AND 9007199254740991),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','file','words','refused')),
  -- Fixed factory refusal categories keep counters bounded and content-free.
  category text CHECK (category IN ('too-large','unsupported-type','photos-off',
    'not-accepted','sexual-content','bank-card','id-document','personal-text','child','words',
    'no-words','violence','hate','bad-language','edited','check-failed','timeout','budget','busy','matched')),
  appeal text CHECK (appeal IN ('open','upheld','overturned')),
  appealed_at timestamptz,
  -- Same deadline as begin_world_media, including startup and settlement.
  expires_at timestamptz DEFAULT clock_timestamp() + interval '5 minutes',
  writing_until timestamptz,
  CHECK ((state='refused') = (category IS NOT NULL)),
  CHECK (appeal IS NULL OR state='refused'),
  CHECK ((appeal IS NULL) = (appealed_at IS NULL)),
  FOREIGN KEY (tenant_id,world_id) REFERENCES clockgrove.worlds
);
ALTER TABLE clockgrove.player_media_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.player_media_checks FORCE ROW LEVEL SECURITY;
CREATE INDEX player_media_world ON clockgrove.player_media_checks (tenant_id,world_id);
CREATE INDEX player_media_due ON clockgrove.player_media_checks (expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX player_media_appeals ON clockgrove.player_media_checks (tenant_id,world_id,appealed_at)
  WHERE appeal IS NOT NULL;

CREATE TABLE clockgrove.player_media_counts (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  outcome text NOT NULL,
  total bigint NOT NULL,
  PRIMARY KEY (tenant_id,world_id,outcome),
  FOREIGN KEY (tenant_id,world_id) REFERENCES clockgrove.worlds
);
ALTER TABLE clockgrove.player_media_counts ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.player_media_counts FORCE ROW LEVEL SECURITY;

-- Survives world retirement. No sender, file, words or storage credentials.
CREATE TABLE clockgrove.player_media_removals (
  tenant_id text NOT NULL,
  digest text NOT NULL,
  job uuid PRIMARY KEY,
  next_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  attempts bigint NOT NULL DEFAULT 0
);
ALTER TABLE clockgrove.player_media_removals ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.player_media_removals FORCE ROW LEVEL SECURITY;
CREATE INDEX player_media_retry ON clockgrove.player_media_removals (next_at);
CREATE INDEX player_media_backlog ON clockgrove.player_media_removals (tenant_id,digest);

CREATE FUNCTION clockgrove.require_media_account(t text,w text) RETURNS void
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.runtime_can_access(t,'operator_evidence') IS NOT TRUE
     OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w THEN
    RAISE EXCEPTION 'world media refused' USING ERRCODE='42501';
  END IF;
END $$;
REVOKE ALL ON FUNCTION clockgrove.require_media_account(text,text) FROM PUBLIC;

CREATE FUNCTION clockgrove.begin_player_media(t text,w text,player text,medium text,policy text,
  allowance bigint,reserve bigint) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE town text := clockgrove.governing_world(t,w); id uuid;
BEGIN
  PERFORM clockgrove.require_media_account(t,w);
  IF clockgrove.world_is_ready(t,w) IS NOT TRUE THEN RETURN NULL; END IF;
  -- Serialize with pictures and sound, including in worlds governed by a town.
  INSERT INTO clockgrove.rerun_budgets(tenant_id,world_id,purpose,limit_microusd)
    VALUES(t,town,'media',allowance)
    ON CONFLICT (tenant_id,world_id,purpose) DO UPDATE SET limit_microusd=excluded.limit_microusd;
  UPDATE clockgrove.rerun_budgets SET charged_microusd=charged_microusd+reserve
    WHERE tenant_id=t AND world_id=town AND purpose='media'
      AND reserve>0 AND reserve<=limit_microusd-charged_microusd;
  IF NOT FOUND THEN RETURN NULL; END IF;
  INSERT INTO clockgrove.player_media_checks(tenant_id,world_id,sender,kind,mode,budget_world,ceiling)
    VALUES(t,w,player,medium,policy,town,reserve) RETURNING job INTO id;
  INSERT INTO clockgrove.player_media_counts VALUES(t,w,'held',1)
    ON CONFLICT (tenant_id,world_id,outcome) DO UPDATE SET total=player_media_counts.total+1;
  RETURN id;
END $$;

-- A put can outlive both the check and its world. Transfer the writer's
-- lease to the removal queue on deletion. A lost reply or worker leaves
-- cleanup due after one ordinary removal retry interval.
CREATE FUNCTION clockgrove.player_media_write(t text,w text,id uuid,player text,action text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE deadline timestamptz;
BEGIN
  PERFORM clockgrove.require_media_account(t,w);
  IF action NOT IN ('start','renew','stored') OR action IS NULL THEN RETURN false; END IF;
  IF action <> 'stored' THEN deadline := clock_timestamp()+interval '5 minutes'; END IF;
  UPDATE clockgrove.player_media_checks SET writing_until=deadline
    WHERE tenant_id=t AND world_id=w AND job=id AND sender=player AND state='pending'
      AND CASE WHEN action='start' THEN writing_until IS NULL AND expires_at>clock_timestamp()
               ELSE writing_until IS NOT NULL END;
  IF FOUND THEN RETURN true; END IF;
  IF action <> 'start' THEN
    UPDATE clockgrove.player_media_removals SET next_at=coalesce(deadline,clock_timestamp())
      WHERE tenant_id=t AND digest=clockgrove.media_world_digest(t,w) AND job=id AND attempts=0;
  END IF;
  RETURN false;
END $$;
REVOKE ALL ON FUNCTION clockgrove.player_media_write(text,text,uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.player_media_write(text,text,uuid,text,text) TO clockgrove_runtime;

-- Lock just this intake before attaching the clean object. The caller commits
-- finish and the player's record together. A rollback leaves a pending job.
CREATE FUNCTION clockgrove.lock_player_media(t text,w text,id uuid,player text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  PERFORM clockgrove.require_media_account(t,w);
  PERFORM FROM clockgrove.player_media_checks WHERE tenant_id=t AND world_id=w AND job=id
    AND sender=player AND state='pending' AND expires_at>clock_timestamp() FOR UPDATE;
  RETURN FOUND;
END $$;

CREATE FUNCTION clockgrove.finish_player_media(t text,w text,id uuid,player text,cost bigint,
  result text,reason text,appealable boolean) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE held bigint; town text;
BEGIN
  PERFORM clockgrove.require_media_account(t,w);
  IF result NOT IN ('file','words','refused') THEN RETURN false; END IF;
  UPDATE clockgrove.player_media_checks SET state=result,category=reason,
    expires_at=CASE WHEN result='refused' THEN clock_timestamp()+interval '30 days' END
    WHERE tenant_id=t AND world_id=w AND job=id AND sender=player AND state='pending'
      AND expires_at>clock_timestamp()
    RETURNING ceiling,budget_world INTO held,town;
  IF NOT FOUND THEN RETURN false; END IF;
  IF cost BETWEEN 0 AND held THEN
    UPDATE clockgrove.rerun_budgets SET charged_microusd=charged_microusd-(held-cost)
      WHERE tenant_id=t AND world_id=town AND purpose='media';
  END IF;
  INSERT INTO clockgrove.player_media_counts VALUES(t,w,coalesce(reason,'passed'),1)
    ON CONFLICT (tenant_id,world_id,outcome) DO UPDATE SET total=player_media_counts.total+1;
  IF result='refused' AND (appealable IS NOT TRUE OR reason IN ('matched','budget')) THEN
    DELETE FROM clockgrove.player_media_checks WHERE job=id;
  END IF;
  RETURN true;
END $$;

CREATE FUNCTION clockgrove.drop_player_media(t text,w text,id uuid,player text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  PERFORM clockgrove.require_media_account(t,w);
  DELETE FROM clockgrove.player_media_checks WHERE tenant_id=t AND world_id=w
    AND job=id AND sender=player AND state IN ('file','words');
  RETURN FOUND;
END $$;

CREATE FUNCTION clockgrove.queue_player_media_removal() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  INSERT INTO clockgrove.player_media_removals(tenant_id,digest,job,next_at)
    VALUES(OLD.tenant_id,clockgrove.media_world_digest(OLD.tenant_id,OLD.world_id),OLD.job,
      coalesce(OLD.writing_until,statement_timestamp()));
  RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION clockgrove.queue_player_media_removal() FROM PUBLIC;
CREATE TRIGGER player_media_removal AFTER DELETE ON clockgrove.player_media_checks
  FOR EACH ROW WHEN (OLD.state IN ('pending','file')) EXECUTE FUNCTION clockgrove.queue_player_media_removal();

-- An unanswered check
-- keeps its full charge. Never hold a database lock while erasing an object.
CREATE FUNCTION clockgrove.claim_player_media_removals() RETURNS TABLE(id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE due_item record;
BEGIN
  -- Retire late turns on this same cron page even if no player returns.
  DELETE FROM clockgrove.turn_media WHERE ctid IN (
    SELECT ctid FROM clockgrove.turn_media WHERE expires_at<=statement_timestamp()
      ORDER BY expires_at LIMIT 20 FOR UPDATE SKIP LOCKED);
  -- Share the existing page size. A concurrent bring holds the item's shared lock.
  -- Unclaimed items never entered the journal. Retire the check directly
  -- without ending undo for unrelated play or accumulating erased markers.
  FOR due_item IN
    SELECT tenant_id,world_id,item_id,principal_id FROM clockgrove.media_items
      WHERE collect_by<=statement_timestamp() ORDER BY collect_by LIMIT 20 FOR UPDATE SKIP LOCKED
  LOOP
    CONTINUE WHEN NOT pg_try_advisory_xact_lock(hashtextextended(
      'media_items/' || due_item.tenant_id || '/' || due_item.world_id || '/' || due_item.item_id,1926));
    DELETE FROM clockgrove.media_items
      WHERE tenant_id=due_item.tenant_id AND world_id=due_item.world_id AND item_id=due_item.item_id;
    DELETE FROM clockgrove.player_media_checks
      WHERE tenant_id=due_item.tenant_id AND world_id=due_item.world_id AND job=due_item.item_id::uuid
        AND sender=due_item.principal_id AND state IN ('file','words');
    DELETE FROM clockgrove.media_uploads
      WHERE tenant_id=due_item.tenant_id AND world_id=due_item.world_id AND item_id=due_item.item_id;
  END LOOP;
  DELETE FROM clockgrove.player_media_checks WHERE job IN (
    SELECT job FROM clockgrove.player_media_checks WHERE expires_at<=statement_timestamp()
    ORDER BY expires_at LIMIT 20 FOR UPDATE SKIP LOCKED);
  RETURN QUERY WITH due AS (
    SELECT job FROM clockgrove.player_media_removals WHERE next_at<=statement_timestamp()
      ORDER BY next_at LIMIT 20 FOR UPDATE SKIP LOCKED
  )
  UPDATE clockgrove.player_media_removals r SET next_at=statement_timestamp()+interval '5 minutes',
    attempts=attempts+1 FROM due WHERE r.job=due.job RETURNING r.job;
END $$;

CREATE FUNCTION clockgrove.confirm_player_media_removal(id uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  DELETE FROM clockgrove.player_media_removals WHERE job=id AND attempts>0
$$;

CREATE FUNCTION clockgrove.player_media_appeal(t text,w text,id uuid,player text,submit boolean)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE answer text;
BEGIN
  PERFORM clockgrove.require_media_account(t,w);
  IF submit THEN
    -- Serialize trimming against other submissions. Preserve the existing
    -- 1,000 appeal review limit, retiring decided appeals first.
    PERFORM FROM clockgrove.player_media_counts WHERE tenant_id=t AND world_id=w AND outcome='held' FOR UPDATE;
    UPDATE clockgrove.player_media_checks SET appeal='open',appealed_at=clock_timestamp(),expires_at=NULL
      WHERE tenant_id=t AND world_id=w AND job=id AND sender=player AND state='refused'
        AND appeal IS NULL AND expires_at>clock_timestamp();
    IF FOUND THEN
      DELETE FROM clockgrove.player_media_checks WHERE job IN (
        SELECT job FROM clockgrove.player_media_checks WHERE tenant_id=t AND world_id=w AND appeal IS NOT NULL
          ORDER BY (appeal='open') DESC,appealed_at DESC,job OFFSET 1000);
    END IF;
  END IF;
  SELECT appeal INTO answer FROM clockgrove.player_media_checks
    WHERE tenant_id=t AND world_id=w AND job=id AND sender=player;
  RETURN answer;
END $$;

-- The worlds a media owner's credential covers: its own and the private worlds started from it.
CREATE FUNCTION clockgrove.media_account_worlds(t text,w text) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT array_append(ARRAY(SELECT k.world_id FROM clockgrove_birth.kept_worlds k
    WHERE k.tenant_id=t AND k.town_world_id=w), w)
$$;
REVOKE ALL ON FUNCTION clockgrove.media_account_worlds(text,text) FROM PUBLIC;

CREATE FUNCTION clockgrove.decide_player_media(t text,w text,id uuid,decision text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  PERFORM clockgrove.require_media_account(t,w);
  UPDATE clockgrove.player_media_checks SET appeal=decision
    WHERE tenant_id=t AND world_id=ANY(clockgrove.media_account_worlds(t,w)) AND job=id AND appeal='open' AND decision IN ('upheld','overturned');
  RETURN FOUND;
END $$;

CREATE FUNCTION clockgrove.player_media_report(t text,w text) RETURNS jsonb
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

REVOKE ALL ON FUNCTION
  clockgrove.begin_player_media(text,text,text,text,text,bigint,bigint),
  clockgrove.lock_player_media(text,text,uuid,text),
  clockgrove.finish_player_media(text,text,uuid,text,bigint,text,text,boolean),
  clockgrove.drop_player_media(text,text,uuid,text),
  clockgrove.claim_player_media_removals(),
  clockgrove.confirm_player_media_removal(uuid),
  clockgrove.player_media_appeal(text,text,uuid,text,boolean),
  clockgrove.decide_player_media(text,text,uuid,text),
  clockgrove.player_media_report(text,text)
FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  clockgrove.begin_player_media(text,text,text,text,text,bigint,bigint),
  clockgrove.lock_player_media(text,text,uuid,text),
  clockgrove.finish_player_media(text,text,uuid,text,bigint,text,text,boolean),
  clockgrove.drop_player_media(text,text,uuid,text),
  clockgrove.claim_player_media_removals(),
  clockgrove.confirm_player_media_removal(uuid),
  clockgrove.player_media_appeal(text,text,uuid,text,boolean),
  clockgrove.decide_player_media(text,text,uuid,text),
  clockgrove.player_media_report(text,text)
TO clockgrove_runtime;

-- Queue only an attached player item in a world the credential covers. The normal
-- withdrawal worker takes the item lock and forgets all derived material.
CREATE FUNCTION clockgrove.queue_player_media(t text,w text,id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  PERFORM clockgrove.require_media_account(t,w);
  INSERT INTO clockgrove.media_gone AS gone (tenant_id,world_id,item_id,principal_id,deletes_as)
    SELECT t,c.world_id,id::text,c.sender,'owner' FROM clockgrove.player_media_checks c
    JOIN clockgrove.media_items i ON (i.tenant_id,i.world_id,i.item_id,i.principal_id)=(t,c.world_id,id::text,c.sender)
    WHERE c.tenant_id=t AND c.world_id=ANY(clockgrove.media_account_worlds(t,w)) AND c.job=id AND c.state IN ('file','words') AND i.state<>'erased'
    ON CONFLICT (tenant_id,world_id,item_id) DO UPDATE SET next_at=least(gone.next_at,statement_timestamp());
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION clockgrove.queue_player_media(text,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.queue_player_media(text,text,uuid) TO clockgrove_runtime;

-- Both a withdrawal and a sender replacing an unplaced item with an
-- erased marker must leave a storage obligation in the same commit.
CREATE FUNCTION clockgrove.retire_player_media() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  DELETE FROM clockgrove.player_media_checks WHERE tenant_id=NEW.tenant_id AND world_id=NEW.world_id
    AND job=NEW.item_id::uuid AND sender=NEW.principal_id AND state IN ('file','words');
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION clockgrove.retire_player_media() FROM PUBLIC;
CREATE TRIGGER retire_player_media AFTER INSERT OR UPDATE OF state ON clockgrove.media_items
  FOR EACH ROW WHEN (NEW.state='erased') EXECUTE FUNCTION clockgrove.retire_player_media();
-- Recovery can run after either upload binding has been disabled.
CREATE FUNCTION clockgrove.player_media_attached(t text,w text,id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  PERFORM clockgrove.require_media_account(t,w);
  RETURN EXISTS (SELECT FROM clockgrove.player_media_checks WHERE tenant_id=t AND world_id=w
    AND job=id AND state IN ('file','words'));
END $$;
REVOKE ALL ON FUNCTION clockgrove.player_media_attached(text,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.player_media_attached(text,text,uuid) TO clockgrove_runtime;
