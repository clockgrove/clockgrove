-- External effects, approvals and the model breaker.
-- An earlier area's constraint, trigger or policy that needs an object of this area follows it here.

SET check_function_bodies = false;
SELECT pg_catalog.set_config('search_path', '', false);

CREATE FUNCTION clockgrove.effect_muted(mute_tenant text, mute_world text, mute_timeline text, mute_effect text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT EXISTS (
    SELECT 1 FROM clockgrove.effect_intents i
      LEFT JOIN clockgrove.agent_runs r ON r.tenant_id = i.tenant_id AND r.run_id = i.run_id
     WHERE i.tenant_id = mute_tenant AND i.world_id = mute_world
       AND i.timeline_id = mute_timeline AND i.effect_id = mute_effect
       AND clockgrove.actor_muted(i.tenant_id, i.world_id, i.timeline_id, i.actor_id,
                                  coalesce(r.session_id, '')))
$$;

CREATE FUNCTION clockgrove.guard_breaker_transition() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  run clockgrove.agent_runs%ROWTYPE;
BEGIN
  SELECT * INTO run FROM clockgrove.agent_runs
   WHERE tenant_id = NEW.tenant_id AND run_id = NEW.run_id FOR UPDATE;
  IF NOT FOUND OR run.status <> 'running' OR run.session_id <> NEW.session_id
     OR run.world_id <> NEW.world_id THEN
    RAISE EXCEPTION 'a breaker transition belongs to a running run of its session'
      USING ERRCODE = 'CG020';
  END IF;
  IF (SELECT count(*) FROM clockgrove.model_breaker_transitions
       WHERE tenant_id = NEW.tenant_id AND run_id = NEW.run_id) >= 512 THEN
    RAISE EXCEPTION 'run breaker transition limit reached' USING ERRCODE = 'CG021';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION clockgrove.guard_effect_approval() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.state<>'pending' OR NEW.decision IS NOT NULL THEN
      RAISE EXCEPTION 'approval must begin pending' USING ERRCODE='22023';
    END IF;
    NEW.created_at:=clock_timestamp();
    NEW.expires_at:=NEW.created_at+NEW.expiry_seconds*interval '1 second';
  ELSE
    IF (to_jsonb(NEW)-ARRAY['state','decision','decided_by','decided_at','revoked_by','revoked_at','consumed_by','consumed_at'])
      IS DISTINCT FROM
      (to_jsonb(OLD)-ARRAY['state','decision','decided_by','decided_at','revoked_by','revoked_at','consumed_by','consumed_at']) OR
      NOT (OLD.state='pending' AND NEW.state IN ('approved','denied','revoked','expired') OR
           OLD.state='approved' AND NEW.state IN ('revoked','expired','consumed')) THEN
      RAISE EXCEPTION 'approval identity or terminal state is immutable' USING ERRCODE='22023';
    END IF;
    IF NEW.state IN ('approved','denied') THEN
      NEW.decision:=NEW.state;
      NEW.decided_at:=clock_timestamp();
    ELSIF ROW(NEW.decision,NEW.decided_by,NEW.decided_at) IS DISTINCT FROM ROW(OLD.decision,OLD.decided_by,OLD.decided_at) THEN
      RAISE EXCEPTION 'approval decision is immutable' USING ERRCODE='22023';
    END IF;
    IF NEW.state='revoked' THEN NEW.revoked_at:=clock_timestamp(); END IF;
    IF NEW.state='consumed' THEN NEW.consumed_at:=clock_timestamp(); END IF;
    IF NEW.state='expired' AND clock_timestamp()<OLD.expires_at THEN
      RAISE EXCEPTION 'approval has not expired' USING ERRCODE='22023';
    END IF;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM clockgrove.timeline_partitions p WHERE p.tenant_id=NEW.tenant_id
    AND p.world_id=NEW.world_id AND p.timeline_id=NEW.timeline_id AND p.space_id=NEW.space_id) THEN
    RAISE EXCEPTION 'approval scope unavailable' USING ERRCODE='22023';
  END IF;
  IF NEW.state IN ('approved','consumed') AND NOT EXISTS (SELECT 1 FROM clockgrove.timelines t
    WHERE t.tenant_id=NEW.tenant_id AND t.world_id=NEW.world_id AND t.timeline_id=NEW.timeline_id AND t.kind='live') THEN
    RAISE EXCEPTION 'preview cannot authorize effects' USING ERRCODE='CG012';
  END IF;
  IF NEW.arguments_artifact_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM clockgrove.artifact_references a
    WHERE a.tenant_id=NEW.tenant_id AND a.artifact_id=NEW.arguments_artifact_id AND a.world_id=NEW.world_id
      AND a.timeline_id=NEW.timeline_id AND a.space_id=NEW.space_id AND a.privacy_class='conversation'
      AND a.encryption='aes-256-gcm-v1') THEN
    RAISE EXCEPTION 'approval arguments require scoped encrypted artifact' USING ERRCODE='22023';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION clockgrove.guard_effect_attempt() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE intent clockgrove.effect_intents%ROWTYPE;
