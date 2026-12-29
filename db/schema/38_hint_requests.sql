-- A kept world restarts under a fresh id. Only the opaque screen key and ruling
-- belong to its governing town. The town retains no candidate or knowledge list.
CREATE TABLE clockgrove.hint_rulings (
  tenant_id text NOT NULL,
  town_id text NOT NULL,
  principal_id text NOT NULL,
  persona_id text NOT NULL,
  screen text NOT NULL,
  claim uuid NOT NULL,
  ruling text,
  PRIMARY KEY (tenant_id,town_id,principal_id,persona_id,screen),
  FOREIGN KEY (tenant_id,town_id) REFERENCES clockgrove.worlds ON DELETE CASCADE
);
ALTER TABLE clockgrove.hint_rulings ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.hint_rulings FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.hint_requests (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  principal_id text NOT NULL,
  persona_id text NOT NULL,
  position bigint GENERATED ALWAYS AS IDENTITY,
  game_id text,
  level text CHECK (level IN ('nudge','pointer','answer')),
  words text NOT NULL,
  cost integer NOT NULL CHECK (cost >= 0),
  outcome text NOT NULL CHECK (outcome IN ('given','quoted','withheld','refused')),
  ruling text NOT NULL,
  progress jsonb,
  PRIMARY KEY (tenant_id,world_id,timeline_id,position),
  FOREIGN KEY (tenant_id,world_id,timeline_id) REFERENCES clockgrove.timelines(tenant_id,world_id,timeline_id) ON DELETE CASCADE
);
CREATE INDEX hint_player_page ON clockgrove.hint_requests
  (tenant_id,world_id,timeline_id,principal_id,persona_id,position);
CREATE INDEX hint_last_given ON clockgrove.hint_requests
  (tenant_id,world_id,timeline_id,principal_id,persona_id,game_id,position)
  WHERE progress IS NOT NULL;
ALTER TABLE clockgrove.hint_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.hint_requests FORCE ROW LEVEL SECURITY;

-- Claim and reserve together before dispatch. A crash after dispatch cannot
-- safely be retried. An unfinished claim therefore withholds.
CREATE FUNCTION clockgrove.claim_hint(t text,w text,tl text,p text,s text,m text,v text,
  key_hash text, ticket uuid, charge bigint)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  town text := clockgrove.governing_world(t,w);
  who text := clockgrove.runtime_principal_id();
  answer text;
BEGIN
  IF clockgrove.runtime_can_access(t,'public_scene') IS NOT TRUE
    OR clockgrove.visitor_authorized(t,w,tl,p,s,m,v) IS NOT TRUE THEN
    RAISE EXCEPTION 'hint refused' USING ERRCODE='42501';
  END IF;
  IF charge IS NOT NULL AND NOT EXISTS (SELECT FROM clockgrove.referee_budgets
    WHERE tenant_id=t AND world_id=town AND enabled) THEN RETURN 'referee-off'; END IF;
  INSERT INTO clockgrove.hint_rulings VALUES (t,town,who,v,key_hash,ticket,NULL)
    ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN
    SELECT ruling INTO answer FROM clockgrove.hint_rulings
      WHERE (tenant_id,town_id,principal_id,persona_id,screen)=(t,town,who,v,key_hash);
    RETURN coalesce(answer,'pending');
  END IF;
  IF charge IS NOT NULL THEN
    answer := clockgrove.reserve_referee_model_call_result(t,w,tl,p,s,m,v,charge);
    IF answer <> 'admitted' THEN
      DELETE FROM clockgrove.hint_rulings
        WHERE (tenant_id,town_id,principal_id,persona_id,screen)=(t,town,who,v,key_hash);
      RETURN answer;
    END IF;
  END IF;
  RETURN 'claimed';
END $$;

