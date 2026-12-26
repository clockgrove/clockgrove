-- Everything a character says carries how they know it (issue 1987).
SET check_function_bodies = false;

-- What the asked beliefs of the session's actor rest on, so a reply can say how it knows them (#1987).
-- Consolidation's own revisions are no evidence: each belief answers with the newest one below them that
-- its evidence made. Its ground is the episode that caused it, with the perception it formed from; what a
-- guess came from is in its payload, to be asked for in turn.
-- Gated by actor_memory_scope, and for a dead actor as actor_memory_recall is.
CREATE FUNCTION clockgrove.actor_memory_grounds(row_tenant_id text, row_session_id text, requested_belief_ids text[], requested_revisions integer[], historical boolean DEFAULT false) RETURNS TABLE(source_id text, revision integer, belief jsonb, grounds jsonb)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT DISTINCT ON (item.source_id, item.revision)
         item.source_id, item.revision, evidence.payload, rests_on.grounds
    FROM clockgrove.actor_memory_scope(row_tenant_id, row_session_id, historical) AS scope
    JOIN unnest(requested_belief_ids, requested_revisions) AS wanted (belief_id, revision) ON true
    JOIN clockgrove.cognitive_search AS item
      ON item.tenant_id = row_tenant_id AND item.world_id = scope.world_id
     AND item.timeline_id = scope.timeline_id AND item.actor_id = scope.actor_id
     AND item.actor_sequence <= scope.through_sequence
     AND item.source_kind = 'belief' AND item.source_id = wanted.belief_id AND item.revision = wanted.revision
    CROSS JOIN LATERAL (
      SELECT held.payload
        FROM clockgrove.actor_memory_scope(row_tenant_id, row_session_id, historical) AS lineage
        JOIN clockgrove.cognitive_events AS held
          ON held.tenant_id = row_tenant_id AND held.world_id = lineage.world_id
         AND held.timeline_id = lineage.timeline_id AND held.actor_id = lineage.actor_id
         AND held.actor_sequence <= lineage.through_sequence
         AND held.event_type = 'BeliefRevised' AND held.schema_version = 2
         AND held.payload ->> 'beliefId' = item.source_id
         AND (held.payload ->> 'revision')::integer <= item.revision
       WHERE held.payload -> 'provenance' ->> 'acquisition' <> 'consolidation'
       ORDER BY (held.payload ->> 'revision')::integer DESC
       LIMIT 1) AS evidence
    CROSS JOIN LATERAL (
      SELECT coalesce(jsonb_agg(jsonb_build_object('episode', e.payload, 'perception', p.payload)
               ORDER BY e.actor_sequence), '[]'::jsonb) AS grounds
        FROM clockgrove.actor_memory_scope(row_tenant_id, row_session_id, historical) AS lineage
        JOIN clockgrove.cognitive_events AS e
          ON e.tenant_id = row_tenant_id AND e.world_id = lineage.world_id
         AND e.timeline_id = lineage.timeline_id AND e.actor_id = lineage.actor_id
         AND e.actor_sequence <= lineage.through_sequence AND e.event_type = 'EpisodeRecorded'
        LEFT JOIN clockgrove.cognitive_events AS p
          ON p.tenant_id = e.tenant_id AND p.world_id = e.world_id
         AND p.timeline_id = e.timeline_id AND p.actor_id = e.actor_id AND p.event_type = 'PerceptionRecorded'
         AND p.event_id = e.payload -> 'perceptionIds' ->> 0
         AND p.payload ->> 'sourceEventId' = e.payload ->> 'sourceEventId'
       WHERE e.event_id = evidence.payload ->> 'episodeId') AS rests_on
   WHERE NOT historical OR clockgrove.runtime_can_access(row_tenant_id, 'private_cognition')
      OR NOT EXISTS (SELECT 1 FROM clockgrove.conversation_sessions AS session
        WHERE session.tenant_id = row_tenant_id AND session.session_id = row_session_id
          AND clockgrove.actor_is_dead(session.tenant_id, session.world_id, session.timeline_id, session.actor_id))
   ORDER BY item.source_id, item.revision, item.actor_sequence DESC