BEGIN
  SELECT * INTO intent FROM clockgrove.effect_intents WHERE tenant_id=NEW.tenant_id
    AND world_id=NEW.world_id AND timeline_id=NEW.timeline_id AND effect_id=NEW.effect_id FOR UPDATE;
  IF NOT FOUND OR intent.disposition<>'started' OR NEW.started_at<intent.created_at THEN
    RAISE EXCEPTION 'attempt requires started intent' USING ERRCODE='22023';
  END IF;
  IF TG_OP='UPDATE' THEN
    IF OLD.disposition='started' AND NEW.disposition='started'
       AND NEW.heartbeat_at IS DISTINCT FROM OLD.heartbeat_at THEN
      -- A beat is the database's own now: never backward, and never ahead to hold a lease open.
      IF NEW.heartbeat_at IS NULL OR NEW.heartbeat_at<coalesce(OLD.heartbeat_at,OLD.started_at)
         OR NEW.heartbeat_at>statement_timestamp()
         OR (to_jsonb(NEW)-'heartbeat_at') IS DISTINCT FROM (to_jsonb(OLD)-'heartbeat_at') THEN
        RAISE EXCEPTION 'attempt heartbeat may only move forward' USING ERRCODE='22023';
      END IF;
    ELSIF (to_jsonb(NEW)-'disposition'-'outcome_code'-'result_artifact_id'-'cost_microusd'-'ended_at') IS DISTINCT FROM
       (to_jsonb(OLD)-'disposition'-'outcome_code'-'result_artifact_id'-'cost_microusd'-'ended_at')
       OR OLD.disposition<>'started' OR NEW.disposition='started' THEN
      RAISE EXCEPTION 'attempt identity or terminal disposition is immutable' USING ERRCODE='22023';
    END IF;
  ELSIF NEW.disposition<>'started' THEN
    RAISE EXCEPTION 'attempt must start before completion' USING ERRCODE='22023';
  END IF;
  IF NEW.result_artifact_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM clockgrove.artifact_references a
    WHERE a.tenant_id=NEW.tenant_id AND a.artifact_id=NEW.result_artifact_id AND a.world_id=NEW.world_id
      AND a.timeline_id=NEW.timeline_id AND a.space_id=intent.space_id AND a.privacy_class='conversation'
      AND a.encryption='aes-256-gcm-v1') THEN
    RAISE EXCEPTION 'effect result requires scoped encrypted artifact' USING ERRCODE='22023';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION clockgrove.guard_effect_intent() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF (to_jsonb(NEW)-'disposition'-'outcome_code'-'ended_at') IS DISTINCT FROM
       (to_jsonb(OLD)-'disposition'-'outcome_code'-'ended_at') OR NOT (
         OLD.disposition='pending' AND NEW.disposition IN ('started','blocked','simulated','refused') OR
         OLD.disposition='started' AND NEW.disposition IN ('succeeded','failed','uncertain')) THEN
      RAISE EXCEPTION 'effect identity or terminal disposition is immutable' USING ERRCODE='22023';
    END IF;
    IF OLD.disposition='started' AND NOT EXISTS (SELECT 1 FROM clockgrove.effect_attempts a
      WHERE a.tenant_id=NEW.tenant_id AND a.world_id=NEW.world_id AND a.timeline_id=NEW.timeline_id
        AND a.effect_id=NEW.effect_id AND a.disposition=NEW.disposition
        AND a.outcome_code=NEW.outcome_code AND a.ended_at=NEW.ended_at) THEN
      RAISE EXCEPTION 'effect disposition requires recorded attempt' USING ERRCODE='22023';
    END IF;
  ELSIF NEW.disposition NOT IN ('pending','blocked','simulated','refused') THEN
    RAISE EXCEPTION 'effect must begin with an intent' USING ERRCODE='22023';
  END IF;
  IF NEW.disposition IN ('pending','started') AND NOT EXISTS (SELECT 1 FROM clockgrove.timelines t
    WHERE t.tenant_id=NEW.tenant_id AND t.world_id=NEW.world_id AND t.timeline_id=NEW.timeline_id AND t.kind='live') THEN
    RAISE EXCEPTION 'non-live effects must be blocked or simulated' USING ERRCODE='CG012';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM clockgrove.timeline_partitions p WHERE p.tenant_id=NEW.tenant_id
    AND p.world_id=NEW.world_id AND p.timeline_id=NEW.timeline_id AND p.space_id=NEW.space_id) THEN
    RAISE EXCEPTION 'effect space unavailable' USING ERRCODE='22023';
  END IF;
  IF NEW.run_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM clockgrove.agent_runs r
    WHERE r.tenant_id=NEW.tenant_id AND r.run_id=NEW.run_id AND r.world_id=NEW.world_id
      AND r.timeline_id=NEW.timeline_id AND r.space_id=NEW.space_id AND r.actor_id=NEW.actor_id
      AND r.principal_id=NEW.principal_id) THEN
    RAISE EXCEPTION 'effect run scope mismatch' USING ERRCODE='22023';
  END IF;
  IF NEW.arguments_artifact_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM clockgrove.artifact_references a
    WHERE a.tenant_id=NEW.tenant_id AND a.artifact_id=NEW.arguments_artifact_id AND a.world_id=NEW.world_id
      AND a.timeline_id=NEW.timeline_id AND a.space_id=NEW.space_id AND a.privacy_class='conversation'
      AND a.encryption='aes-256-gcm-v1') THEN
    RAISE EXCEPTION 'effect arguments require scoped encrypted artifact' USING ERRCODE='22023';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION clockgrove.guard_effect_resolution() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE intent clockgrove.effect_intents%ROWTYPE;
BEGIN
  SELECT * INTO intent FROM clockgrove.effect_intents WHERE tenant_id=NEW.tenant_id
    AND world_id=NEW.world_id AND timeline_id=NEW.timeline_id AND effect_id=NEW.effect_id FOR UPDATE;
  IF NOT FOUND OR intent.disposition<>'uncertain' OR intent.space_id<>NEW.space_id OR
    NOT EXISTS (SELECT 1 FROM clockgrove.effect_attempts a WHERE a.tenant_id=NEW.tenant_id
      AND a.world_id=NEW.world_id AND a.timeline_id=NEW.timeline_id AND a.effect_id=NEW.effect_id
      AND a.attempt_id=NEW.attempt_id AND a.disposition='uncertain') THEN
    RAISE EXCEPTION 'resolution requires scoped terminal uncertainty' USING ERRCODE='22023';
  END IF;
  NEW.resolved_at:=clock_timestamp();
  RETURN NEW;
END $$;

