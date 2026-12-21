-- Release 1 (issue 1753): actors recall memories by meaning, and a recall decision is metered.
-- Data-preserving: adds a table, functions and source values; replaces function bodies.

-- Cognition: visible memories, closeness and recall by meaning.
-- The speaker's closeness to a selected memory's subject or participants. Match selection and
-- memory RLS run first; reading the payload requires the caller's private ceiling, as does the
-- speaker's directional relationship table.
CREATE FUNCTION clockgrove.actor_memory_relationship(row_tenant_id text, row_session_id text, row_event_id text) RETURNS integer
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT coalesce(max(subject.rank), 0)::integer
    FROM (
      SELECT sum(edge.magnitude) AS rank
        FROM clockgrove.cognitive_search AS item
        JOIN clockgrove.conversation_sessions AS session
          ON session.tenant_id = item.tenant_id AND session.session_id = row_session_id
        JOIN clockgrove.cognitive_events AS event
          ON event.tenant_id = item.tenant_id AND event.event_id = item.event_id
         AND clockgrove.runtime_can_access(event.tenant_id,event.privacy_class)
        JOIN clockgrove.actor_relationships AS edge
          ON clockgrove.runtime_can_access(edge.tenant_id,edge.privacy_class)
         AND clockgrove.runtime_world_cognition_reader(edge.tenant_id,edge.world_id)
         AND edge.tenant_id = session.tenant_id AND edge.world_id = session.world_id
         AND edge.timeline_id = session.timeline_id AND edge.actor_id = session.actor_id
         AND edge.to_actor_id <> session.actor_id
         AND edge.relationship_type IN ('familiarity', 'affection')
         AND CASE item.source_kind
               WHEN 'belief' THEN edge.to_actor_id = event.payload -> 'proposition' ->> 'subject'
               WHEN 'episode' THEN (event.payload -> 'participants') ? edge.to_actor_id
               ELSE false
             END
       WHERE item.tenant_id = row_tenant_id AND item.event_id = row_event_id
       GROUP BY edge.to_actor_id
    ) AS subject
$$;

