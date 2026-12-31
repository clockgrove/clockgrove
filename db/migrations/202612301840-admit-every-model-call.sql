-- What a model call outside any conversation turn is for (`SpaceUsageAdmissionSource`): the one list.
CREATE FUNCTION clockgrove.is_space_usage_source(src text) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT coalesce(src IN ('personal_details', 'private_character', 'private_referee',
    'character_choice', 'background', 'embedding', 'media'), false)
$$;
REVOKE ALL ON FUNCTION clockgrove.is_space_usage_source(src text) FROM PUBLIC;

ALTER TABLE clockgrove.usage_reservations DROP CONSTRAINT usage_reservations_source_check;
ALTER TABLE clockgrove.usage_reservations ADD CONSTRAINT usage_reservations_source_check
  CHECK (source IN ('run_step', 'run_fallback', 'wake_triage', 'moderation_shadow', 'scene_reference', 'reply_judge') OR clockgrove.is_space_usage_source(source));

-- A job may ask for several calls at once, so both take how many.
DROP FUNCTION clockgrove.usage_budget_refusal(clockgrove.conversation_turn_fibers,text,text,text);
CREATE FUNCTION clockgrove.usage_budget_refusal(f clockgrove.conversation_turn_fibers, sp text, cat text, src text, wanted integer DEFAULT 1) RETURNS text
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  t text := f.tenant_id;
  sess text := f.session_id;
  b record;
  y clockgrove.usage_tallies%ROWTYPE;
  used bigint;
  unknown_at timestamptz;
  held bigint;
  subject text;
  why text;
  -- The town's limits hold for the town and every private world started from it, together.
  town record;
BEGIN
  SELECT * INTO town FROM clockgrove.governing_scope(t, f.world_id, f.timeline_id);
  FOR b IN
    SELECT u.scope, u.quantity, u.period, u.max_quantity, u.acknowledged_at
      FROM clockgrove.usage_budgets u
     WHERE u.tenant_id = t AND u.world_id = town.world_id AND u.timeline_id = town.timeline_id
       AND u.space_id = sp AND u.category = cat AND u.max_quantity IS NOT NULL
       -- A call outside any session (sess NULL) is not held to a session's budget.
       AND (u.scope <> 'session' OR sess IS NOT NULL)
       -- The world's own calls are no player's.
       AND (u.scope <> 'player' OR f.principal_id IS DISTINCT FROM 'system:world:' || f.world_id)
     ORDER BY u.scope, u.quantity, u.period
  LOOP
    subject := CASE b.scope WHEN 'world' THEN '' WHEN 'player' THEN f.principal_id ELSE sess END;
    used := 0;
    unknown_at := NULL;
    SELECT * INTO y FROM clockgrove.usage_tallies x
     WHERE x.tenant_id = t AND x.world_id = town.world_id AND x.scope = b.scope
       AND x.subject_id = subject AND x.category = cat AND x.period = b.period
       AND x.period_start = CASE b.period WHEN 'day'
         THEN (statement_timestamp() AT TIME ZONE 'UTC')::date ELSE DATE '1970-01-01' END;
    IF FOUND THEN
      used := CASE b.quantity WHEN 'calls' THEN y.calls WHEN 'inputTokens' THEN y.input_tokens
        ELSE y.output_tokens END;
      unknown_at := CASE b.quantity WHEN 'calls' THEN y.calls_unknown_at
        WHEN 'inputTokens' THEN y.input_tokens_unknown_at ELSE y.output_tokens_unknown_at END;
    END IF;
    IF unknown_at > b.acknowledged_at THEN
      why := 'usage_budget_unknown';
      EXIT;
    END IF;
    held := 0;
    IF b.quantity = 'calls' THEN
      -- A new admission replaces its own source's hold, but each fallback route adds to its step's.
      SELECT coalesce(sum(v.calls), 0) INTO held FROM clockgrove.usage_reservations v
       WHERE v.tenant_id = t AND clockgrove.governing_world(t, v.world_id) = town.world_id AND v.category = cat
         AND v.expires_at > statement_timestamp()
         AND (src = 'run_fallback' OR NOT (v.session_id IS NOT DISTINCT FROM sess AND v.source = src))
         AND CASE b.scope WHEN 'world' THEN true
           WHEN 'player' THEN v.principal_id = f.principal_id ELSE v.session_id = sess END;
    END IF;
    IF used + held + (CASE b.quantity WHEN 'calls' THEN wanted ELSE 1 END) > b.max_quantity THEN why := 'usage_budget_exhausted'; EXIT; END IF;
  END LOOP;
  RETURN why;