CREATE FUNCTION clockgrove.guard_preview_effect_dispatch() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.channel = 'external-effects' AND NOT EXISTS (
    SELECT 1 FROM clockgrove.timelines AS timeline
     WHERE timeline.tenant_id = NEW.tenant_id
       AND timeline.world_id = NEW.world_id
       AND timeline.timeline_id = NEW.timeline_id
       AND timeline.kind = 'live'
  ) THEN
    RAISE EXCEPTION 'external effects are recorded only on live timelines' USING ERRCODE = 'CG012';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TABLE clockgrove.effect_approvals (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    approval_id text NOT NULL,
    effect_id text NOT NULL,
    principal_id text NOT NULL,
    approver_principal_id text NOT NULL,
    arguments_hash text NOT NULL,
    effect_hash text NOT NULL,
    arguments_artifact_id text,
    privacy_class text DEFAULT 'conversation'::text NOT NULL,
    expiry_seconds integer DEFAULT 600 NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    state text DEFAULT 'pending'::text NOT NULL,
    decision text,
    decided_by text,
    decided_at timestamp with time zone,
    revoked_by text,
    revoked_at timestamp with time zone,
    consumed_by text,
    consumed_at timestamp with time zone,
    CONSTRAINT effect_approvals_approval_id_check CHECK (((octet_length(approval_id) >= 1) AND (octet_length(approval_id) <= 1024))),
    CONSTRAINT effect_approvals_arguments_hash_check CHECK ((arguments_hash ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT effect_approvals_check CHECK ((isfinite(created_at) AND isfinite(expires_at) AND (expires_at = (created_at + ((expiry_seconds)::double precision * '00:00:01'::interval))))),
    CONSTRAINT effect_approvals_check1 CHECK ((((decision IS NULL) AND (decided_by IS NULL) AND (decided_at IS NULL)) OR ((decision IS NOT NULL) AND (decided_by IS NOT NULL) AND (decided_by = approver_principal_id) AND (decided_at IS NOT NULL) AND isfinite(decided_at) AND (decided_at >= created_at) AND (decided_at < expires_at)))),
    CONSTRAINT effect_approvals_check2 CHECK (((((state = 'pending'::text) AND (decision IS NULL)) OR ((state = ANY (ARRAY['approved'::text, 'consumed'::text])) AND (decision = 'approved'::text)) OR ((state = 'denied'::text) AND (decision = 'denied'::text)) OR ((state = ANY (ARRAY['revoked'::text, 'expired'::text])) AND ((decision IS NULL) OR (decision = 'approved'::text)))) IS TRUE)),
    CONSTRAINT effect_approvals_check3 CHECK ((((state = 'revoked'::text) AND (revoked_by IS NOT NULL) AND (revoked_by = approver_principal_id) AND (revoked_at IS NOT NULL) AND isfinite(revoked_at) AND (revoked_at >= created_at) AND (revoked_at < expires_at)) OR ((state <> 'revoked'::text) AND (revoked_by IS NULL) AND (revoked_at IS NULL)))),
    CONSTRAINT effect_approvals_check4 CHECK ((((state = 'consumed'::text) AND (consumed_by IS NOT NULL) AND (consumed_by = principal_id) AND (consumed_at IS NOT NULL) AND isfinite(consumed_at) AND (consumed_at >= decided_at) AND (consumed_at < expires_at)) OR ((state <> 'consumed'::text) AND (consumed_by IS NULL) AND (consumed_at IS NULL)))),
    CONSTRAINT effect_approvals_decision_check CHECK ((decision = ANY (ARRAY['approved'::text, 'denied'::text]))),
    CONSTRAINT effect_approvals_effect_hash_check CHECK ((effect_hash ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT effect_approvals_effect_id_check CHECK (((octet_length(effect_id) >= 1) AND (octet_length(effect_id) <= 1024))),
    CONSTRAINT effect_approvals_expiry_seconds_check CHECK ((expiry_seconds > 0)),
    CONSTRAINT effect_approvals_privacy_class_check CHECK ((privacy_class = 'conversation'::text)),
    CONSTRAINT effect_approvals_state_check CHECK ((state = ANY (ARRAY['pending'::text, 'approved'::text, 'denied'::text, 'revoked'::text, 'expired'::text, 'consumed'::text])))
);

ALTER TABLE ONLY clockgrove.effect_approvals FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.effect_attempts (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    effect_id text NOT NULL,
    attempt_id text NOT NULL,
    disposition text DEFAULT 'started'::text NOT NULL,
    outcome_code text,
    result_artifact_id text,
    privacy_class text DEFAULT 'conversation'::text NOT NULL,
    cost_microusd bigint,
    started_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    ended_at timestamp with time zone,
    heartbeat_at timestamp with time zone,
    CONSTRAINT effect_attempts_attempt_id_check CHECK (((octet_length(attempt_id) >= 1) AND (octet_length(attempt_id) <= 1024))),
    CONSTRAINT effect_attempts_check CHECK ((isfinite(started_at) AND ((ended_at IS NULL) OR (isfinite(ended_at) AND (ended_at >= started_at))))),
    CONSTRAINT effect_attempts_check1 CHECK (((disposition = 'started'::text) = (ended_at IS NULL))),
    CONSTRAINT effect_attempts_check2 CHECK (((disposition = 'started'::text) = (outcome_code IS NULL))),
    CONSTRAINT effect_attempts_check3 CHECK (((disposition <> 'started'::text) OR ((result_artifact_id IS NULL) AND (cost_microusd IS NULL)))),
    CONSTRAINT effect_attempts_check4 CHECK (((disposition <> 'succeeded'::text) OR (result_artifact_id IS NOT NULL))),
    CONSTRAINT effect_attempts_check5 CHECK (((heartbeat_at IS NULL) OR (isfinite(heartbeat_at) AND (heartbeat_at >= started_at)))),
    CONSTRAINT effect_attempts_cost_microusd_check CHECK (((cost_microusd >= 0) AND (cost_microusd <= '9007199254740991'::bigint))),
    CONSTRAINT effect_attempts_disposition_check CHECK ((disposition = ANY (ARRAY['started'::text, 'succeeded'::text, 'failed'::text, 'uncertain'::text]))),
    CONSTRAINT effect_attempts_outcome_code_check CHECK ((outcome_code ~ '^[a-z_]{1,64}$'::text)),
    CONSTRAINT effect_attempts_privacy_class_check CHECK ((privacy_class = 'conversation'::text))
);

ALTER TABLE ONLY clockgrove.effect_attempts FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.effect_intents (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    effect_id text NOT NULL,
    idempotency_key text NOT NULL,
    actor_id text NOT NULL,
    principal_id text NOT NULL,
    run_id text,
    call_id text NOT NULL,
    capability_id text NOT NULL,
    grant_id text NOT NULL,
    policy_version text NOT NULL,
    arguments_hash text NOT NULL,
    arguments_artifact_id text,
    privacy_class text DEFAULT 'conversation'::text NOT NULL,
    reserved_microusd bigint NOT NULL,
    disposition text DEFAULT 'pending'::text NOT NULL,
    outcome_code text,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    ended_at timestamp with time zone,
    CONSTRAINT effect_intents_actor_id_check CHECK (((octet_length(actor_id) >= 1) AND (octet_length(actor_id) <= 1024))),
    CONSTRAINT effect_intents_arguments_hash_check CHECK ((arguments_hash ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT effect_intents_call_id_check CHECK (((octet_length(call_id) >= 1) AND (octet_length(call_id) <= 1024))),
    CONSTRAINT effect_intents_capability_id_check CHECK (((octet_length(capability_id) >= 1) AND (octet_length(capability_id) <= 4096))),
    CONSTRAINT effect_intents_check CHECK ((isfinite(created_at) AND ((ended_at IS NULL) OR (isfinite(ended_at) AND (ended_at >= created_at))))),
    CONSTRAINT effect_intents_check1 CHECK (((disposition = ANY (ARRAY['pending'::text, 'started'::text])) = (ended_at IS NULL))),
    CONSTRAINT effect_intents_check2 CHECK (((disposition = ANY (ARRAY['pending'::text, 'started'::text])) = (outcome_code IS NULL))),
    CONSTRAINT effect_intents_disposition_check CHECK ((disposition = ANY (ARRAY['pending'::text, 'started'::text, 'succeeded'::text, 'failed'::text, 'uncertain'::text, 'blocked'::text, 'simulated'::text, 'refused'::text]))),
    CONSTRAINT effect_intents_effect_id_check CHECK (((octet_length(effect_id) >= 1) AND (octet_length(effect_id) <= 1024))),
    CONSTRAINT effect_intents_grant_id_check CHECK (((octet_length(grant_id) >= 1) AND (octet_length(grant_id) <= 1024))),
    CONSTRAINT effect_intents_idempotency_key_check CHECK (((octet_length(idempotency_key) >= 1) AND (octet_length(idempotency_key) <= 1024))),
    CONSTRAINT effect_intents_outcome_code_check CHECK ((outcome_code ~ '^[a-z_]{1,64}$'::text)),
    CONSTRAINT effect_intents_policy_version_check CHECK (((octet_length(policy_version) >= 1) AND (octet_length(policy_version) <= 1024))),
    CONSTRAINT effect_intents_privacy_class_check CHECK ((privacy_class = 'conversation'::text)),
    CONSTRAINT effect_intents_reserved_microusd_check CHECK (((reserved_microusd >= 0) AND (reserved_microusd <= '9007199254740991'::bigint))),
    CONSTRAINT effect_intents_run_id_check CHECK (((octet_length(run_id) >= 1) AND (octet_length(run_id) <= 1024)))
);

ALTER TABLE ONLY clockgrove.effect_intents FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.effect_resolutions (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    effect_id text NOT NULL,
    space_id text NOT NULL,
    attempt_id text NOT NULL,
    resolved_by text NOT NULL,
    disposition text NOT NULL,
    resolved_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT effect_resolutions_attempt_id_check CHECK (((octet_length(attempt_id) >= 1) AND (octet_length(attempt_id) <= 1024))),
    CONSTRAINT effect_resolutions_disposition_check CHECK ((disposition = ANY (ARRAY['done'::text, 'failed'::text]))),
    CONSTRAINT effect_resolutions_resolved_at_check CHECK (isfinite(resolved_at)),
    CONSTRAINT effect_resolutions_resolved_by_check CHECK (((octet_length(resolved_by) >= 1) AND (octet_length(resolved_by) <= 1024)))
);

ALTER TABLE ONLY clockgrove.effect_resolutions FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.model_breaker_transitions (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    session_id text NOT NULL,
    run_id text NOT NULL,
    call_id text NOT NULL,
    ordinal smallint NOT NULL,
    route_id text NOT NULL,
    alias text NOT NULL,
    from_state text NOT NULL,
    to_state text NOT NULL,
    consecutive_failures integer NOT NULL,
    recorded_at timestamp with time zone NOT NULL,
    CONSTRAINT model_breaker_transitions_alias_check CHECK (((octet_length(alias) >= 1) AND (octet_length(alias) <= 256))),
    CONSTRAINT model_breaker_transitions_call_id_check CHECK (((octet_length(call_id) >= 1) AND (octet_length(call_id) <= 1024))),
    CONSTRAINT model_breaker_transitions_check CHECK (((to_state = ANY (ARRAY['closed'::text, 'open'::text, 'half_open'::text])) AND (to_state <> from_state))),
    CONSTRAINT model_breaker_transitions_consecutive_failures_check CHECK ((consecutive_failures >= 0)),
    CONSTRAINT model_breaker_transitions_from_state_check CHECK ((from_state = ANY (ARRAY['closed'::text, 'open'::text, 'half_open'::text]))),
    CONSTRAINT model_breaker_transitions_ordinal_check CHECK (((ordinal >= 0) AND (ordinal <= 15))),
    CONSTRAINT model_breaker_transitions_recorded_at_check CHECK (isfinite(recorded_at)),
    CONSTRAINT model_breaker_transitions_route_id_check CHECK (((octet_length(route_id) >= 1) AND (octet_length(route_id) <= 256)))
);

ALTER TABLE ONLY clockgrove.model_breaker_transitions FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY clockgrove.effect_approvals
    ADD CONSTRAINT effect_approvals_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, approval_id);

ALTER TABLE ONLY clockgrove.effect_attempts
    ADD CONSTRAINT effect_attempts_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, effect_id);

ALTER TABLE ONLY clockgrove.effect_attempts
    ADD CONSTRAINT effect_attempts_tenant_id_world_id_timeline_id_attempt_id_key UNIQUE (tenant_id, world_id, timeline_id, attempt_id);

ALTER TABLE ONLY clockgrove.effect_intents
    ADD CONSTRAINT effect_intents_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, effect_id);

ALTER TABLE ONLY clockgrove.effect_intents
    ADD CONSTRAINT effect_intents_tenant_id_world_id_timeline_id_call_id_key UNIQUE (tenant_id, world_id, timeline_id, call_id);

ALTER TABLE ONLY clockgrove.effect_intents
    ADD CONSTRAINT effect_intents_tenant_id_world_id_timeline_id_idempotency_k_key UNIQUE (tenant_id, world_id, timeline_id, idempotency_key);

ALTER TABLE ONLY clockgrove.effect_resolutions
    ADD CONSTRAINT effect_resolutions_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, effect_id);

ALTER TABLE ONLY clockgrove.model_breaker_transitions
    ADD CONSTRAINT model_breaker_transitions_pkey PRIMARY KEY (tenant_id, call_id, ordinal);

CREATE INDEX model_breaker_transitions_run ON clockgrove.model_breaker_transitions USING btree (tenant_id, run_id, recorded_at, ordinal);

CREATE TRIGGER effect_approval_guard BEFORE INSERT OR UPDATE ON clockgrove.effect_approvals FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_effect_approval();

CREATE TRIGGER effect_approvals_no_delete BEFORE DELETE OR TRUNCATE ON clockgrove.effect_approvals FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER effect_attempt_guard BEFORE INSERT OR UPDATE ON clockgrove.effect_attempts FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_effect_attempt();

CREATE TRIGGER effect_attempts_no_delete BEFORE DELETE OR TRUNCATE ON clockgrove.effect_attempts FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER effect_intent_guard BEFORE INSERT OR UPDATE ON clockgrove.effect_intents FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_effect_intent();

CREATE TRIGGER effect_intents_no_delete BEFORE DELETE OR TRUNCATE ON clockgrove.effect_intents FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER effect_resolution_guard BEFORE INSERT ON clockgrove.effect_resolutions FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_effect_resolution();

CREATE TRIGGER effect_resolutions_immutable BEFORE DELETE OR UPDATE OR TRUNCATE ON clockgrove.effect_resolutions FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER event_dispatches_preview_effect_policy BEFORE INSERT ON clockgrove.event_dispatches FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_preview_effect_dispatch();

CREATE TRIGGER model_breaker_transitions_guard BEFORE INSERT ON clockgrove.model_breaker_transitions FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_breaker_transition();

CREATE TRIGGER model_breaker_transitions_immutable BEFORE DELETE OR UPDATE OR TRUNCATE ON clockgrove.model_breaker_transitions FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

ALTER TABLE ONLY clockgrove.effect_approvals
    ADD CONSTRAINT effect_approvals_tenant_id_approver_principal_id_fkey FOREIGN KEY (tenant_id, approver_principal_id) REFERENCES clockgrove.tenant_principals(tenant_id, principal_id);

ALTER TABLE ONLY clockgrove.effect_approvals
    ADD CONSTRAINT effect_approvals_tenant_id_arguments_artifact_id_privacy_c_fkey FOREIGN KEY (tenant_id, arguments_artifact_id, privacy_class) REFERENCES clockgrove.artifact_references(tenant_id, artifact_id, privacy_class);

ALTER TABLE ONLY clockgrove.effect_approvals
    ADD CONSTRAINT effect_approvals_tenant_id_principal_id_fkey FOREIGN KEY (tenant_id, principal_id) REFERENCES clockgrove.tenant_principals(tenant_id, principal_id);

ALTER TABLE ONLY clockgrove.effect_approvals
    ADD CONSTRAINT effect_approvals_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

ALTER TABLE ONLY clockgrove.effect_attempts
    ADD CONSTRAINT effect_attempts_tenant_id_result_artifact_id_privacy_class_fkey FOREIGN KEY (tenant_id, result_artifact_id, privacy_class) REFERENCES clockgrove.artifact_references(tenant_id, artifact_id, privacy_class);

ALTER TABLE ONLY clockgrove.effect_attempts
    ADD CONSTRAINT effect_attempts_tenant_id_world_id_timeline_id_effect_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id, effect_id) REFERENCES clockgrove.effect_intents(tenant_id, world_id, timeline_id, effect_id);

ALTER TABLE ONLY clockgrove.effect_intents
    ADD CONSTRAINT effect_intents_tenant_id_arguments_artifact_id_privacy_cla_fkey FOREIGN KEY (tenant_id, arguments_artifact_id, privacy_class) REFERENCES clockgrove.artifact_references(tenant_id, artifact_id, privacy_class);

ALTER TABLE ONLY clockgrove.effect_intents
    ADD CONSTRAINT effect_intents_tenant_id_principal_id_fkey FOREIGN KEY (tenant_id, principal_id) REFERENCES clockgrove.tenant_principals(tenant_id, principal_id);

ALTER TABLE ONLY clockgrove.effect_intents
    ADD CONSTRAINT effect_intents_tenant_id_run_id_fkey FOREIGN KEY (tenant_id, run_id) REFERENCES clockgrove.agent_runs(tenant_id, run_id);

ALTER TABLE ONLY clockgrove.effect_intents
    ADD CONSTRAINT effect_intents_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

ALTER TABLE ONLY clockgrove.effect_resolutions
    ADD CONSTRAINT effect_resolutions_tenant_id_resolved_by_fkey FOREIGN KEY (tenant_id, resolved_by) REFERENCES clockgrove.tenant_principals(tenant_id, principal_id);

ALTER TABLE ONLY clockgrove.effect_resolutions
    ADD CONSTRAINT effect_resolutions_tenant_id_world_id_timeline_id_attempt__fkey FOREIGN KEY (tenant_id, world_id, timeline_id, attempt_id) REFERENCES clockgrove.effect_attempts(tenant_id, world_id, timeline_id, attempt_id);

ALTER TABLE ONLY clockgrove.effect_resolutions
    ADD CONSTRAINT effect_resolutions_tenant_id_world_id_timeline_id_effect_i_fkey FOREIGN KEY (tenant_id, world_id, timeline_id, effect_id) REFERENCES clockgrove.effect_attempts(tenant_id, world_id, timeline_id, effect_id);

ALTER TABLE ONLY clockgrove.model_breaker_transitions
    ADD CONSTRAINT model_breaker_transitions_tenant_id_run_id_fkey FOREIGN KEY (tenant_id, run_id) REFERENCES clockgrove.agent_runs(tenant_id, run_id);

CREATE POLICY breaker_reader ON clockgrove.model_breaker_transitions FOR SELECT USING ((clockgrove.runtime_can_access(tenant_id, 'operator_evidence'::text) OR clockgrove.runtime_conversation_participant(tenant_id, session_id)));

CREATE POLICY breaker_writer ON clockgrove.model_breaker_transitions FOR INSERT WITH CHECK (clockgrove.runtime_conversation_participant(tenant_id, session_id));

ALTER TABLE clockgrove.effect_approvals ENABLE ROW LEVEL SECURITY;

CREATE POLICY effect_attempt_operator ON clockgrove.effect_attempts FOR SELECT USING ((EXISTS ( SELECT 1
   FROM clockgrove.effect_intents i
  WHERE ((i.tenant_id = effect_attempts.tenant_id) AND (i.world_id = effect_attempts.world_id) AND (i.timeline_id = effect_attempts.timeline_id) AND (i.effect_id = effect_attempts.effect_id)))));

ALTER TABLE clockgrove.effect_attempts ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.effect_intents ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.effect_resolutions ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.model_breaker_transitions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON FUNCTION clockgrove.effect_muted(mute_tenant text, mute_world text, mute_timeline text, mute_effect text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.effect_muted(mute_tenant text, mute_world text, mute_timeline text, mute_effect text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.guard_breaker_transition() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_effect_approval() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_effect_attempt() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_effect_intent() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_effect_resolution() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_preview_effect_dispatch() FROM PUBLIC;

GRANT SELECT ON TABLE clockgrove.effect_approvals TO clockgrove_runtime;

GRANT SELECT ON TABLE clockgrove.effect_attempts TO clockgrove_runtime;

GRANT SELECT ON TABLE clockgrove.effect_intents TO clockgrove_runtime;

GRANT SELECT ON TABLE clockgrove.effect_resolutions TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.model_breaker_transitions TO clockgrove_runtime;

-- Hold the scope's counter lock until commit, so no later settlement can
-- become visible first. Keep the counter even when moderation evidence expires.
CREATE TABLE clockgrove.model_delivery_heads (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    head bigint NOT NULL CHECK (head > 0),
    PRIMARY KEY (tenant_id, world_id, timeline_id, space_id),
    FOREIGN KEY (tenant_id, world_id, timeline_id)
        REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id)
);
ALTER TABLE clockgrove.model_delivery_heads ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.model_delivery_heads FORCE ROW LEVEL SECURITY;

-- A background job can reuse its gateway call ID on a later invocation.
CREATE TABLE clockgrove.feature_model_calls (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL CHECK (octet_length(space_id) BETWEEN 1 AND 1024),
    session_id text,
    run_id text,
    actor_id text,
    call_id text NOT NULL CHECK (octet_length(call_id) BETWEEN 1 AND 1024),
    delivery_position bigint NOT NULL,
    invocation_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    trace_id text NOT NULL CHECK (trace_id ~ '^[0-9a-f]{32}$' AND trace_id <> repeat('0', 32)),
    command_id text CHECK (octet_length(command_id) BETWEEN 1 AND 1024),
    recorded_at timestamptz DEFAULT clock_timestamp() NOT NULL CHECK (isfinite(recorded_at)),
    evidence jsonb NOT NULL,
    FOREIGN KEY (tenant_id, world_id, timeline_id)
        REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id),
    CHECK ((evidence->>'feature' NOT IN ('', 'talk') AND
            evidence->>'requestSha256' ~ '^[0-9a-f]{64}$' AND
            jsonb_array_length(evidence->'attempts') BETWEEN 0 AND 8) IS TRUE)
);

CREATE INDEX feature_model_calls_delivery ON clockgrove.feature_model_calls
    (tenant_id, world_id, timeline_id, space_id, delivery_position);
CREATE INDEX feature_model_calls_time ON clockgrove.feature_model_calls
    (tenant_id, world_id, timeline_id, space_id, recorded_at DESC, call_id DESC, invocation_id DESC);
CREATE INDEX feature_model_calls_trace ON clockgrove.feature_model_calls (tenant_id, trace_id);
CREATE INDEX feature_model_calls_run ON clockgrove.feature_model_calls (tenant_id, run_id)
    WHERE run_id IS NOT NULL;
CREATE INDEX feature_model_calls_command ON clockgrove.feature_model_calls (tenant_id, command_id)
    WHERE command_id IS NOT NULL;

CREATE INDEX feature_model_calls_moderation_session ON clockgrove.feature_model_calls (tenant_id, session_id)
    WHERE evidence->>'feature' IN ('moderation-shadow', 'crisis-referral');

-- Gateway accounting commits independently of the judgement and can finish after deletion.
CREATE FUNCTION clockgrove.check_moderation_call_session() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('moderation-session:'||NEW.tenant_id||':'||NEW.session_id,0));
  IF NEW.session_id IS NULL OR EXISTS (SELECT 1 FROM clockgrove.conversation_sessions s
    WHERE s.tenant_id=NEW.tenant_id AND s.session_id=NEW.session_id AND s.state='deleted') THEN
    RAISE EXCEPTION 'moderation call session unavailable' USING ERRCODE='42501';
  END IF;
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION clockgrove.check_moderation_call_session() FROM PUBLIC;
CREATE TRIGGER feature_model_calls_moderation_session_check AFTER INSERT ON clockgrove.feature_model_calls
    FOR EACH ROW WHEN (NEW.evidence->>'feature' IN ('moderation-shadow', 'crisis-referral'))
    EXECUTE FUNCTION clockgrove.check_moderation_call_session();