$$;

REVOKE ALL ON FUNCTION clockgrove.actor_memory_grounds(row_tenant_id text, row_session_id text, requested_belief_ids text[], requested_revisions integer[], historical boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.actor_memory_grounds(row_tenant_id text, row_session_id text, requested_belief_ids text[], requested_revisions integer[], historical boolean) TO clockgrove_runtime;

-- The reply whose claims and sources a turn read again, and may repeat, so that deleting what that reply
-- was said from takes the turn back too.
ALTER TABLE clockgrove.conversation_turn_fibers ADD COLUMN said_message_id text,
  ADD COLUMN spoken_sentences integer,
  ADD COLUMN spoken_claims integer[],
  ADD CONSTRAINT conversation_turn_fibers_spoken_sentences_check CHECK (spoken_sentences >= 0);
GRANT UPDATE(said_message_id, spoken_sentences, spoken_claims) ON TABLE clockgrove.conversation_turn_fibers TO clockgrove_runtime;

CREATE OR REPLACE FUNCTION clockgrove.runs_recalling(t text, w text, recalled text[]) RETURNS text[]
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  touched text[];
  more text[];
BEGIN
  SELECT coalesce(array_agg(DISTINCT m.run_id), '{}') INTO touched
    FROM clockgrove.context_manifests AS m CROSS JOIN LATERAL jsonb_array_elements(m.entries) AS entry
   WHERE m.tenant_id = t AND m.world_id = w AND entry ->> 'decision' = 'included'
     AND entry ->> 'source' IN ('episode', 'belief') AND entry ->> 'sourceId' = ANY (recalled);
  WHILE touched <> '{}' LOOP
    WITH carried AS (
      SELECT l.document, l.edition::text AS version FROM clockgrove.document_lines_of(t, touched) AS l
       WHERE l.told <> '{}'
    ), said AS (
      SELECT DISTINCT r.session_id, r.input_message_id || ':reply' AS message_id FROM clockgrove.agent_runs AS r
       WHERE r.tenant_id = t AND r.run_id = ANY (touched)
    ), read AS (
      SELECT m.run_id, m.session_id, entry ->> 'source' AS source, entry ->> 'sourceId' AS source_id,
             entry ->> 'version' AS version
        FROM clockgrove.context_manifests AS m CROSS JOIN LATERAL jsonb_array_elements(m.entries) AS entry
       WHERE m.tenant_id = t AND m.world_id = w AND NOT m.run_id = ANY (touched)
         AND entry ->> 'decision' = 'included' AND entry ->> 'source' IN ('document', 'message')
    )
    SELECT array_agg(DISTINCT found.run_id) INTO more FROM (
      SELECT read.run_id FROM read JOIN carried ON read.source = 'document'
         AND (read.source_id, read.version) = (carried.document, carried.version)
      UNION ALL SELECT read.run_id FROM read JOIN said ON read.source = 'message'
         AND (read.session_id, read.source_id) = (said.session_id, said.message_id)
      UNION ALL SELECT r.run_id FROM said JOIN clockgrove.conversation_turn_fibers AS turn
          ON turn.tenant_id = t AND (turn.session_id, turn.said_message_id) = (said.session_id, said.message_id)
        JOIN clockgrove.agent_runs AS r
          ON (r.tenant_id, r.session_id, r.input_message_id) = (turn.tenant_id, turn.session_id, turn.message_id)
       WHERE NOT r.run_id = ANY (touched)
      UNION ALL SELECT child.run_id FROM clockgrove.agent_runs AS child
       WHERE child.tenant_id = t AND child.parent_run_id = ANY (touched) AND NOT child.run_id = ANY (touched)
      UNION ALL SELECT again.run_id FROM clockgrove.agent_runs AS r JOIN clockgrove.agent_runs AS again
          ON (again.tenant_id, again.session_id, again.input_message_id) = (r.tenant_id, r.session_id, r.input_message_id)
       WHERE r.tenant_id = t AND r.run_id = ANY (touched) AND NOT again.run_id = ANY (touched)
    ) AS found;
    EXIT WHEN more IS NULL;
    touched := touched || more;
  END LOOP;
  RETURN touched;
END $$;

-- The verdicts on what a model phrased may quote what the turn recalled, so they are erased with it.
CREATE OR REPLACE FUNCTION clockgrove.scrub_run_media(t text, run text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH own AS (
    SELECT r.session_id, r.prompt_artifact_id, r.started_at FROM clockgrove.agent_runs AS r
     WHERE r.tenant_id = t AND r.run_id = run
  ), stored(artifact_id) AS (
    SELECT own.prompt_artifact_id FROM own
    UNION SELECT unnest(ARRAY[step.input_artifact_id, step.output_artifact_id]) FROM clockgrove.run_steps AS step
      WHERE step.tenant_id = t AND step.run_id = run
    UNION SELECT 'talk-call:' || encode(sha256(convert_to(call.call_id, 'UTF8')), 'hex')
      FROM clockgrove.model_calls AS call WHERE call.tenant_id = t AND call.run_id = run
    UNION SELECT call.artifact_id FROM clockgrove.decision_calls AS call
      WHERE call.tenant_id = t AND call.run_id = run
    UNION SELECT call.artifact_id FROM clockgrove.decision_call_recoveries AS call
      WHERE call.tenant_id = t AND call.run_id = run
    -- What a turn stored, whether or not a step or its fiber ever named it, names its run. One without
    -- a run in its name was stored from this run on, before the session's next.
    UNION SELECT kept.artifact_id FROM own JOIN clockgrove.artifact_references AS kept
        ON kept.tenant_id = t AND starts_with(kept.artifact_id, own.session_id || ':')
     CROSS JOIN LATERAL (SELECT substr(kept.artifact_id, length(own.session_id) + 2) AS name) AS rest
      WHERE rest.name ~ '^(proposal|command|research|research-prompt|reply|verdicts):'
        AND CASE WHEN rest.name ~ '^[a-z-]+:run-[0-9a-f-]{36}:' THEN starts_with(regexp_replace(rest.name, '^[a-z-]+:', ''), run || ':')
          ELSE kept.created_at >= own.started_at AND NOT EXISTS (SELECT 1 FROM clockgrove.agent_runs AS later
            WHERE later.tenant_id = t AND later.session_id = own.session_id
              AND later.started_at > own.started_at AND later.started_at <= kept.created_at) END
  ), needed(artifact_id) AS (
    SELECT message.content_artifact_id FROM own JOIN clockgrove.conversation_messages AS message
        ON message.tenant_id = t AND message.session_id = own.session_id
    UNION SELECT unnest(ARRAY[fiber.input_artifact_id, fiber.inbound_artifact_id] || CASE
        WHEN fiber.phase = 'committing' THEN ARRAY[fiber.reply_artifact_id, fiber.proposal_artifact_id] END)
      FROM own JOIN clockgrove.conversation_turn_fibers AS fiber
        ON fiber.tenant_id = t AND fiber.session_id = own.session_id
  )
  UPDATE clockgrove.artifact_references AS erased SET inline_content = NULL, erased_at = statement_timestamp()
   WHERE erased.tenant_id = t AND erased.erased_at IS NULL
     AND erased.artifact_id IN (SELECT stored.artifact_id FROM stored)
     AND NOT EXISTS (SELECT 1 FROM needed WHERE needed.artifact_id = erased.artifact_id)
$$;

-- A step's fallback route and the judge of its reply are admitted beside the step whose usage counts
-- them, each under its own reservation.
ALTER TABLE clockgrove.usage_reservations ADD COLUMN calls integer DEFAULT 1 NOT NULL,
  DROP CONSTRAINT usage_reservations_source_check,
  ADD CONSTRAINT usage_reservations_source_check CHECK ((source = ANY (ARRAY['run_step'::text, 'run_fallback'::text, 'wake_triage'::text, 'moderation_shadow'::text, 'scene_reference'::text, 'reply_judge'::text, 'personal_details'::text, 'private_character'::text, 'private_referee'::text])));

CREATE OR REPLACE FUNCTION clockgrove.usage_budget_refusal(f clockgrove.conversation_turn_fibers, sp text, cat text, src text) RETURNS text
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
    IF used + held + 1 > b.max_quantity THEN why := 'usage_budget_exhausted'; EXIT; END IF;
  END LOOP;
  RETURN why;
END $$;

CREATE OR REPLACE FUNCTION clockgrove.admit_usage(t text, sess text, msg text, cat text, res text, src text, preview_provider_withheld boolean DEFAULT false, audit_paired_provider boolean DEFAULT false) RETURNS TABLE(decision text, cause text, hook_id text, hook_url text, world_id text, timeline_id text, space_id text, principal_id text, persona_id text, actor_id text, run_id text, resource text, preview_model boolean, budget_snapshots jsonb)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
#variable_conflict use_column
DECLARE
  f clockgrove.conversation_turn_fibers%ROWTYPE;
  sp text;
  why text := NULL;
  hook clockgrove.usage_admission_hooks%ROWTYPE;
  qualified boolean;
  md text;
  reservation bigint;
BEGIN
  IF cat NOT IN ('model_call', 'tool_call')
     OR src NOT IN ('run_step', 'run_fallback', 'wake_triage', 'moderation_shadow', 'actor_reply_shadow',
       'scene_reference', 'reply_judge')
     OR (src <> 'run_step' AND cat <> 'model_call')
     OR NOT clockgrove.runtime_can_access(t, 'conversation')
     OR NOT clockgrove.runtime_conversation_participant(t, sess) THEN
    RAISE EXCEPTION 'usage admission refused' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO f FROM clockgrove.conversation_turn_fibers x
   WHERE x.tenant_id = t AND x.session_id = sess AND x.message_id = msg;
  IF NOT FOUND OR f.principal_id IS DISTINCT FROM clockgrove.runtime_principal_id() THEN
    RAISE EXCEPTION 'usage admission refused' USING ERRCODE = '42501';
  END IF;
  SELECT c.space_id INTO STRICT sp FROM clockgrove.conversation_sessions c
   WHERE c.tenant_id = t AND c.session_id = sess;
  -- Serialize the selector's admission with cancellation, including before the external hook.
  IF res='memory.selection' AND cat='model_call' AND src='run_step' THEN
    SELECT * INTO f FROM clockgrove.conversation_turn_fibers x
      WHERE x.tenant_id=t AND x.session_id=sess AND x.message_id=msg FOR UPDATE;
    IF NOT FOUND OR f.phase<>'accepted' OR f.memory_selection IS NULL
       OR f.memory_selection ?| ARRAY['selected','dispatched'] THEN
      RAISE EXCEPTION 'memory selection reservation required' USING ERRCODE='42501';
    END IF;
  END IF;
  IF res IS NULL AND cat = 'model_call' AND src IN ('run_step', 'run_fallback') THEN
    SELECT r.model INTO res FROM clockgrove.agent_runs r
     WHERE r.tenant_id = t AND r.run_id = f.run_id;
  END IF;
  IF f.preview_fixture_run_key IS NOT NULL THEN
    PERFORM clockgrove.require_paired_fixture(t,f.world_id,f.timeline_id,sess,f.actor_id,f.principal_id,f.preview_fixture_run_key);
    IF cat <> 'model_call' OR src <> 'run_step' OR res IS DISTINCT FROM 'scripted.paired-greeting-v1' THEN
      RAISE EXCEPTION 'paired turn admits only its declared fixture' USING ERRCODE='42501';
    END IF;
    SELECT * INTO STRICT f FROM clockgrove.conversation_turn_fibers x
      WHERE x.tenant_id=t AND x.session_id=sess AND x.message_id=msg FOR UPDATE;
    IF f.preview_fixture_admission IS NOT NULL THEN
      -- A retry reuses this reservation, subject to the current branch activity gate.
      IF NOT clockgrove.admit_preview_activity(t,f.world_id,f.timeline_id) THEN
        RETURN QUERY SELECT 'refused'::text,'branch_stopped'::text,NULL::text,NULL::text,f.world_id,
          f.timeline_id,sp,f.principal_id,f.persona_id,f.actor_id,f.run_id,res,true,NULL::jsonb;
        RETURN;
      END IF;
      RETURN QUERY SELECT CASE WHEN f.preview_fixture_admission='admitted' THEN 'admitted' ELSE 'refused' END,
        nullif(f.preview_fixture_admission,'admitted'), NULL::text,NULL::text,f.world_id,f.timeline_id,sp,
        f.principal_id,f.persona_id,f.actor_id,f.run_id,res,true,NULL::jsonb;
      RETURN;
    END IF;
  END IF;
  PERFORM clockgrove.usage_admission_lock(t, f.world_id);
  -- A restricted or paused space spends nothing: refused before any budget or the hook is asked.
  SELECT m.mode INTO md FROM clockgrove.world_mode(t, f.world_id, f.timeline_id, sp) m;
  IF md IN ('restricted', 'paused') THEN why := 'world_mode_' || md; END IF;
  IF cat = 'model_call' AND NOT EXISTS (
    SELECT 1 FROM clockgrove.timelines tl WHERE tl.tenant_id = t AND tl.world_id = f.world_id
      AND tl.timeline_id = f.timeline_id AND tl.kind = 'live'
  ) THEN
    -- Hold the same world gate as physical branch activity until this reservation commits.
    IF why IS NULL AND NOT clockgrove.admit_preview_activity(t, f.world_id, f.timeline_id) THEN
      why := 'branch_stopped';
    END IF;
    IF why IS NULL THEN
      -- Reserve one dispatch before invoking the model. An interrupted attempt stays charged.
      UPDATE clockgrove.timelines tl SET model_calls_admitted = tl.model_calls_admitted + 1
        FROM clockgrove.fork_manifests fm
       WHERE tl.tenant_id = t AND tl.world_id = f.world_id AND tl.timeline_id = f.timeline_id
         AND tl.kind = 'branch' AND tl.state = 'active'
         AND fm.tenant_id = tl.tenant_id AND fm.world_id = tl.world_id
         AND fm.branch_timeline_id = tl.timeline_id
         AND tl.model_calls_admitted < coalesce((fm.manifest->>'modelCallLimit')::bigint, 0)
       RETURNING tl.model_calls_admitted INTO reservation;
      IF NOT FOUND THEN
        why := 'preview_model_budget_exhausted';
      ELSIF preview_provider_withheld AND src='run_step' THEN
        INSERT INTO clockgrove.preview_model_binding_denials
          (tenant_id,world_id,timeline_id,reservation_ordinal,space_id,principal_id,actor_id,session_id,message_id,run_id)
          VALUES (t,f.world_id,f.timeline_id,reservation,sp,f.principal_id,f.actor_id,sess,msg,f.run_id);
        PERFORM clockgrove.record_inspector_access(f.world_id,f.timeline_id,sp,NULL,'deny',
          'preview_credential_denied','model-provider-credential',NULL);
      END IF;
    END IF;
    IF f.preview_fixture_run_key IS NOT NULL AND (why IS NULL OR why='preview_model_budget_exhausted') THEN
      -- Recovery returns the saved result above, so this audit and its funded reservation happen once.
      IF why IS NULL AND audit_paired_provider THEN
        PERFORM clockgrove.record_inspector_access(f.world_id,f.timeline_id,sp,NULL,'deny',
          'preview_credential_denied','model-provider-credential',NULL);
      END IF;
      UPDATE clockgrove.conversation_turn_fibers x SET preview_fixture_admission=coalesce(why,'admitted')
        WHERE x.tenant_id=t AND x.session_id=sess AND x.message_id=msg;
    END IF;
    RETURN QUERY SELECT CASE WHEN why IS NULL THEN 'admitted' ELSE 'refused' END, why,
      NULL::text, NULL::text, f.world_id, f.timeline_id, sp, f.principal_id, f.persona_id,
      f.actor_id, f.run_id, res, true, NULL::jsonb;
    RETURN;
  END IF;
  IF cat = 'tool_call' AND NOT EXISTS (
    SELECT 1 FROM clockgrove.timelines tl WHERE tl.tenant_id=t AND tl.world_id=f.world_id
      AND tl.timeline_id=f.timeline_id AND tl.kind='live'
  ) AND why IS NULL AND NOT clockgrove.admit_preview_activity(t,f.world_id,f.timeline_id) THEN
    why := 'branch_stopped';
  END IF;
  -- A step starts with no fallback route tried, whatever an attempt before it left held.
  IF cat = 'model_call' AND src = 'run_step' THEN
    DELETE FROM clockgrove.usage_reservations r
     WHERE r.tenant_id = t AND r.session_id = sess AND r.category = cat AND r.source = 'run_fallback';
  END IF;
  budget_snapshots := CASE WHEN why IS NULL
    THEN clockgrove.usage_budget_snapshots(t, f.world_id, cat) ELSE '[]'::jsonb END;
  IF why IS NULL THEN
    why := clockgrove.usage_budget_refusal(f,sp,cat,src);
  END IF;
  SELECT h.* INTO hook FROM clockgrove.usage_admission_hooks h
   WHERE h.tenant_id = t AND (h.world_id, h.timeline_id) =
       (SELECT g.world_id, g.timeline_id FROM clockgrove.governing_scope(t, f.world_id, f.timeline_id) g)
     AND h.space_id = sp AND h.url IS NOT NULL
     AND EXISTS (SELECT 1 FROM clockgrove.timelines tl WHERE tl.tenant_id=t
       AND tl.world_id=f.world_id AND tl.timeline_id=f.timeline_id AND tl.kind='live');
  IF FOUND AND why IS NULL THEN
    qualified := EXISTS (
      SELECT 1 FROM clockgrove.world_memberships m
       WHERE m.tenant_id = hook.tenant_id AND m.world_id = hook.world_id
         AND m.timeline_id = hook.timeline_id AND m.space_id = hook.space_id
         AND m.principal_id = hook.principal_id AND clockgrove.membership_in_force(m)
         AND 'runtime:world-inspect' = ANY(m.grants)
         AND clockgrove.usage_webhook_authority(m.roles, m.grants, m.principal_id)
         AND m.privacy_ceiling->'allowedCategories' ? 'operator_evidence');
    -- A hook is a limit on spend: one whose registrar lost the authority is not asked, and its
    -- space refuses rather than lose the limit.
    IF NOT qualified THEN
      why := coalesce(why, 'usage_admission_unavailable');
      hook := NULL;
    END IF;
  END IF;
  IF why IS NULL AND src <> 'actor_reply_shadow' THEN
    INSERT INTO clockgrove.usage_reservations AS v (tenant_id, session_id, category, source,
      world_id, timeline_id, space_id, principal_id, expires_at)
    VALUES (t, sess, cat, src, f.world_id, f.timeline_id, sp, f.principal_id,
      statement_timestamp() + interval '300 seconds')
    ON CONFLICT (tenant_id, session_id, category, source)
    DO UPDATE SET world_id = EXCLUDED.world_id, timeline_id = EXCLUDED.timeline_id,
      space_id = EXCLUDED.space_id, principal_id = EXCLUDED.principal_id,
      expires_at = EXCLUDED.expires_at,
      calls = CASE WHEN src = 'run_fallback' AND v.expires_at > statement_timestamp()
        THEN v.calls + 1 ELSE 1 END;
  END IF;
  IF why IS NOT NULL THEN hook := NULL; END IF;
  RETURN QUERY SELECT CASE WHEN why IS NULL THEN 'admitted' ELSE 'refused' END, why,
    hook.hook_id, hook.url, f.world_id, f.timeline_id, sp, f.principal_id, f.persona_id,
    f.actor_id, f.run_id, res, false, budget_snapshots;
END $$;

CREATE OR REPLACE FUNCTION clockgrove.capture_usage_admission() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  -- Tokens do not apply to a tool, so a tool call adds zero; an absent model quantity is unknown.
  c bigint := (NEW.quantities->>'calls')::bigint;
  i bigint := CASE WHEN NEW.category = 'tool_call' THEN 0
    ELSE (NEW.quantities->>'inputTokens')::bigint END;
  o bigint := CASE WHEN NEW.category = 'tool_call' THEN 0
    ELSE (NEW.quantities->>'outputTokens')::bigint END;
  seen timestamptz := clock_timestamp();
  snapshots jsonb;
  town record;
BEGIN
  SELECT * INTO town FROM clockgrove.governing_scope(NEW.tenant_id, NEW.world_id, NEW.timeline_id);
  PERFORM clockgrove.usage_admission_lock(NEW.tenant_id, NEW.world_id);
  DELETE FROM clockgrove.usage_reservations r
   WHERE r.tenant_id = NEW.tenant_id AND r.session_id = NEW.session_id
     AND r.category = NEW.category AND (r.source = NEW.source
       -- A step's usage counts its fallback route and its reply's judge too.
       OR (r.source IN ('run_fallback', 'reply_judge') AND NEW.source = 'run_step'));
  -- Preview attempts were charged at admission. Their recorded usage belongs to that branch.
  IF NEW.category = 'model_call' AND NOT EXISTS (
    SELECT 1 FROM clockgrove.timelines tl WHERE tl.tenant_id = NEW.tenant_id
      AND tl.world_id = NEW.world_id AND tl.timeline_id = NEW.timeline_id AND tl.kind = 'live'
  ) THEN RETURN NULL; END IF;
  INSERT INTO clockgrove.usage_tallies AS u (tenant_id, world_id, scope, subject_id, category,
    period, period_start, calls, input_tokens, output_tokens, calls_unknown_at,
    input_tokens_unknown_at, output_tokens_unknown_at)
  SELECT NEW.tenant_id, town.world_id, b.scope,
         CASE b.scope WHEN 'world' THEN '' WHEN 'player' THEN NEW.principal_id
           ELSE NEW.session_id END,
         NEW.category, b.period,
         CASE b.period WHEN 'day' THEN (NEW.occurred_at AT TIME ZONE 'UTC')::date
           ELSE DATE '1970-01-01' END,
         coalesce(c, 0), coalesce(i, 0), coalesce(o, 0),
         CASE WHEN c IS NULL THEN seen END, CASE WHEN i IS NULL THEN seen END,
         CASE WHEN o IS NULL THEN seen END
    FROM (SELECT DISTINCT x.scope, x.period FROM clockgrove.usage_budgets x
           WHERE x.tenant_id = NEW.tenant_id AND x.world_id = town.world_id
             AND x.category = NEW.category
             AND (x.scope <> 'session' OR (NEW.session_id IS NOT NULL
               AND x.timeline_id = town.timeline_id AND x.space_id = NEW.space_id))) b
  ON CONFLICT (tenant_id, world_id, scope, subject_id, category, period, period_start)
  DO UPDATE SET calls = u.calls + EXCLUDED.calls,
                input_tokens = u.input_tokens + EXCLUDED.input_tokens,
                output_tokens = u.output_tokens + EXCLUDED.output_tokens,
                calls_unknown_at = coalesce(EXCLUDED.calls_unknown_at, u.calls_unknown_at),
                input_tokens_unknown_at =
                  coalesce(EXCLUDED.input_tokens_unknown_at, u.input_tokens_unknown_at),
                output_tokens_unknown_at =
                  coalesce(EXCLUDED.output_tokens_unknown_at, u.output_tokens_unknown_at);
  IF FOUND THEN
    snapshots := clockgrove.usage_budget_snapshots(NEW.tenant_id, NEW.world_id, NEW.category);
    IF snapshots <> '[]'::jsonb THEN
      -- Only the settling connection receives this notice. Export waits for COMMIT.
      RAISE NOTICE 'usage budgets' USING ERRCODE = 'CGUB1', DETAIL = jsonb_build_object(
        'admission', jsonb_build_object('worldId', NEW.world_id, 'category', NEW.category),
        'budgetSnapshots', snapshots)::text;
    END IF;
  END IF;
  RETURN NULL;
END $$;