-- The owner history view never includes the player's pending step.
CREATE FUNCTION clockgrove.previous_hint(t text,w text,tl text,p text,s text,m text,v text,game text)
RETURNS TABLE (strength text, progress jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.runtime_can_access(t,'public_scene') IS NOT TRUE
    OR clockgrove.visitor_authorized(t,w,tl,p,s,m,v) IS NOT TRUE THEN
    RAISE EXCEPTION 'hint refused' USING ERRCODE='42501';
  END IF;
  RETURN QUERY SELECT r.level,r.progress FROM clockgrove.hint_requests r
    WHERE (r.tenant_id,r.world_id,r.timeline_id,r.principal_id,r.persona_id,r.game_id)=
      (t,w,tl,clockgrove.runtime_principal_id(),v,game) AND r.progress IS NOT NULL
    ORDER BY r.position DESC LIMIT 1;
END $$;

CREATE FUNCTION clockgrove.record_hint(t text,w text,tl text,p text,s text,m text,v text,
  game text, strength text, reply text, price integer, result text, decision text,
  key_hash text, ticket uuid, step jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  who text := clockgrove.runtime_principal_id();
BEGIN
  IF clockgrove.runtime_can_access(t,'public_scene') IS NOT TRUE
    OR clockgrove.visitor_authorized(t,w,tl,p,s,m,v) IS NOT TRUE THEN
    RAISE EXCEPTION 'hint refused' USING ERRCODE='42501';
  END IF;
  IF ticket IS NOT NULL THEN
    -- A failed call belongs in history but leaves no verdict to reuse.
    IF decision IN ('failed','invalid','referee-budget') THEN
      DELETE FROM clockgrove.hint_rulings
        WHERE (tenant_id,town_id,principal_id,persona_id,screen,claim)=
          (t,clockgrove.governing_world(t,w),who,v,key_hash,ticket) AND ruling IS NULL;
    ELSE
      UPDATE clockgrove.hint_rulings SET ruling=decision
        WHERE (tenant_id,town_id,principal_id,persona_id,screen,claim)=
          (t,clockgrove.governing_world(t,w),who,v,key_hash,ticket) AND ruling IS NULL;
    END IF;
    IF NOT FOUND THEN RAISE EXCEPTION 'missing hint claim'; END IF;
  END IF;
  INSERT INTO clockgrove.hint_requests
    (tenant_id,world_id,timeline_id,principal_id,persona_id,game_id,level,words,cost,outcome,ruling,progress)
    VALUES (t,w,tl,who,v,game,strength,reply,price,result,decision,step);
END $$;

CREATE FUNCTION clockgrove.hint_history(t text,w text,tl text,s text,m text,v text,prior bigint)
RETURNS TABLE ("position" text, "personaId" text, "gameId" text, level text, "text" text,
  cost integer, outcome text, ruling text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  who text := clockgrove.runtime_principal_id();
  see_all boolean;
BEGIN
  IF clockgrove.runtime_can_access(t,'public_scene') IS NOT TRUE OR NOT EXISTS (
    SELECT FROM clockgrove.timeline_partitions h WHERE (h.tenant_id,h.world_id,h.timeline_id,h.space_id)=(t,w,tl,s)
      AND clockgrove.visitor_authorized(t,w,tl,h.partition_id,s,m,v,NULL,NULL,'runtime:world-observe')
  ) THEN RAISE EXCEPTION 'hint history refused' USING ERRCODE='42501'; END IF;
  see_all := w=ANY(clockgrove.my_kept_worlds(t)) OR EXISTS (
    SELECT FROM clockgrove.world_memberships a
      WHERE (a.tenant_id,a.world_id,a.timeline_id,a.membership_id,a.principal_id,a.persona_id)=(t,w,tl,m,who,v)
        AND 'owner'=ANY(a.roles) AND clockgrove.membership_in_force(a));
  RETURN QUERY SELECT r.position::text,r.persona_id,r.game_id,r.level,r.words,r.cost,r.outcome,r.ruling
    FROM clockgrove.hint_requests r
    WHERE (r.tenant_id,r.world_id,r.timeline_id)=(t,w,tl)
      AND (see_all OR (r.principal_id,r.persona_id)=(who,v))
      AND (prior IS NULL OR r.position < prior)
    ORDER BY r.position DESC LIMIT 51; -- 50 replies plus one to detect an earlier page
END $$;

REVOKE ALL ON FUNCTION
  clockgrove.claim_hint(text,text,text,text,text,text,text,text,uuid,bigint),
  clockgrove.record_hint(text,text,text,text,text,text,text,text,text,text,integer,text,text,text,uuid,jsonb),
  clockgrove.previous_hint(text,text,text,text,text,text,text,text),
  clockgrove.hint_history(text,text,text,text,text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  clockgrove.claim_hint(text,text,text,text,text,text,text,text,uuid,bigint),
  clockgrove.record_hint(text,text,text,text,text,text,text,text,text,text,integer,text,text,text,uuid,jsonb),
  clockgrove.previous_hint(text,text,text,text,text,text,text,text),
  clockgrove.hint_history(text,text,text,text,text,text,bigint) TO clockgrove_runtime;