CREATE TRIGGER feature_model_calls_no_delete BEFORE DELETE ON clockgrove.feature_model_calls
    FOR EACH ROW WHEN ((OLD.evidence->>'feature' IN ('moderation-shadow', 'crisis-referral')) IS NOT TRUE
                       OR current_setting('clockgrove.moderation_retention', true) IS DISTINCT FROM 'purge')
    EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER feature_model_calls_immutable BEFORE UPDATE OR TRUNCATE
    ON clockgrove.feature_model_calls FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();
ALTER TABLE clockgrove.feature_model_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.feature_model_calls FORCE ROW LEVEL SECURITY;
CREATE POLICY feature_model_call_reader ON clockgrove.feature_model_calls FOR SELECT
    USING (clockgrove.runtime_can_access(tenant_id, 'operator_evidence'));
CREATE POLICY feature_model_call_writer ON clockgrove.feature_model_calls FOR INSERT
    WITH CHECK (clockgrove.runtime_can_access(tenant_id, 'operator_evidence')
                AND clockgrove.runtime_principal_id() = 'system:world:' || world_id);
GRANT SELECT,INSERT ON TABLE clockgrove.feature_model_calls TO clockgrove_runtime;

-- Talk accounting follows the run step limit (07_actors) and MAX_ALIAS_ROUTES.
CREATE TABLE clockgrove.model_calls (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    session_id text NOT NULL,
    run_id text NOT NULL,
    actor_id text NOT NULL,
    call_id text NOT NULL CHECK (octet_length(call_id) BETWEEN 1 AND 1024),
    trace_id text NOT NULL CHECK (trace_id ~ '^[0-9a-f]{32}$' AND trace_id <> repeat('0', 32)),
    command_id text CHECK (octet_length(command_id) BETWEEN 1 AND 1024),
    recorded_at timestamptz DEFAULT clock_timestamp() NOT NULL CHECK (isfinite(recorded_at)),
    delivery_position bigint,
    evidence jsonb,
    PRIMARY KEY (tenant_id, call_id),
    FOREIGN KEY (tenant_id, run_id) REFERENCES clockgrove.agent_runs(tenant_id, run_id),
    CHECK (evidence IS NULL OR (evidence->>'feature' = 'talk' AND
            evidence->>'requestSha256' ~ '^[0-9a-f]{64}$' AND
            jsonb_array_length(evidence->'attempts') BETWEEN 0 AND 8) IS TRUE)
);