-- Every memory the turn's actor may recall, whatever the message says: the actor's own direct,
-- accessible episodes and latest belief revisions, in its scope and fork ancestry.
CREATE FUNCTION clockgrove.actor_memory_visible(row_tenant_id text, row_session_id text) RETURNS TABLE(event_id text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  WITH scope AS MATERIALIZED (
    SELECT * FROM clockgrove.actor_memory_scope(row_tenant_id, row_session_id)
  )
  SELECT item.event_id
    FROM scope
    JOIN clockgrove.cognitive_search AS item
      ON item.tenant_id = row_tenant_id AND item.world_id = scope.world_id
     AND item.timeline_id = scope.timeline_id AND item.actor_id = scope.actor_id
     AND item.actor_sequence <= scope.through_sequence
   WHERE (item.source_kind = 'episode' AND item.epistemic = 'direct'
          AND NOT EXISTS (
            SELECT 1 FROM scope AS accessibility_scope
            JOIN clockgrove.cognitive_events AS accessibility
              ON accessibility.tenant_id = row_tenant_id
             AND accessibility.world_id = accessibility_scope.world_id
             AND accessibility.timeline_id = accessibility_scope.timeline_id
             AND accessibility.actor_id = accessibility_scope.actor_id
             AND accessibility.actor_sequence <= accessibility_scope.through_sequence
           WHERE accessibility.event_type = 'EpisodeAccessibilityChanged'
             AND accessibility.payload ->> 'episodeId' = item.source_id
             AND accessibility.payload ->> 'accessibility' = 'inaccessible')
          OR item.source_kind = 'belief'
             AND NOT EXISTS (
               SELECT 1
                 FROM scope AS later_scope
                 JOIN clockgrove.cognitive_search AS later
                   ON later.tenant_id = row_tenant_id AND later.world_id = later_scope.world_id
                  AND later.timeline_id = later_scope.timeline_id
                  AND later.actor_id = later_scope.actor_id
                  AND later.source_kind = 'belief' AND later.source_id = item.source_id
                  AND later.revision > item.revision
                  AND later.actor_sequence <= later_scope.through_sequence))
$$;

CREATE OR REPLACE FUNCTION clockgrove.actor_memory_candidates(row_tenant_id text, row_session_id text, row_query text) RETURNS TABLE(source_kind text, source_id text, revision integer, event_id text, content text, byte_length integer, source_hash text, rank integer, relationship integer)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT item.source_kind, item.source_id, item.revision, item.event_id, item.content,
         item.byte_length, item.source_hash,
         round(ts_rank(item.search_vector, clockgrove.actor_memory_query(row_query)) * 1000000)::integer
           AS rank,
         clockgrove.actor_memory_relationship(row_tenant_id, row_session_id, item.event_id) AS relationship
    FROM clockgrove.actor_memory_matches(row_tenant_id, row_session_id, row_query) AS match
    JOIN clockgrove.cognitive_search AS item
      ON item.tenant_id = row_tenant_id AND item.event_id = match.event_id
   ORDER BY rank DESC, relationship DESC, item.source_kind, item.source_id
   LIMIT 20
$$;

CREATE OR REPLACE FUNCTION clockgrove.actor_memory_matches(row_tenant_id text, row_session_id text, row_query text) RETURNS TABLE(event_id text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT item.event_id
    FROM clockgrove.actor_memory_visible(row_tenant_id, row_session_id) AS visible
    JOIN clockgrove.cognitive_search AS item
      ON item.tenant_id = row_tenant_id AND item.event_id = visible.event_id
   WHERE item.search_vector @@ clockgrove.actor_memory_query(row_query)
$$;

-- Recall by meaning (issue 1753): of the visible memories, those whose subject or participants are
-- named exactly, then the nearest by cosine distance on the route's embeddings, at most 20
-- (RETRIEVAL_CANDIDATE_LIMIT, issue 486). Distance never widens visibility.
CREATE FUNCTION clockgrove.actor_memory_recall(row_tenant_id text, row_session_id text, route_alias text, route_version text, query_embedding public.vector, exact_ids text[]) RETURNS TABLE(event_id text, semantic double precision, exact boolean)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT item.event_id,
         1 - (embedding.embedding OPERATOR(public.<=>) query_embedding) AS semantic,
         coalesce(cardinality(exact_ids) > 0 AND CASE item.source_kind
           WHEN 'episode' THEN (event.payload -> 'participants') ?| exact_ids
           WHEN 'belief' THEN event.payload -> 'proposition' ->> 'subject' = ANY(exact_ids)
             OR event.payload -> 'proposition' ->> 'object' = ANY(exact_ids)
           ELSE false END, false) AS exact
    FROM clockgrove.actor_memory_visible(row_tenant_id, row_session_id) AS visible
    JOIN clockgrove.cognitive_search AS item
      ON item.tenant_id = row_tenant_id AND item.event_id = visible.event_id
    LEFT JOIN clockgrove.cognitive_events AS event
      ON event.tenant_id = item.tenant_id AND event.event_id = item.event_id
    LEFT JOIN clockgrove.cognitive_embeddings AS embedding
      ON embedding.tenant_id = item.tenant_id AND embedding.world_id = item.world_id
     AND embedding.timeline_id = item.timeline_id AND embedding.source_kind = item.source_kind
     AND embedding.source_id = item.source_id AND embedding.revision = item.revision
     AND embedding.chunk_ordinal = 0 AND embedding.source_hash = item.source_hash
     AND embedding.alias = route_alias AND embedding.version = route_version
   WHERE query_embedding IS NOT NULL AND embedding.embedding IS NOT NULL
      OR cardinality(exact_ids) > 0 AND CASE item.source_kind
           WHEN 'episode' THEN (event.payload -> 'participants') ?| exact_ids
           WHEN 'belief' THEN event.payload -> 'proposition' ->> 'subject' = ANY(exact_ids)
             OR event.payload -> 'proposition' ->> 'object' = ANY(exact_ids)
           ELSE false END
   ORDER BY exact DESC, semantic DESC NULLS LAST, item.source_kind, item.source_id
   LIMIT 20
$$;

REVOKE ALL ON FUNCTION clockgrove.actor_memory_visible(row_tenant_id text, row_session_id text) FROM PUBLIC;
REVOKE ALL ON FUNCTION clockgrove.actor_memory_relationship(row_tenant_id text, row_session_id text, row_event_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.actor_memory_relationship(row_tenant_id text, row_session_id text, row_event_id text) TO clockgrove_runtime;
REVOKE ALL ON FUNCTION clockgrove.actor_memory_recall(row_tenant_id text, row_session_id text, route_alias text, route_version text, query_embedding public.vector, exact_ids text[]) FROM PUBLIC;

-- Usage: the recall decision's record, admission source and usage event.
CREATE TABLE clockgrove.memory_recall (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    actor_id text NOT NULL,
    session_id text NOT NULL,
    message_id text NOT NULL,
    run_id text NOT NULL,
    principal_id text NOT NULL,
    persona_id text,
    simulation_time bigint NOT NULL,
    record jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    PRIMARY KEY (tenant_id, session_id, message_id),
    FOREIGN KEY (tenant_id, session_id, message_id) REFERENCES clockgrove.conversation_turn_fibers(tenant_id, session_id, message_id)
);

ALTER TABLE ONLY clockgrove.memory_recall FORCE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.memory_recall ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.usage_events DROP CONSTRAINT usage_events_source_check;
ALTER TABLE clockgrove.usage_events ADD CONSTRAINT usage_events_source_check CHECK ((source = ANY (ARRAY['run_step'::text, 'delivery_receipt'::text, 'wake_triage'::text, 'moderation_shadow'::text, 'offer_presentation'::text, 'actor_reply_shadow'::text, 'memory_recall'::text])));
ALTER TABLE clockgrove.usage_reservations DROP CONSTRAINT usage_reservations_source_check;
ALTER TABLE clockgrove.usage_reservations ADD CONSTRAINT usage_reservations_source_check CHECK ((source = ANY (ARRAY['run_step'::text, 'wake_triage'::text, 'moderation_shadow'::text, 'memory_recall'::text])));
-- A recall reservation is held per turn message, so a new turn's dispatch never replaces one whose
-- usage is still unsettled; every other source keeps one per session ('').
ALTER TABLE clockgrove.usage_reservations ADD COLUMN message_id text DEFAULT ''::text NOT NULL;
ALTER TABLE clockgrove.usage_reservations DROP CONSTRAINT usage_reservations_pkey;
ALTER TABLE ONLY clockgrove.usage_reservations
    ADD CONSTRAINT usage_reservations_pkey PRIMARY KEY (tenant_id, session_id, category, source, message_id);

CREATE OR REPLACE FUNCTION clockgrove.admit_usage(t text, sess text, msg text, cat text, res text, src text, preview_provider_withheld boolean DEFAULT false, audit_paired_provider boolean DEFAULT false) RETURNS TABLE(decision text, cause text, hook_id text, hook_url text, world_id text, timeline_id text, space_id text, principal_id text, persona_id text, actor_id text, run_id text, resource text, preview_model boolean, budget_snapshots jsonb)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
#variable_conflict use_column
DECLARE
  f clockgrove.conversation_turn_fibers%ROWTYPE;
  sp text;
  b record;
  y clockgrove.usage_tallies%ROWTYPE;
  used bigint;
  unknown_at timestamptz;
  held bigint;
  subject text;
  why text := NULL;
  hook clockgrove.usage_admission_hooks%ROWTYPE;
  qualified boolean;
  md text;
  reservation bigint;
BEGIN
  IF cat NOT IN ('model_call', 'tool_call')
     OR src NOT IN ('run_step', 'wake_triage', 'moderation_shadow', 'actor_reply_shadow', 'memory_recall')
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
  IF res IS NULL AND cat = 'model_call' AND src = 'run_step' THEN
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
  SELECT m.mode INTO md FROM clockgrove.world_modes m
   WHERE m.tenant_id = t AND m.world_id = f.world_id AND m.timeline_id = f.timeline_id
     AND m.space_id = sp;
  IF md IN ('restricted', 'paused') THEN why := 'world_mode_' || md; END IF;
  -- A recall reservation is the dispatch's own record until its usage event commits (issue 1753):
  -- one that lapsed with no record is settled as one call of unknown tokens, and one whose turn
  -- recorded a call already is let go; a turn records at most one recall call.
  IF cat = 'model_call' THEN
    DELETE FROM clockgrove.usage_reservations v
     WHERE v.tenant_id = t AND v.world_id = f.world_id AND v.category = 'model_call'
       AND v.source = 'memory_recall' AND v.expires_at <= statement_timestamp()
       AND EXISTS (SELECT 1 FROM clockgrove.memory_recall r
         WHERE r.tenant_id = v.tenant_id AND r.session_id = v.session_id
           AND r.message_id = v.message_id);
    INSERT INTO clockgrove.memory_recall AS r (tenant_id, world_id, timeline_id, space_id,
      actor_id, session_id, message_id, run_id, principal_id, persona_id, simulation_time, record)
    SELECT v.tenant_id, v.world_id, v.timeline_id, v.space_id, x.actor_id, v.session_id,
      v.message_id, coalesce(x.run_id, v.session_id || ':' || v.message_id || ':recall'),
      x.principal_id, x.persona_id, coalesce(p.simulation_time, 0),
      jsonb_build_object('schemaVersion', 1,
        'callId', v.session_id || ':' || v.message_id || ':recall', 'model', NULL,
        'status', 'failed', 'code', 'usage_unrecorded', 'usage',
        jsonb_build_object('calls', 1, 'inputTokens', NULL, 'outputTokens', NULL))
      FROM clockgrove.usage_reservations v
      JOIN clockgrove.conversation_turn_fibers x ON x.tenant_id = v.tenant_id
       AND x.session_id = v.session_id AND x.message_id = v.message_id
      JOIN clockgrove.conversation_sessions c ON c.tenant_id = v.tenant_id
       AND c.session_id = v.session_id
      LEFT JOIN clockgrove.partition_states p ON p.tenant_id = v.tenant_id
       AND p.world_id = v.world_id AND p.timeline_id = v.timeline_id
       AND p.partition_id = c.partition_id
     WHERE v.tenant_id = t AND v.world_id = f.world_id AND v.category = 'model_call'
       AND v.source = 'memory_recall' AND v.expires_at <= statement_timestamp()
    ON CONFLICT (tenant_id, session_id, message_id) DO NOTHING;
  END IF;
  IF why IS NULL AND src = 'memory_recall' AND EXISTS (
    SELECT 1 FROM clockgrove.memory_recall r
     WHERE r.tenant_id = t AND r.session_id = sess AND r.message_id = msg
  ) THEN why := 'recall_recorded'; END IF;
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
  budget_snapshots := CASE WHEN why IS NULL
    THEN clockgrove.usage_budget_snapshots(t, f.world_id, cat) ELSE '[]'::jsonb END;
  FOR b IN
    SELECT u.scope, u.quantity, u.period, u.max_quantity, u.acknowledged_at
      FROM clockgrove.usage_budgets u
     WHERE u.tenant_id = t AND u.world_id = f.world_id AND u.timeline_id = f.timeline_id
       AND u.space_id = sp AND u.category = cat AND u.max_quantity IS NOT NULL
       AND why IS NULL
     ORDER BY u.scope, u.quantity, u.period
  LOOP
    subject := CASE b.scope WHEN 'world' THEN '' WHEN 'player' THEN f.principal_id ELSE sess END;
    used := 0;
    unknown_at := NULL;
    SELECT * INTO y FROM clockgrove.usage_tallies x
     WHERE x.tenant_id = t AND x.world_id = f.world_id AND x.scope = b.scope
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
      SELECT count(*) INTO held FROM clockgrove.usage_reservations v
       WHERE v.tenant_id = t AND v.world_id = f.world_id AND v.category = cat
         -- A recall reservation counts until its usage event settles it; only this same
         -- admission's own, for this session's source (and, for recall, this message), is a retry.
         AND (v.expires_at > statement_timestamp() OR v.source = 'memory_recall')
         AND NOT (v.session_id = sess AND v.source = src AND v.message_id =
           CASE WHEN src = 'memory_recall' THEN msg ELSE '' END)
         AND CASE b.scope WHEN 'world' THEN true
           WHEN 'player' THEN v.principal_id = f.principal_id ELSE v.session_id = sess END;
    END IF;
    IF used + held + 1 > b.max_quantity THEN why := 'usage_budget_exhausted'; EXIT; END IF;
  END LOOP;
  SELECT h.* INTO hook FROM clockgrove.usage_admission_hooks h
   WHERE h.tenant_id = t AND h.world_id = f.world_id AND h.timeline_id = f.timeline_id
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
      message_id, world_id, timeline_id, space_id, principal_id, expires_at)
    VALUES (t, sess, cat, src, CASE WHEN src = 'memory_recall' THEN msg ELSE '' END, f.world_id,
      f.timeline_id, sp, f.principal_id, statement_timestamp() + interval '300 seconds')
    ON CONFLICT (tenant_id, session_id, category, source, message_id)
    DO UPDATE SET world_id = EXCLUDED.world_id, timeline_id = EXCLUDED.timeline_id,
      space_id = EXCLUDED.space_id, principal_id = EXCLUDED.principal_id,
      expires_at = EXCLUDED.expires_at;
  END IF;
  IF why IS NOT NULL THEN hook := NULL; END IF;
  RETURN QUERY SELECT CASE WHEN why IS NULL THEN 'admitted' ELSE 'refused' END, why,
    hook.hook_id, hook.url, f.world_id, f.timeline_id, sp, f.principal_id, f.persona_id,
    f.actor_id, f.run_id, res, false, budget_snapshots;
END $$;

-- Another source's usage event frees only its session's own reservation, never a turn's recall one.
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
BEGIN
  PERFORM clockgrove.usage_admission_lock(NEW.tenant_id, NEW.world_id);
  DELETE FROM clockgrove.usage_reservations r
   WHERE r.tenant_id = NEW.tenant_id AND r.session_id = NEW.session_id
     AND r.category = NEW.category AND r.source = NEW.source AND r.message_id = '';
  -- Preview attempts were charged at admission. Their recorded usage belongs to that branch.
  IF NEW.category = 'model_call' AND NOT EXISTS (
    SELECT 1 FROM clockgrove.timelines tl WHERE tl.tenant_id = NEW.tenant_id
      AND tl.world_id = NEW.world_id AND tl.timeline_id = NEW.timeline_id AND tl.kind = 'live'
  ) THEN RETURN NULL; END IF;
  INSERT INTO clockgrove.usage_tallies AS u (tenant_id, world_id, scope, subject_id, category,
    period, period_start, calls, input_tokens, output_tokens, calls_unknown_at,
    input_tokens_unknown_at, output_tokens_unknown_at)
  SELECT NEW.tenant_id, NEW.world_id, b.scope,
         CASE b.scope WHEN 'world' THEN '' WHEN 'player' THEN NEW.principal_id
           ELSE NEW.session_id END,
         NEW.category, b.period,
         CASE b.period WHEN 'day' THEN (NEW.occurred_at AT TIME ZONE 'UTC')::date
           ELSE DATE '1970-01-01' END,
         coalesce(c, 0), coalesce(i, 0), coalesce(o, 0),
         CASE WHEN c IS NULL THEN seen END, CASE WHEN i IS NULL THEN seen END,
         CASE WHEN o IS NULL THEN seen END
    FROM (SELECT DISTINCT x.scope, x.period FROM clockgrove.usage_budgets x
           WHERE x.tenant_id = NEW.tenant_id AND x.world_id = NEW.world_id
             AND x.category = NEW.category
             AND (x.scope <> 'session' OR (NEW.session_id IS NOT NULL
               AND x.timeline_id = NEW.timeline_id AND x.space_id = NEW.space_id))) b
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

CREATE FUNCTION clockgrove.record_memory_recall_usage() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  PERFORM clockgrove.usage_feed_lock(NEW.tenant_id, NEW.world_id, NEW.timeline_id);
  INSERT INTO clockgrove.usage_events (
    tenant_id, event_id, world_id, timeline_id, space_id, category, source, resource, status,
    outcome_code, principal_id, persona_id, actor_id, session_id, run_id, quantities, occurred_at,
    world_time
  ) VALUES (
    NEW.tenant_id,
    'memory_recall:' || encode(sha256(convert_to(
      jsonb_build_array(NEW.session_id, NEW.message_id, NEW.run_id)::text, 'UTF8')), 'hex'),
    NEW.world_id, NEW.timeline_id, NEW.space_id, 'model_call', 'memory_recall',
    NEW.record->>'model', NEW.record->>'status',
    CASE WHEN NEW.record->>'code' ~ '^[a-z_]{1,64}(:|$)'
      THEN regexp_replace(NEW.record->>'code', ':.*$', '') END, NEW.principal_id, NEW.persona_id,
    NEW.actor_id, NEW.session_id, NEW.run_id, clockgrove.shadow_usage_quantities(NEW.record),
    statement_timestamp(), NEW.simulation_time
  ) ON CONFLICT (tenant_id, event_id) DO NOTHING;
  DELETE FROM clockgrove.usage_reservations r
   WHERE r.tenant_id = NEW.tenant_id AND r.session_id = NEW.session_id
     AND r.category = 'model_call' AND r.source = 'memory_recall'
     AND r.message_id = NEW.message_id;
  RETURN NULL;
END;
$$;

-- A turn's recall decision (issue 1753): one contentless record per turn, written as the turn's
-- participant right after the call or its refusal, under the turn's own run (or, before it has one,
-- its recall call id); its commit is that call's usage event.
CREATE FUNCTION clockgrove.record_memory_recall(t text, s text, m text, r text, evidence jsonb) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  f clockgrove.conversation_turn_fibers%ROWTYPE;
  sess clockgrove.conversation_sessions%ROWTYPE;
  sim bigint;
BEGIN
  SELECT * INTO f FROM clockgrove.conversation_turn_fibers x
   WHERE x.tenant_id = t AND x.session_id = s AND x.message_id = m;
  IF NOT FOUND OR f.principal_id IS DISTINCT FROM clockgrove.runtime_principal_id()
     OR NOT clockgrove.runtime_can_access(t, 'conversation')
     OR NOT clockgrove.runtime_conversation_participant(t, s) THEN
    RAISE EXCEPTION 'memory recall record refused' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO sess FROM clockgrove.conversation_sessions x
   WHERE x.tenant_id = t AND x.session_id = s AND x.state <> 'deleted';
  IF NOT FOUND OR r IS NULL OR octet_length(r) NOT BETWEEN 1 AND 256
     OR r NOT IN (coalesce(f.run_id, ''), s || ':' || m || ':recall')
     OR jsonb_typeof(evidence) IS DISTINCT FROM 'object' OR octet_length(evidence::text) > 4096
     OR EXISTS (SELECT 1 FROM jsonb_object_keys(CASE WHEN jsonb_typeof(evidence) = 'object'
       THEN evidence ELSE '{}'::jsonb END) k WHERE k <> ALL(ARRAY[
       'schemaVersion', 'callId', 'model', 'status', 'code', 'usage']))
     OR evidence->'schemaVersion' IS DISTINCT FROM '1'::jsonb
     OR jsonb_typeof(evidence->'callId') IS DISTINCT FROM 'string'
     OR coalesce(evidence->>'status', '') NOT IN ('completed', 'failed')
     OR jsonb_typeof(evidence->'model') NOT IN ('string', 'null')
     OR octet_length(evidence->>'model') NOT BETWEEN 1 AND 4096
     OR jsonb_typeof(evidence->'code') NOT IN ('string', 'null')
     OR jsonb_typeof(evidence->'usage') IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'memory recall record refused' USING ERRCODE = '42501';
  END IF;
  SELECT p.simulation_time INTO sim FROM clockgrove.partition_states p
   WHERE p.tenant_id = t AND p.world_id = f.world_id AND p.timeline_id = f.timeline_id
     AND p.partition_id = sess.partition_id;
  IF sim IS NULL THEN RAISE EXCEPTION 'memory recall state missing'; END IF;
  INSERT INTO clockgrove.memory_recall (tenant_id, world_id, timeline_id, space_id, actor_id,
    session_id, message_id, run_id, principal_id, persona_id, simulation_time, record)
  VALUES (t, f.world_id, f.timeline_id, sess.space_id, f.actor_id, s, m, r, f.principal_id,
    f.persona_id, sim, evidence)
  ON CONFLICT (tenant_id, session_id, message_id) DO NOTHING;
END $$;

CREATE CONSTRAINT TRIGGER memory_recall_usage AFTER INSERT ON clockgrove.memory_recall DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION clockgrove.record_memory_recall_usage();

CREATE TRIGGER memory_recall_no_update_delete BEFORE DELETE OR UPDATE ON clockgrove.memory_recall FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER memory_recall_no_truncate BEFORE TRUNCATE ON clockgrove.memory_recall FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();


REVOKE ALL ON FUNCTION clockgrove.record_memory_recall_usage() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.record_memory_recall(t text, s text, m text, r text, evidence jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.record_memory_recall(t text, s text, m text, r text, evidence jsonb) TO clockgrove_runtime;

-- Ingestion: readable sources, retrieval authorization and the manifest's recall entry.
ALTER TABLE clockgrove.context_manifests DROP CONSTRAINT context_manifests_entries_check;
ALTER TABLE clockgrove.context_manifests ADD CONSTRAINT context_manifests_entries_check CHECK (((jsonb_typeof(entries) = 'array'::text) AND ((jsonb_array_length(entries) >= 1) AND (jsonb_array_length(entries) <= 386))));

-- The ingested source chunks a turn may read: the same publication and membership authorization
-- as source search, in the allowed scopes.
CREATE FUNCTION clockgrove.turn_source_readable(t text, sid text, allowed_scopes text[] DEFAULT NULL)
 RETURNS SETOF clockgrove.cognitive_search
 LANGUAGE sql STABLE SET search_path TO 'pg_catalog', 'clockgrove' AS $$
 WITH turn AS MATERIALIZED (
   SELECT s.* FROM clockgrove.conversation_sessions s
    WHERE s.tenant_id=t AND s.session_id=sid AND s.state <> 'deleted'
      AND clockgrove.turn_source_authorized(t,sid)
 )
 SELECT i.* FROM turn s JOIN clockgrove.cognitive_search i
   ON i.tenant_id=t AND i.world_id=s.world_id AND i.timeline_id=s.timeline_id
  WHERE i.source_kind='source' AND i.privacy_class IN ('public_scene','conversation','private_cognition')
    AND (allowed_scopes IS NULL OR (CASE WHEN i.target_world THEN 'world' ELSE 'space' END)=ANY(allowed_scopes))
    AND (i.target_world OR s.space_id=ANY(i.target_space_ids))
    AND clockgrove.ingestion_source_search_readable(t,s.world_id,s.timeline_id,i.source_id,i.privacy_class,NULL)
    AND clockgrove.ingestion_source_search_readable(t,s.world_id,s.timeline_id,i.source_id,i.privacy_class,s.space_id)
$$;
REVOKE ALL ON FUNCTION clockgrove.turn_source_readable(text,text,text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.turn_source_readable(text,text,text[]) TO clockgrove_runtime;


-- Turn source candidates rank only the sources the turn may read.
CREATE OR REPLACE FUNCTION clockgrove.turn_source_candidates(t text, sid text, q text, allowed_scopes text[] DEFAULT NULL)
 RETURNS TABLE(source_kind text, source_id text, revision integer, chunk_ordinal integer,
               content text, byte_length integer, source_hash text, rank integer,
               relationship integer, scope text)
 LANGUAGE sql STABLE SET search_path TO 'pg_catalog', 'clockgrove' AS $$
 WITH authorized AS MATERIALIZED (
   SELECT * FROM clockgrove.turn_source_readable(t,sid,allowed_scopes)
 ), ranked AS (
   SELECT i.*, round(ts_rank(i.search_vector,clockgrove.actor_memory_query(q))*1000000)::integer AS score,
     CASE WHEN i.target_world THEN 'world' ELSE 'space' END AS candidate_scope
    FROM authorized i WHERE i.search_vector @@ clockgrove.actor_memory_query(q)
 ), bounded AS (
   SELECT ranked.*, row_number() OVER(PARTITION BY candidate_scope ORDER BY score DESC,source_id,chunk_ordinal) AS position
   FROM ranked
 )
 SELECT 'source',source_id,revision,chunk_ordinal,content,byte_length,source_hash,score,0,candidate_scope
 FROM bounded WHERE position<=20
 ORDER BY CASE candidate_scope WHEN 'space' THEN 1 ELSE 2 END,position
$$;
REVOKE ALL ON FUNCTION clockgrove.turn_source_candidates(text,text,text,text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.turn_source_candidates(text,text,text,text[]) TO clockgrove_runtime;


-- Whether a turn may retrieve candidates in a scope at all; every candidate route checks it first.
CREATE FUNCTION clockgrove.turn_retrieval_authorized(t text,sid text,scope_name text)
 RETURNS boolean LANGUAGE plpgsql STABLE SET search_path TO 'pg_catalog','clockgrove' AS $$
DECLARE s clockgrove.conversation_sessions%ROWTYPE;
BEGIN
 IF scope_name NOT IN ('actor','space','world') OR NOT clockgrove.has_runtime_context(t)
  OR NOT clockgrove.runtime_conversation_participant(t,sid) THEN RETURN false; END IF;
 SELECT * INTO s FROM clockgrove.conversation_sessions
  WHERE tenant_id=t AND session_id=sid AND state<>'deleted'
   AND clockgrove.runtime_can_access(tenant_id,privacy_class);
 IF NOT FOUND OR clockgrove.actor_is_dead(t,s.world_id,s.timeline_id,s.actor_id) THEN RETURN false; END IF;
 RETURN scope_name='actor' OR clockgrove.turn_source_authorized(t,sid);
END
$$;
REVOKE ALL ON FUNCTION clockgrove.turn_retrieval_authorized(text,text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION clockgrove.turn_retrieval_candidates_private(t text,sid text,scope_name text,q text)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
 SET search_path TO 'pg_catalog','clockgrove' AS $$
DECLARE s clockgrove.conversation_sessions%ROWTYPE; result jsonb; hashed text; auth text;
 can_cache boolean := current_setting('transaction_isolation') IN ('read committed','read uncommitted')
                      AND current_setting('transaction_read_only')='off';
BEGIN
 IF NOT clockgrove.turn_retrieval_authorized(t,sid,scope_name) THEN RETURN '[]'::jsonb; END IF;
 SELECT * INTO s FROM clockgrove.conversation_sessions WHERE tenant_id=t AND session_id=sid;
 IF can_cache THEN
  PERFORM pg_advisory_xact_lock(hashtextextended(t||':'||s.world_id,740));
  hashed:=encode(sha256(convert_to(q,'UTF8')),'hex');
  auth:=encode(sha256(convert_to(jsonb_build_array(sid,s.space_id,
    clockgrove.runtime_principal_id(),current_setting('app.privacy_ceiling',true))::text,'UTF8')),'hex');
  SELECT candidates INTO result FROM clockgrove.retrieval_cache
   WHERE tenant_id=t AND world_id=s.world_id AND timeline_id=s.timeline_id
    AND actor_id=s.actor_id AND scope=scope_name AND query_hash=hashed
    AND authorization_hash=auth AND expires_at>statement_timestamp();
  IF FOUND THEN RETURN result; END IF;
 END IF;
 IF scope_name='actor' THEN
  SELECT coalesce(jsonb_agg(to_jsonb(c) - '_ordinal' ORDER BY c._ordinal),'[]'::jsonb) INTO result FROM (
   SELECT a.source_kind,a.source_id,a.revision,a.byte_length,a.source_hash,a.rank,a.relationship,
    a.content AS disclosure_text,'actor'::text AS scope,NULL::integer AS chunk_ordinal, i.timeline_id AS _origin_timeline, a._ordinal
   FROM clockgrove.actor_memory_candidates(t,sid,q) WITH ORDINALITY a(source_kind,source_id,revision,event_id,content,byte_length,source_hash,rank,relationship,_ordinal)
   JOIN clockgrove.cognitive_search i ON i.tenant_id=t AND i.event_id=a.event_id
  ) c;
 ELSE
  SELECT coalesce(jsonb_agg(to_jsonb(c)),'[]'::jsonb) INTO result FROM (
   SELECT source_kind,source_id,revision,byte_length,source_hash,rank,relationship,
    NULL::text AS disclosure_text,scope,chunk_ordinal
   FROM clockgrove.turn_source_candidates(t,sid,q,ARRAY[scope_name])
  ) c;
 END IF;
 -- Read-only and fixed-snapshot callers rank against their own visible sources; they
 -- cannot publish those results to subsequent turns.
 IF NOT can_cache THEN RETURN result; END IF;
 DELETE FROM clockgrove.retrieval_cache WHERE tenant_id=t AND world_id=s.world_id
  AND (expires_at<=statement_timestamp() OR (timeline_id=s.timeline_id AND actor_id=s.actor_id AND scope=scope_name));
 INSERT INTO clockgrove.retrieval_cache VALUES(t,s.world_id,s.timeline_id,s.actor_id,scope_name,
  hashed,auth,result,statement_timestamp()+interval '10 minutes','system:world:'||s.world_id);
 RETURN result;
END
$$;
REVOKE ALL ON FUNCTION clockgrove.turn_retrieval_candidates_private(text,text,text,text) FROM PUBLIC;

-- Embeddings: candidates by meaning take the exactly named ids.
DROP FUNCTION clockgrove.turn_vector_candidates(text,text,text,text,text,text,public.vector);
-- Candidates by meaning (issue 1753): the authorized lexical matches with their similarity, joined by
-- the exactly named and the nearest authorized memories or sources, at most 20 per scope; with no
-- query embedding, the exactly named memories alone join the lexical matches
-- (RETRIEVAL_CANDIDATE_LIMIT, issue 486). Exact first, then semantic, rank, relationship.
CREATE FUNCTION clockgrove.turn_vector_candidates(t text,sid text,scope_name text,q text,
 route_alias text,route_version text,query_embedding public.vector(1536),exact_ids text[] DEFAULT NULL) RETURNS jsonb
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
DECLARE candidates jsonb; candidate jsonb; session_row clockgrove.conversation_sessions%ROWTYPE;
 origin_timeline text; distance double precision; result jsonb := '[]'::jsonb; nearest jsonb;
BEGIN
 -- Run authorization before reading any embedding, including when the candidate list is empty.
 candidates := clockgrove.turn_retrieval_candidates_private(t,sid,scope_name,q);
 SELECT * INTO session_row FROM clockgrove.conversation_sessions WHERE tenant_id=t AND session_id=sid;
 IF query_embedding IS NOT NULL AND public.vector_norm(query_embedding)=0 THEN query_embedding := NULL; END IF;
 -- Without a query embedding only the exactly named memories join the lexical matches.
 IF query_embedding IS NULL AND (scope_name<>'actor' OR coalesce(cardinality(exact_ids),0)=0) THEN
  SELECT coalesce(jsonb_agg(value - '_origin_timeline' ORDER BY ordinal),'[]'::jsonb)
   INTO result FROM jsonb_array_elements(candidates) WITH ORDINALITY AS c(value,ordinal);
  RETURN result;
 END IF;
 FOR candidate IN SELECT value FROM jsonb_array_elements(candidates) LOOP
  origin_timeline := coalesce(candidate->>'_origin_timeline',session_row.timeline_id);
  candidate := candidate - '_origin_timeline';
  -- A primary-key lookup per already authorized candidate keeps distance evaluation out of other scopes.
  SELECT e.embedding OPERATOR(public.<=>) query_embedding INTO distance
  FROM clockgrove.cognitive_embeddings e
  WHERE e.tenant_id=t AND e.world_id=session_row.world_id AND e.timeline_id=origin_timeline
   AND e.source_kind=candidate->>'source_kind' AND e.source_id=candidate->>'source_id'
   AND e.revision=(candidate->>'revision')::integer
   AND e.chunk_ordinal=coalesce((candidate->>'chunk_ordinal')::integer,0)
   AND e.source_hash=candidate->>'source_hash' AND e.alias=route_alias AND e.version=route_version;
  result := result || jsonb_build_array(CASE WHEN distance IS NULL THEN candidate
    ELSE candidate || jsonb_build_object('semantic',1-distance) END);
 END LOOP;
 IF NOT clockgrove.turn_retrieval_authorized(t,sid,scope_name) THEN RETURN '[]'::jsonb; END IF;
 IF scope_name='actor' THEN
  SELECT coalesce(jsonb_agg(jsonb_build_object('source_kind',i.source_kind,'source_id',i.source_id,
    'revision',i.revision,'byte_length',i.byte_length,'source_hash',i.source_hash,'rank',0,
    'relationship',clockgrove.actor_memory_relationship(t,sid,i.event_id),
    'disclosure_text',i.content,'scope','actor','chunk_ordinal',NULL)
    || CASE WHEN r.semantic IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('semantic',r.semantic) END
    || CASE WHEN r.exact THEN '{"exact":true}'::jsonb ELSE '{}'::jsonb END),'[]'::jsonb) INTO nearest
  FROM clockgrove.actor_memory_recall(t,sid,route_alias,route_version,query_embedding,exact_ids) r
  JOIN clockgrove.cognitive_search i ON i.tenant_id=t AND i.event_id=r.event_id;
 ELSE
  SELECT coalesce(jsonb_agg(jsonb_build_object('source_kind','source','source_id',n.source_id,
    'revision',n.revision,'byte_length',n.byte_length,'source_hash',n.source_hash,'rank',0,
    'relationship',0,'disclosure_text',NULL,'scope',scope_name,'chunk_ordinal',n.chunk_ordinal,
    'semantic',1-n.distance)),'[]'::jsonb) INTO nearest
  FROM (
   SELECT i.source_id,i.revision,i.byte_length,i.source_hash,i.chunk_ordinal,
    e.embedding OPERATOR(public.<=>) query_embedding AS distance
   FROM clockgrove.turn_source_readable(t,sid,ARRAY[scope_name]) i
   JOIN clockgrove.cognitive_embeddings e
     ON e.tenant_id=t AND e.world_id=i.world_id AND e.timeline_id=i.timeline_id
    AND e.source_kind=i.source_kind AND e.source_id=i.source_id AND e.revision=i.revision
    AND e.chunk_ordinal=i.chunk_ordinal AND e.source_hash=i.source_hash
    AND e.alias=route_alias AND e.version=route_version
   ORDER BY distance,i.source_id,i.chunk_ordinal LIMIT 20) n;
 END IF;
 -- A memory found both ways keeps its lexical rank and gains the exact flag.
 WITH found AS (
  SELECT value,0 AS route FROM jsonb_array_elements(result)
  UNION ALL SELECT value,1 FROM jsonb_array_elements(nearest)
 ), merged AS (
  SELECT (array_agg(value ORDER BY route))[1]
    || CASE WHEN bool_or(value ? 'exact') THEN '{"exact":true}'::jsonb ELSE '{}'::jsonb END AS value
  FROM found
  GROUP BY value->>'source_kind',value->>'source_id',value->>'revision',value->>'chunk_ordinal'
 ), ordered AS (
  SELECT value,row_number() OVER (ORDER BY value ? 'exact' DESC,(value->>'semantic')::double precision DESC NULLS LAST,
    (value->>'rank')::integer DESC,(value->>'relationship')::integer DESC,value->>'source_kind',value->>'source_id',
    (value->>'revision')::integer,(value->>'chunk_ordinal')::integer) AS position
  FROM merged
 )
 SELECT coalesce(jsonb_agg(value ORDER BY position),'[]'::jsonb) INTO result FROM ordered WHERE position<=20;
 RETURN result;
END
$$;
REVOKE ALL ON FUNCTION clockgrove.turn_vector_candidates(text,text,text,text,text,text,public.vector,text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.turn_vector_candidates(text,text,text,text,text,text,public.vector,text[]) TO clockgrove_runtime;