END $$;

-- How many of the `most` model calls a job may make its budgets have room for, halving down to `fewest`.
CREATE FUNCTION clockgrove.usage_calls_granted(f clockgrove.conversation_turn_fibers, sp text, src text, fewest integer, most integer) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  granted integer := most;
BEGIN
  WHILE granted > fewest
    AND clockgrove.usage_budget_refusal(f, sp, 'model_call', src, granted) = 'usage_budget_exhausted' LOOP
    granted := greatest(fewest, granted / 2);
  END LOOP;
  RETURN granted;
END $$;
REVOKE ALL ON FUNCTION clockgrove.usage_calls_granted(clockgrove.conversation_turn_fibers,text,text,integer,integer) FROM PUBLIC;

DROP FUNCTION clockgrove.admit_space_usage(text,text,text,text,text,text);
-- One job that makes several calls is admitted once for them all: for `most` of them, or as many, no
-- fewer than `fewest`, as the budgets leave room for. `calls` says how many it may make.
CREATE FUNCTION clockgrove.admit_space_usage(t text, w text, tl text, sp text, src text, call text, fewest integer DEFAULT 1, most integer DEFAULT 1) RETURNS TABLE(decision text, cause text, hook_id text, hook_url text, principal_id text, persona_id text, calls integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
#variable_conflict use_column
DECLARE
  caller text := clockgrove.runtime_principal_id();
  pers text;
  why text := NULL;
  hook clockgrove.usage_admission_hooks%ROWTYPE;
  qualified boolean;
  md text;
  granted integer := most;
BEGIN
  IF NOT clockgrove.is_space_usage_source(src) OR coalesce(call, '') = ''
     OR fewest IS NULL OR most IS NULL OR fewest < 1 OR most < fewest
     OR NOT clockgrove.has_runtime_context(t)
     OR NOT EXISTS (SELECT 1 FROM clockgrove.timelines x WHERE x.tenant_id = t
       AND x.world_id = w AND x.timeline_id = tl AND x.kind = 'live') THEN
    RAISE EXCEPTION 'usage admission refused' USING ERRCODE = '42501';
  END IF;
  -- The world's system principal asks for the world's own calls and its private games' guests, who
  -- are no members; it has no persona.
  IF caller IS DISTINCT FROM 'system:world:' || w THEN
    SELECT m.persona_id INTO pers FROM clockgrove.world_memberships m
     WHERE m.tenant_id = t AND m.world_id = w AND m.timeline_id = tl AND m.space_id = sp
       AND m.principal_id = caller AND clockgrove.membership_in_force(m);
    IF NOT FOUND THEN
      RAISE EXCEPTION 'usage admission refused' USING ERRCODE = '42501';
    END IF;
  END IF;
  PERFORM clockgrove.usage_admission_lock(t, w);
  -- Each call reserves under its own key, so an abandoned one is never replaced: every admission
  -- sweeps up to 32 of the world's expired ones, more than the one row it adds.
  DELETE FROM clockgrove.usage_reservations r
   WHERE r.ctid = ANY (ARRAY(SELECT v.ctid FROM clockgrove.usage_reservations v
     WHERE v.tenant_id = t AND v.world_id = w AND v.category = 'model_call'
       AND clockgrove.is_space_usage_source(v.source) AND v.expires_at <= statement_timestamp() LIMIT 32));
  SELECT m.mode INTO md FROM clockgrove.world_mode(t, w, tl, sp) m;
  IF md IN ('restricted', 'paused') THEN why := 'world_mode_' || md; END IF;
  IF why IS NULL THEN
    -- No session: a NULL session_id leaves session-scope budgets out.
    granted := clockgrove.usage_calls_granted(jsonb_populate_record(
      NULL::clockgrove.conversation_turn_fibers, jsonb_build_object('tenant_id', t, 'world_id', w,
        'timeline_id', tl, 'principal_id', caller, 'session_id', NULL)), sp, src, fewest, most);
    why := clockgrove.usage_budget_refusal(jsonb_populate_record(
      NULL::clockgrove.conversation_turn_fibers, jsonb_build_object('tenant_id', t, 'world_id', w,
        'timeline_id', tl, 'principal_id', caller, 'session_id', NULL)), sp, 'model_call', src, granted);
  END IF;
  SELECT h.* INTO hook FROM clockgrove.usage_admission_hooks h
   WHERE h.tenant_id = t AND (h.world_id, h.timeline_id) =
       (SELECT g.world_id, g.timeline_id FROM clockgrove.governing_scope(t, w, tl) g)
     AND h.space_id = sp AND h.url IS NOT NULL;
  IF FOUND AND why IS NULL THEN
    qualified := EXISTS (
      SELECT 1 FROM clockgrove.world_memberships m
       WHERE m.tenant_id = hook.tenant_id AND m.world_id = hook.world_id
         AND m.timeline_id = hook.timeline_id AND m.space_id = hook.space_id
         AND m.principal_id = hook.principal_id AND clockgrove.membership_in_force(m)
         AND 'runtime:world-inspect' = ANY(m.grants)
         AND clockgrove.usage_webhook_authority(m.roles, m.grants, m.principal_id)
         AND m.privacy_ceiling->'allowedCategories' ? 'operator_evidence');
    IF NOT qualified THEN why := 'usage_admission_unavailable'; END IF;
  END IF;
  IF why IS NOT NULL THEN hook := NULL; END IF;
  IF why IS NULL THEN
    -- Held against the world and player budgets until settled, or for five minutes.
    INSERT INTO clockgrove.usage_reservations (tenant_id, session_id, category, source,
      world_id, timeline_id, space_id, principal_id, expires_at, calls)
    VALUES (t, src || ':' || call, 'model_call', src, w, tl, sp, caller,
      statement_timestamp() + interval '300 seconds', granted)
    ON CONFLICT (tenant_id, session_id, category, source) DO NOTHING;
  END IF;
  RETURN QUERY SELECT CASE WHEN why IS NULL THEN 'admitted' ELSE 'refused' END, why,
    hook.hook_id, hook.url, caller, pers, CASE WHEN why IS NULL THEN granted ELSE 0 END;
END $$;
REVOKE ALL ON FUNCTION clockgrove.usage_budget_refusal(clockgrove.conversation_turn_fibers,text,text,text,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION clockgrove.admit_space_usage(text,text,text,text,text,text,integer,integer) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.admit_space_usage(text,text,text,text,text,text,integer,integer) TO clockgrove_runtime;

CREATE OR REPLACE FUNCTION clockgrove.settle_space_usage(t text, w text, tl text, sp text, src text, call text, c bigint, i bigint, o bigint) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  caller text := clockgrove.runtime_principal_id();
  seen timestamptz := clock_timestamp();
BEGIN
  IF NOT clockgrove.is_space_usage_source(src) OR NOT clockgrove.has_runtime_context(t) THEN
    RAISE EXCEPTION 'usage settlement refused' USING ERRCODE = '42501';
  END IF;
  PERFORM clockgrove.usage_admission_lock(t, w);
  DELETE FROM clockgrove.usage_reservations r
   WHERE r.tenant_id = t AND r.session_id = src || ':' || call
     AND r.category = 'model_call' AND r.source = src AND r.world_id = w
     AND r.timeline_id = tl AND r.space_id = sp AND r.principal_id = caller;
  IF NOT FOUND OR c = 0 THEN RETURN; END IF;
  INSERT INTO clockgrove.usage_tallies AS u (tenant_id, world_id, scope, subject_id, category,
    period, period_start, calls, input_tokens, output_tokens, calls_unknown_at,
    input_tokens_unknown_at, output_tokens_unknown_at)
  SELECT t, clockgrove.governing_world(t, w), b.scope, CASE b.scope WHEN 'world' THEN '' ELSE caller END, 'model_call', b.period,
         CASE b.period WHEN 'day' THEN (statement_timestamp() AT TIME ZONE 'UTC')::date
           ELSE DATE '1970-01-01' END,
         coalesce(c, 0), coalesce(i, 0), coalesce(o, 0),
         CASE WHEN c IS NULL THEN seen END, CASE WHEN i IS NULL THEN seen END,
         CASE WHEN o IS NULL THEN seen END
    FROM (SELECT DISTINCT x.scope, x.period FROM clockgrove.usage_budgets x
           WHERE x.tenant_id = t AND x.world_id = clockgrove.governing_world(t, w) AND x.category = 'model_call'
             AND x.scope <> 'session'
             AND (x.scope <> 'player' OR caller IS DISTINCT FROM 'system:world:' || w)) b
  ON CONFLICT (tenant_id, world_id, scope, subject_id, category, period, period_start)
  DO UPDATE SET calls = u.calls + EXCLUDED.calls,
                input_tokens = u.input_tokens + EXCLUDED.input_tokens,
                output_tokens = u.output_tokens + EXCLUDED.output_tokens,
                calls_unknown_at = coalesce(EXCLUDED.calls_unknown_at, u.calls_unknown_at),
                input_tokens_unknown_at =
                  coalesce(EXCLUDED.input_tokens_unknown_at, u.input_tokens_unknown_at),
                output_tokens_unknown_at =
                  coalesce(EXCLUDED.output_tokens_unknown_at, u.output_tokens_unknown_at);
END $$;

CREATE OR REPLACE FUNCTION clockgrove.reserve_referee_model_call_result(
  t text,w text,tl text,p text,s text,membership text,persona text,charge bigint
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  budget clockgrove.referee_budgets%ROWTYPE;
  town text := clockgrove.governing_world(t,w);
BEGIN
  IF charge IS NULL OR charge NOT BETWEEN 1 AND 9007199254740991
    OR clockgrove.runtime_can_access(t,'public_scene') IS NOT TRUE
    OR clockgrove.visitor_authorized(t,w,tl,p,s,membership,persona) IS NOT TRUE THEN
    RETURN 'unavailable';
  END IF;
  -- A copy never spends the allowance, so its words are off rather than failing for now.
  IF NOT EXISTS (SELECT FROM clockgrove.timelines
      WHERE tenant_id=t AND world_id=w AND timeline_id=tl AND kind='live') THEN
    RETURN 'referee-off';
  END IF;
  SELECT * INTO budget FROM clockgrove.referee_budgets
    WHERE tenant_id=t AND world_id=town FOR UPDATE;
  IF NOT FOUND OR NOT budget.enabled THEN RETURN 'referee-off'; END IF;
  IF charge>budget.limit_microusd-budget.spent_microusd THEN RETURN 'referee-budget'; END IF;
  UPDATE clockgrove.referee_budgets SET spent_microusd=spent_microusd+charge
    WHERE tenant_id=t AND world_id=town;
  RETURN 'admitted';
END $$;

CREATE OR REPLACE FUNCTION clockgrove.record_hint(t text,w text,tl text,p text,s text,m text,v text,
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
    IF decision IN ('failed','invalid','referee-budget') OR decision ~ '^(usage_|world_mode_)' THEN
      DELETE FROM clockgrove.hint_rulings
        WHERE (tenant_id,town_id,principal_id,screen,claim)=
          (t,clockgrove.governing_world(t,w),who,key_hash,ticket) AND ruling IS NULL;
    ELSE
      UPDATE clockgrove.hint_rulings SET ruling=decision
        WHERE (tenant_id,town_id,principal_id,screen,claim)=
          (t,clockgrove.governing_world(t,w),who,key_hash,ticket) AND ruling IS NULL;
    END IF;
    IF NOT FOUND THEN RAISE EXCEPTION 'missing hint claim'; END IF;
  END IF;
  INSERT INTO clockgrove.hint_requests
    (tenant_id,world_id,timeline_id,principal_id,persona_id,game_id,level,words,cost,outcome,ruling,progress)
    VALUES (t,w,tl,who,v,game,strength,reply,price,result,decision,step);
END $$;

CREATE OR REPLACE FUNCTION clockgrove.visitor_denial_known(p_denial text) RETURNS boolean
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
  SELECT p_denial = ANY (ARRAY['entry-denied','not-joined','policy-denied','not-yours','unavailable',
    'referee-off','referee-budget','referee-paused','referee-unavailable','anchored','space-only',
    'invalid-input','invalid-crossing','wrong-placement','not-held','inaccessible','full','gift-refused','absent','group','unknown-target',
    'unknown-use','same-object','tool-unreachable','target-unreachable','tool-unsupported','target-unsupported',
    'missing-physics','unusable','already-opened','too-dark','not-light','state-condition',
    'not-media','unplayable','no-player',
    'too-much','does-not-fit','too-laden','too-wide','no-footing','too-heavy-for-way','out-of-reach','unsteady',
    'know-how','tired','not-known','already-known','nothing-to-learn','same-person','not-present','not-asked',
    'already-asked','enough-asked','one-is-enough','already-lifting','not-ready','not-together'])
$$;

CREATE OR REPLACE FUNCTION clockgrove.cognitive_embedding_input(item jsonb,route_alias text,route_version text)
 RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
 SELECT jsonb_build_object('content',i.content,'sourceSpan',
   CASE WHEN i.source_kind='source' THEN (SELECT jsonb_strip_nulls(jsonb_build_object(
     'byteStart',c.byte_start,'byteEnd',c.byte_end,'page',c.page,'startMs',c.start_ms,'endMs',c.end_ms))
     FROM clockgrove.ingestion_chunks c WHERE c.tenant_id=i.tenant_id AND c.world_id=i.world_id
       AND c.timeline_id=i.timeline_id AND c.request_id=i.source_id AND c.ordinal=i.chunk_ordinal)
   ELSE jsonb_build_object('sourceKind',i.source_kind,'sourceId',i.source_id,'revision',i.revision,
     'chunkOrdinal',coalesce(i.chunk_ordinal,0),'byteStart',0,'byteEnd',i.byte_length) END,
  -- Whose budgets the call spends: where the source was sent or the memory happened, else the
  -- world's first space, which spends the same world's budgets.
  'spaceId',(SELECT s.space_id FROM clockgrove.streams s
    WHERE s.tenant_id=i.tenant_id AND s.world_id=i.world_id AND s.timeline_id=i.timeline_id
    ORDER BY s.space_id=coalesce(
      (SELECT q.space_id FROM clockgrove.ingestion_requests q WHERE i.source_kind='source'
        AND q.tenant_id=i.tenant_id AND q.request_id=i.source_id),
      (SELECT m.payload #>> '{place,spaceId}' FROM clockgrove.cognitive_events m
        WHERE m.tenant_id=i.tenant_id AND m.event_id=i.event_id),'') DESC, s.space_id LIMIT 1))
 FROM clockgrove.cognitive_search i
 WHERE clockgrove.runtime_can_access(item->>'tenantId',i.privacy_class)
   AND clockgrove.runtime_principal_id()='system:world:'||(item->>'worldId')
   AND i.tenant_id=item->>'tenantId' AND i.world_id=item->>'worldId'
   AND i.timeline_id=item->>'timelineId' AND i.source_kind=item->>'sourceKind'
   AND i.source_id=item->>'sourceId' AND i.revision=(item->>'revision')::integer
   AND coalesce(i.chunk_ordinal,0)=(item->>'chunkOrdinal')::integer
   AND i.source_hash=item->>'sourceHash'
   AND NOT EXISTS (SELECT 1 FROM clockgrove.cognitive_embeddings e
     WHERE e.tenant_id=i.tenant_id AND e.world_id=i.world_id AND e.timeline_id=i.timeline_id
       AND e.source_kind=i.source_kind AND e.source_id=i.source_id AND e.revision=i.revision
       AND e.chunk_ordinal=coalesce(i.chunk_ordinal,0) AND e.source_hash=i.source_hash
       AND e.alias=route_alias AND e.version=route_version)
$$;