CREATE INDEX model_calls_delivery ON clockgrove.model_calls
    (tenant_id, world_id, delivery_position) WHERE evidence IS NOT NULL;
CREATE INDEX model_calls_time ON clockgrove.model_calls (tenant_id, world_id, recorded_at DESC, call_id DESC);
CREATE INDEX model_calls_run ON clockgrove.model_calls (tenant_id, run_id, recorded_at DESC, call_id DESC);
CREATE INDEX model_calls_trace ON clockgrove.model_calls (tenant_id, trace_id, recorded_at DESC, call_id DESC);
CREATE INDEX model_calls_command ON clockgrove.model_calls (tenant_id, command_id, recorded_at DESC, call_id DESC)
    WHERE command_id IS NOT NULL;

CREATE FUNCTION clockgrove.guard_model_call() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  PERFORM 1 FROM clockgrove.agent_runs
   WHERE tenant_id = NEW.tenant_id AND run_id = NEW.run_id AND session_id = NEW.session_id
     AND world_id = NEW.world_id AND actor_id = NEW.actor_id AND status = 'running' FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'a model call belongs to a running run of its actor and session'
      USING ERRCODE = 'CG020';
  END IF;
  IF (SELECT count(*) FROM clockgrove.model_calls
       WHERE tenant_id = NEW.tenant_id AND run_id = NEW.run_id) >= 32 THEN
    RAISE EXCEPTION 'run model call limit reached' USING ERRCODE = 'CG021';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION clockgrove.guard_model_call() FROM PUBLIC;
CREATE TRIGGER model_calls_guard BEFORE INSERT ON clockgrove.model_calls
    FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_model_call();
CREATE TRIGGER model_calls_settled BEFORE UPDATE ON clockgrove.model_calls
    FOR EACH ROW WHEN (OLD.evidence IS NOT NULL) EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER model_calls_immutable BEFORE DELETE OR TRUNCATE ON clockgrove.model_calls
    FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

ALTER TABLE clockgrove.model_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.model_calls FORCE ROW LEVEL SECURITY;
CREATE POLICY model_call_reader ON clockgrove.model_calls FOR SELECT
    USING (clockgrove.runtime_can_access(tenant_id, 'operator_evidence'));
CREATE POLICY model_call_writer ON clockgrove.model_calls FOR INSERT
    WITH CHECK (clockgrove.runtime_conversation_participant(tenant_id, session_id));
GRANT SELECT,INSERT ON TABLE clockgrove.model_calls TO clockgrove_runtime;

CREATE FUNCTION clockgrove.assign_model_delivery_position() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  timeline text;
  space text;
BEGIN
  IF NEW.evidence IS NULL THEN
    NEW.delivery_position := NULL;
    RETURN NEW;
  END IF;
  IF TG_TABLE_NAME = 'model_calls' THEN
    SELECT r.timeline_id, r.space_id INTO STRICT timeline, space
      FROM clockgrove.agent_runs r
     WHERE r.tenant_id = NEW.tenant_id AND r.world_id = NEW.world_id AND r.run_id = NEW.run_id;
  ELSE
    timeline := NEW.timeline_id;
    space := NEW.space_id;
  END IF;
  INSERT INTO clockgrove.model_delivery_heads AS h (tenant_id, world_id, timeline_id, space_id, head)
    VALUES (NEW.tenant_id, NEW.world_id, timeline, space, 1)
    ON CONFLICT (tenant_id, world_id, timeline_id, space_id)
    DO UPDATE SET head = h.head + 1
    RETURNING head INTO NEW.delivery_position;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION clockgrove.assign_model_delivery_position() FROM PUBLIC;
CREATE TRIGGER model_calls_position BEFORE INSERT OR UPDATE ON clockgrove.model_calls
    FOR EACH ROW EXECUTE FUNCTION clockgrove.assign_model_delivery_position();
CREATE TRIGGER feature_model_calls_position BEFORE INSERT ON clockgrove.feature_model_calls
    FOR EACH ROW EXECUTE FUNCTION clockgrove.assign_model_delivery_position();

-- Participants can finish a bound call without gaining SELECT on operator evidence.
CREATE FUNCTION clockgrove.settle_model_call(t text, s text, r text, c text, result jsonb) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  UPDATE clockgrove.model_calls
     SET evidence = result, recorded_at = clock_timestamp()
   WHERE tenant_id = t AND session_id = s AND run_id = r AND call_id = c
     AND evidence IS NULL AND result IS NOT NULL
     AND clockgrove.runtime_conversation_participant(t, s);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no pending model call for this participant' USING ERRCODE = 'CG020';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.settle_model_call(text,text,text,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.settle_model_call(text,text,text,text,jsonb) TO clockgrove_runtime;

-- Model decisions can precede a Talk run or belong to a background job.
CREATE TABLE clockgrove.decision_calls (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    partition_id text NOT NULL,
    space_id text NOT NULL,
    actor_id text NOT NULL,
    session_id text,
    run_id text,
    trace_id text,
    command_id text,
    call_id text NOT NULL,
    artifact_id text NOT NULL,
    privacy_class text NOT NULL CHECK (privacy_class IN ('conversation','private_cognition')),
    alias text NOT NULL,
    policy_version text NOT NULL,
    model text NOT NULL,
    outcome text NOT NULL,
    request_sha256 text NOT NULL CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
    recorded_at timestamptz DEFAULT clock_timestamp() NOT NULL CHECK (isfinite(recorded_at)),
    PRIMARY KEY (tenant_id, artifact_id),
    FOREIGN KEY (tenant_id, world_id, timeline_id, session_id)
      REFERENCES clockgrove.conversation_sessions(tenant_id, world_id, timeline_id, session_id),
    FOREIGN KEY (tenant_id, artifact_id, world_id, timeline_id, partition_id, space_id, privacy_class)
      REFERENCES clockgrove.artifact_references(tenant_id, artifact_id, world_id, timeline_id, partition_id, space_id, privacy_class)
);
CREATE INDEX decision_calls_scope ON clockgrove.decision_calls
    (tenant_id, world_id, timeline_id, space_id, recorded_at DESC, artifact_id DESC);
CREATE INDEX decision_calls_session ON clockgrove.decision_calls (tenant_id, session_id)
    WHERE session_id IS NOT NULL;
ALTER TABLE clockgrove.decision_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.decision_calls FORCE ROW LEVEL SECURITY;
CREATE POLICY decision_reader ON clockgrove.decision_calls FOR SELECT
    USING (clockgrove.runtime_can_access(tenant_id, 'operator_evidence'));
CREATE POLICY decision_writer ON clockgrove.decision_calls FOR INSERT
    WITH CHECK (clockgrove.runtime_can_access(tenant_id, privacy_class) AND
      CASE WHEN session_id IS NULL THEN
        clockgrove.runtime_principal_id() = 'system:world:' || world_id
      ELSE EXISTS (
        SELECT 1 FROM clockgrove.conversation_sessions s
          WHERE s.tenant_id = decision_calls.tenant_id AND s.session_id = decision_calls.session_id
            AND s.space_id = decision_calls.space_id AND s.partition_id = decision_calls.partition_id
            AND s.actor_id = decision_calls.actor_id AND s.state <> 'deleted'
          FOR SHARE
      ) END);
GRANT SELECT,INSERT ON TABLE clockgrove.decision_calls TO clockgrove_runtime;

CREATE TABLE clockgrove.decision_call_recoveries (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    partition_id text NOT NULL,
    space_id text NOT NULL,
    actor_id text NOT NULL,
    session_id text,
    run_id text,
    trace_id text,
    command_id text,
    call_id text NOT NULL,
    artifact_id text NOT NULL,
    privacy_class text NOT NULL CHECK (privacy_class IN ('conversation','private_cognition')),
    alias text NOT NULL,
    policy_version text NOT NULL,
    model text NOT NULL,
    outcome text NOT NULL,
    request_sha256 text NOT NULL CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
    recorded_at timestamptz DEFAULT clock_timestamp() NOT NULL CHECK (isfinite(recorded_at)),
    PRIMARY KEY (tenant_id, artifact_id),
    FOREIGN KEY (tenant_id, world_id, timeline_id, session_id)
      REFERENCES clockgrove.conversation_sessions(tenant_id, world_id, timeline_id, session_id),
    FOREIGN KEY (tenant_id, artifact_id, world_id, timeline_id, partition_id, space_id, privacy_class)
      REFERENCES clockgrove.artifact_references(tenant_id, artifact_id, world_id, timeline_id, partition_id, space_id, privacy_class)
);
CREATE INDEX decision_call_recoveries_scope ON clockgrove.decision_call_recoveries
    (tenant_id, world_id, timeline_id, space_id, recorded_at DESC, artifact_id DESC);
CREATE INDEX decision_call_recoveries_session ON clockgrove.decision_call_recoveries (tenant_id, session_id)
    WHERE session_id IS NOT NULL;
ALTER TABLE clockgrove.decision_call_recoveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.decision_call_recoveries FORCE ROW LEVEL SECURITY;
CREATE POLICY decision_reader ON clockgrove.decision_call_recoveries FOR SELECT
    USING (clockgrove.runtime_can_access(tenant_id, 'operator_evidence'));
CREATE POLICY decision_writer ON clockgrove.decision_call_recoveries FOR INSERT
    WITH CHECK (clockgrove.runtime_can_access(tenant_id, privacy_class) AND
      CASE WHEN session_id IS NULL THEN
        clockgrove.runtime_principal_id() = 'system:world:' || world_id
      ELSE EXISTS (
        SELECT 1 FROM clockgrove.conversation_sessions s
          WHERE s.tenant_id = decision_call_recoveries.tenant_id AND s.session_id = decision_call_recoveries.session_id
            AND s.space_id = decision_call_recoveries.space_id AND s.partition_id = decision_call_recoveries.partition_id
            AND s.actor_id = decision_call_recoveries.actor_id AND s.state <> 'deleted'
          FOR SHARE
      ) END);
GRANT SELECT,INSERT ON TABLE clockgrove.decision_call_recoveries TO clockgrove_runtime;

-- The participant-only session policy cannot be used by an operator to filter deleted sessions.
-- Retire the lookup under the session lock, leaving only ciphertext like the Talk prompt.
CREATE FUNCTION clockgrove.retire_session_decisions() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  DELETE FROM clockgrove.decision_calls WHERE tenant_id = NEW.tenant_id AND session_id = NEW.session_id;
  DELETE FROM clockgrove.decision_call_recoveries WHERE tenant_id = NEW.tenant_id AND session_id = NEW.session_id;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.retire_session_decisions() FROM PUBLIC;
CREATE TRIGGER conversation_sessions_retire_decisions AFTER UPDATE OF state ON clockgrove.conversation_sessions
  FOR EACH ROW WHEN (NOT clockgrove.taking_back() AND (NEW.state = 'deleted' AND OLD.state <> 'deleted'))
  EXECUTE FUNCTION clockgrove.retire_session_decisions();

CREATE TABLE clockgrove.rerun_budgets (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    limit_microusd bigint NOT NULL CHECK (limit_microusd BETWEEN 0 AND 9007199254740991),
    charged_microusd bigint NOT NULL DEFAULT 0 CHECK (charged_microusd >= 0),
    purpose text NOT NULL DEFAULT 'rerun' CHECK (purpose IN ('rerun','media')),
    media_refusal text CHECK (media_refusal IN ('credit','key','rate')),
    media_retry_at timestamptz,
    media_probe uuid,
    PRIMARY KEY (tenant_id,world_id,purpose),
    FOREIGN KEY (tenant_id,world_id) REFERENCES clockgrove.worlds
);
ALTER TABLE clockgrove.rerun_budgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.rerun_budgets FORCE ROW LEVEL SECURITY;

CREATE FUNCTION clockgrove.configure_reruns(t text,w text,tl text,s text,allowance bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE OR NOT clockgrove.world_is_ready(t,w)
    OR NOT EXISTS (
      SELECT FROM clockgrove.world_memberships m
      WHERE m.tenant_id=t AND m.world_id=w AND m.timeline_id=tl AND m.space_id=s
        AND m.principal_id=clockgrove.runtime_principal_id() AND m.principal_id NOT LIKE 'system:%'
        AND 'owner'=ANY(m.roles) AND NOT ('actor'=ANY(m.roles)) AND clockgrove.membership_in_force(m)
      FOR SHARE OF m
    ) THEN RETURN false;
  END IF;
  INSERT INTO clockgrove.rerun_budgets(tenant_id,world_id,limit_microusd)
    VALUES (t,w,allowance)
    ON CONFLICT (tenant_id,world_id,purpose) DO UPDATE SET limit_microusd=excluded.limit_microusd;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION clockgrove.configure_reruns(text,text,text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.configure_reruns(text,text,text,text,bigint) TO clockgrove_runtime;

-- The world accounting principal reserves before dispatch. An interrupted batch keeps its hold.
CREATE FUNCTION clockgrove.charge_reruns(t text,w text,charge bigint,settling boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.runtime_can_access(t,'operator_evidence') IS NOT TRUE
    OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w THEN RETURN false;
  END IF;
  UPDATE clockgrove.rerun_budgets SET charged_microusd=charged_microusd+charge
    WHERE tenant_id=t AND world_id=w
      AND purpose='rerun' AND CASE WHEN settling THEN charge<0 AND charge>=-charged_microusd
               ELSE charge>0 AND charge<=limit_microusd-charged_microusd END;
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION clockgrove.charge_reruns(text,text,bigint,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.charge_reruns(text,text,bigint,boolean) TO clockgrove_runtime;
