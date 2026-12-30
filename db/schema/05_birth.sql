-- World birth: pack installation, provisioning cases and birth state.
-- An earlier area's constraint, trigger or policy that needs an object of this area follows it here.

SET check_function_bodies = false;
SELECT pg_catalog.set_config('search_path', '', false);

CREATE SCHEMA clockgrove_birth;

CREATE FUNCTION clockgrove_birth.guard_case_transition() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.case_id IS DISTINCT FROM OLD.case_id
    OR NEW.request_hash IS DISTINCT FROM OLD.request_hash
    OR NEW.pack_id IS DISTINCT FROM OLD.pack_id
    OR NEW.pack_version IS DISTINCT FROM OLD.pack_version
    OR NEW.content_hash IS DISTINCT FROM OLD.content_hash
    OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'provisioning case identity is immutable' USING ERRCODE = 'CG006';
  END IF;
  IF OLD.status IN ('ready', 'failed') THEN
    RAISE EXCEPTION 'provisioning case is terminal' USING ERRCODE = 'CG006';
  END IF;
  IF OLD.world_id IS NOT NULL AND NEW.world_id IS DISTINCT FROM OLD.world_id THEN
    RAISE EXCEPTION 'provisioning case world is immutable' USING ERRCODE = 'CG006';
  END IF;
  IF NEW.attempts < OLD.attempts
    OR NEW.seeded_commands < OLD.seeded_commands
    OR NEW.seeded_commands > OLD.seeded_commands + 1 THEN
    RAISE EXCEPTION 'provisioning case counters only advance' USING ERRCODE = 'CG006';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
    (OLD.status = 'requested' AND NEW.status IN ('seeding', 'failed'))
    OR (OLD.status = 'seeding' AND NEW.status IN ('verified', 'failed'))
    OR (OLD.status = 'verified' AND NEW.status IN ('ready', 'failed'))
  ) THEN
    RAISE EXCEPTION 'provisioning case cannot move from % to %', OLD.status, NEW.status
      USING ERRCODE = 'CG006';
  END IF;
  IF NEW.status = 'ready' AND NOT EXISTS (
    SELECT 1 FROM clockgrove.worlds world
    WHERE world.tenant_id = NEW.tenant_id AND world.world_id = NEW.world_id
      AND world.lifecycle_status = 'ready'
  ) THEN
    RAISE EXCEPTION 'provisioning case is ready only after its world is ready' USING ERRCODE = 'CG006';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION clockgrove_birth.guard_workflow_registration() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  -- The only change to a registered source: a terminal case releases it.
  IF NEW.status IN ('ready', 'failed') THEN
    NEW.workflow_source := NULL;
    NEW.workflow_source_bytes := NULL;
  END IF;
  IF OLD.workflow_run_id IS NOT NULL AND (
    NEW.workflow_run_id IS DISTINCT FROM OLD.workflow_run_id
    OR NEW.workflow_request_hash IS DISTINCT FROM OLD.workflow_request_hash
    OR NEW.workflow_request IS DISTINCT FROM OLD.workflow_request
    OR (NEW.status NOT IN ('ready', 'failed') AND (
      NEW.workflow_source IS DISTINCT FROM OLD.workflow_source
      OR NEW.workflow_source_bytes IS DISTINCT FROM OLD.workflow_source_bytes))
  ) THEN
    RAISE EXCEPTION 'workflow registration is immutable' USING ERRCODE = 'CG006';
  END IF;
  -- The cron stamp exists only on registered open cases (terminal ones never update) and only advances.
  IF NEW.reconcile_attempted_at IS DISTINCT FROM OLD.reconcile_attempted_at AND (
    OLD.workflow_run_id IS NULL OR NEW.reconcile_attempted_at IS NULL
    OR NEW.reconcile_attempted_at < OLD.reconcile_attempted_at
  ) THEN
    RAISE EXCEPTION 'reconcile stamp only advances on registered cases' USING ERRCODE = 'CG006';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION clockgrove_birth.open_workflow_cases(p_limit integer) RETURNS TABLE(tenant_id text, case_id text, workflow_run_id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  UPDATE clockgrove_birth.provisioning_cases AS provisioning_case
     SET reconcile_attempted_at = statement_timestamp()
   WHERE (provisioning_case.tenant_id, provisioning_case.case_id) IN (
     SELECT candidate.tenant_id, candidate.case_id
       FROM clockgrove_birth.provisioning_cases AS candidate
      WHERE candidate.workflow_run_id IS NOT NULL
        AND candidate.status IN ('requested', 'seeding', 'verified')
        AND (candidate.last_failure->>'code') IS DISTINCT FROM 'WorldGenesisDefectError'
      ORDER BY candidate.reconcile_attempted_at NULLS FIRST, candidate.updated_at,
               candidate.tenant_id, candidate.case_id
      LIMIT greatest(p_limit, 0)
        FOR UPDATE SKIP LOCKED)
  RETURNING provisioning_case.tenant_id, provisioning_case.case_id, provisioning_case.workflow_run_id;
$$;

CREATE FUNCTION clockgrove_birth.read_workflow_request(p_tenant_id text, p_case_id text, p_run_id text) RETURNS TABLE(request jsonb, request_hash text, source jsonb, source_bytes bytea)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT provisioning_case.workflow_request, provisioning_case.workflow_request_hash,
         provisioning_case.workflow_source, provisioning_case.workflow_source_bytes
    FROM clockgrove_birth.provisioning_cases AS provisioning_case
   WHERE provisioning_case.tenant_id = p_tenant_id
     AND provisioning_case.case_id = p_case_id
     AND provisioning_case.workflow_run_id = p_run_id;
$$;

CREATE FUNCTION clockgrove_birth.reject_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'DELETE' AND clockgrove.expiring_worlds(to_jsonb(OLD)->>'tenant_id') THEN RETURN OLD; END IF;
  RAISE EXCEPTION '% rows are immutable', TG_TABLE_NAME USING ERRCODE = 'CG006';
END;
$$;

CREATE TABLE clockgrove_birth.birth_cognitive_seed_refs (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    birth_version integer NOT NULL,
    ordinal integer NOT NULL,
    pack_id text NOT NULL,
    pack_version text NOT NULL,
    seed_kind text DEFAULT 'cognitiveSeeds'::text NOT NULL,
    seed_id text NOT NULL,
    seed_version integer NOT NULL,
    sha256 text NOT NULL,
    CONSTRAINT birth_cognitive_seed_refs_ordinal_check CHECK ((ordinal >= 0)),
    CONSTRAINT birth_cognitive_seed_refs_seed_kind_check CHECK ((seed_kind = 'cognitiveSeeds'::text))
);

ALTER TABLE ONLY clockgrove_birth.birth_cognitive_seed_refs FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove_birth.birth_random_streams (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    birth_version integer NOT NULL,
    stream_name text NOT NULL,
    algorithm text NOT NULL,
    algorithm_version integer NOT NULL,
    draws bigint NOT NULL,
    state_words text[] NOT NULL,
    CONSTRAINT birth_random_streams_algorithm_version_check CHECK ((algorithm_version = 1)),
    CONSTRAINT birth_random_streams_draws_check CHECK ((draws >= 0)),
    CONSTRAINT birth_random_streams_state_words_check CHECK ((cardinality(state_words) > 0))
);

ALTER TABLE ONLY clockgrove_birth.birth_random_streams FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove_birth.birth_schedules (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    birth_version integer NOT NULL,
    ordinal integer NOT NULL,
    node jsonb NOT NULL,
    CONSTRAINT birth_schedules_ordinal_check CHECK ((ordinal >= 0))
);

ALTER TABLE ONLY clockgrove_birth.birth_schedules FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove_birth.birth_space_state (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    birth_version integer NOT NULL,
    partition_id text NOT NULL,
    space_id text NOT NULL,
    element_kind text NOT NULL,
    element_key text NOT NULL,
    ordinal integer NOT NULL,
    node jsonb NOT NULL,
    CONSTRAINT birth_space_state_element_kind_check CHECK ((element_kind = ANY (ARRAY['frame'::text, 'region'::text, 'anchor-graph'::text, 'entity'::text]))),
    CONSTRAINT birth_space_state_ordinal_check CHECK ((ordinal >= 0))
);

ALTER TABLE ONLY clockgrove_birth.birth_space_state FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove_birth.birth_state_sections (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    birth_version integer NOT NULL,
    section text NOT NULL,
    section_version integer NOT NULL,
    node jsonb NOT NULL,
    CONSTRAINT birth_state_sections_section_check CHECK ((section = ANY (ARRAY['environment'::text, 'ecology'::text, 'wellbeing'::text, 'lifecycle'::text, 'processes'::text, 'boundaryExchanges'::text, 'surfaces'::text, 'structuralRelationships'::text, 'plots'::text, 'trades'::text, 'claims'::text, 'elements'::text, 'structure'::text, 'confrontations'::text, 'confrontationMemories'::text])))
);

ALTER TABLE ONLY clockgrove_birth.birth_state_sections FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove_birth.pack_artifact_resources (
    tenant_id text NOT NULL,
    pack_id text NOT NULL,
    pack_version text NOT NULL,
    resource_kind text NOT NULL,
    resource_id text NOT NULL,
    resource_version integer NOT NULL,
    path text NOT NULL,
    sha256 text NOT NULL,
    content bytea NOT NULL,
    CONSTRAINT pack_artifact_resources_check CHECK ((sha256 = encode(sha256(content), 'hex'::text))),
    CONSTRAINT pack_artifact_resources_resource_kind_check CHECK ((resource_kind = ANY (ARRAY['archetypes'::text, 'traits'::text, 'actors'::text, 'policies'::text, 'cognitiveSeeds'::text, 'spaces'::text, 'rules'::text]))),
    CONSTRAINT pack_artifact_resources_resource_version_check CHECK ((resource_version >= 0)),
    CONSTRAINT pack_artifact_resources_sha256_check CHECK ((sha256 ~ '^[0-9a-f]{64}$'::text))
);

ALTER TABLE ONLY clockgrove_birth.pack_artifact_resources FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove_birth.pack_artifacts (
    tenant_id text NOT NULL,
    pack_id text NOT NULL,
    pack_version text NOT NULL,
    content_hash text NOT NULL,
    engine_compatibility text NOT NULL,
    resource_manifest_hash text NOT NULL,
    asset_manifest_hash text NOT NULL,
    migration_set_hash text NOT NULL,
    build_tool_version text NOT NULL,
    stored_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT pack_artifacts_asset_manifest_hash_check CHECK ((asset_manifest_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT pack_artifacts_content_hash_check CHECK ((content_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT pack_artifacts_migration_set_hash_check CHECK ((migration_set_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT pack_artifacts_resource_manifest_hash_check CHECK ((resource_manifest_hash ~ '^[0-9a-f]{64}$'::text))
);

ALTER TABLE ONLY clockgrove_birth.pack_artifacts FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove_birth.pack_installations (
    tenant_id text NOT NULL,
    installation_id text NOT NULL,
    case_id text NOT NULL,
    world_id text NOT NULL,
    pack_id text NOT NULL,
    pack_version text NOT NULL,
    content_hash text NOT NULL,
    status text NOT NULL,
    installed_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    shop_quote_salt uuid DEFAULT gen_random_uuid(),
    CONSTRAINT pack_installations_status_check CHECK ((status = 'installed'::text))
);

ALTER TABLE ONLY clockgrove_birth.pack_installations FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove_birth.provisioning_cases (
    tenant_id text NOT NULL,
    case_id text NOT NULL,
    request_hash text NOT NULL,
    pack_id text NOT NULL,
    pack_version text NOT NULL,
    content_hash text NOT NULL,
    status text DEFAULT 'requested'::text NOT NULL,
    attempts integer DEFAULT 1 NOT NULL,
    seeded_commands integer DEFAULT 0 NOT NULL,
    world_id text,
    last_failure jsonb,
    failure jsonb,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    workflow_run_id text,
    workflow_request_hash text,
    workflow_request jsonb,
    workflow_source jsonb,
    workflow_source_bytes bytea,
    reconcile_attempted_at timestamp with time zone,
    CONSTRAINT provisioning_cases_attempts_check CHECK ((attempts >= 1)),
    CONSTRAINT provisioning_cases_check CHECK (((status = 'failed'::text) = (failure IS NOT NULL))),
    CONSTRAINT provisioning_cases_check1 CHECK (((world_id IS NOT NULL) OR (status = ANY (ARRAY['requested'::text, 'failed'::text])))),
    CONSTRAINT provisioning_cases_content_hash_check CHECK ((content_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT provisioning_cases_request_hash_check CHECK ((request_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT provisioning_cases_seeded_commands_check CHECK ((seeded_commands >= 0)),
    CONSTRAINT provisioning_cases_status_check CHECK ((status = ANY (ARRAY['requested'::text, 'seeding'::text, 'verified'::text, 'ready'::text, 'failed'::text]))),
    CONSTRAINT provisioning_cases_workflow_request_hash_check CHECK ((workflow_request_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT workflow_registration_complete CHECK ((((workflow_run_id IS NULL) AND (workflow_request_hash IS NULL) AND (workflow_request IS NULL)) OR ((workflow_run_id IS NOT NULL) AND (workflow_request_hash IS NOT NULL) AND (workflow_request IS NOT NULL)))),
    CONSTRAINT workflow_source_bounded CHECK (((octet_length(workflow_source_bytes) <= 22020096) AND (octet_length((workflow_source)::text) <= 1048576))),
    CONSTRAINT workflow_source_open CHECK ((((workflow_source IS NULL) = (workflow_source_bytes IS NULL)) AND ((workflow_source IS NULL) = ((workflow_run_id IS NULL) OR (status = ANY (ARRAY['ready'::text, 'failed'::text]))))))
);

ALTER TABLE ONLY clockgrove_birth.provisioning_cases FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove_birth.world_birth_states (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    birth_version integer NOT NULL,
    pack_id text NOT NULL,
    pack_version text NOT NULL,
    content_hash text NOT NULL,
    state_schema_version integer NOT NULL,
    state_partition_id text NOT NULL,
    scalars jsonb NOT NULL,
    clock_policy jsonb NOT NULL,
    simulation_epoch bigint NOT NULL,
    seed_projection_hash text NOT NULL,
    CONSTRAINT world_birth_states_birth_version_check CHECK ((birth_version >= 1)),
    CONSTRAINT world_birth_states_seed_projection_hash_check CHECK ((seed_projection_hash ~ '^[0-9a-f]{64}$'::text))
);

ALTER TABLE ONLY clockgrove_birth.world_birth_states FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY clockgrove_birth.birth_cognitive_seed_refs
    ADD CONSTRAINT birth_cognitive_seed_refs_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, birth_version, ordinal);

ALTER TABLE ONLY clockgrove_birth.birth_random_streams
    ADD CONSTRAINT birth_random_streams_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, birth_version, stream_name);

ALTER TABLE ONLY clockgrove_birth.birth_schedules
    ADD CONSTRAINT birth_schedules_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, birth_version, ordinal);

ALTER TABLE ONLY clockgrove_birth.birth_space_state
    ADD CONSTRAINT birth_space_state_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, birth_version, element_kind, element_key);

ALTER TABLE ONLY clockgrove_birth.birth_space_state
    ADD CONSTRAINT birth_space_state_tenant_id_world_id_timeline_id_birth_vers_key UNIQUE (tenant_id, world_id, timeline_id, birth_version, element_kind, ordinal);

ALTER TABLE ONLY clockgrove_birth.birth_state_sections
    ADD CONSTRAINT birth_state_sections_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, birth_version, section);

ALTER TABLE ONLY clockgrove_birth.pack_artifact_resources
    ADD CONSTRAINT pack_artifact_resources_pkey PRIMARY KEY (tenant_id, pack_id, pack_version, path);

ALTER TABLE ONLY clockgrove_birth.pack_artifact_resources
    ADD CONSTRAINT pack_artifact_resources_tenant_id_pack_id_pack_version_reso_key UNIQUE (tenant_id, pack_id, pack_version, resource_kind, resource_id, resource_version, sha256);

ALTER TABLE ONLY clockgrove_birth.pack_artifacts
    ADD CONSTRAINT pack_artifacts_pkey PRIMARY KEY (tenant_id, pack_id, pack_version);

ALTER TABLE ONLY clockgrove_birth.pack_artifacts
    ADD CONSTRAINT pack_artifacts_tenant_id_pack_id_pack_version_content_hash_key UNIQUE (tenant_id, pack_id, pack_version, content_hash);

ALTER TABLE ONLY clockgrove_birth.pack_installations
    ADD CONSTRAINT pack_installations_pkey PRIMARY KEY (tenant_id, installation_id);

ALTER TABLE ONLY clockgrove_birth.pack_installations
    ADD CONSTRAINT pack_installations_tenant_id_case_id_key UNIQUE (tenant_id, case_id);

ALTER TABLE ONLY clockgrove_birth.pack_installations
    ADD CONSTRAINT pack_installations_tenant_id_world_id_key UNIQUE (tenant_id, world_id);

ALTER TABLE ONLY clockgrove_birth.provisioning_cases
    ADD CONSTRAINT provisioning_cases_pkey PRIMARY KEY (tenant_id, case_id);

ALTER TABLE ONLY clockgrove_birth.provisioning_cases
    ADD CONSTRAINT provisioning_cases_tenant_id_case_id_world_id_key UNIQUE (tenant_id, case_id, world_id);

ALTER TABLE ONLY clockgrove_birth.provisioning_cases
    ADD CONSTRAINT workflow_run_identity UNIQUE (workflow_run_id);

ALTER TABLE ONLY clockgrove_birth.world_birth_states
    ADD CONSTRAINT world_birth_states_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, birth_version);

CREATE INDEX provisioning_cases_open_workflows ON clockgrove_birth.provisioning_cases USING btree (reconcile_attempted_at NULLS FIRST, updated_at, tenant_id, case_id) WHERE ((workflow_run_id IS NOT NULL) AND (status = ANY (ARRAY['requested'::text, 'seeding'::text, 'verified'::text])) AND ((last_failure ->> 'code'::text) IS DISTINCT FROM 'WorldGenesisDefectError'::text));

CREATE TRIGGER birth_cognitive_seed_refs_immutable_rows BEFORE DELETE OR UPDATE ON clockgrove_birth.birth_cognitive_seed_refs FOR EACH ROW EXECUTE FUNCTION clockgrove_birth.reject_mutation();

CREATE TRIGGER birth_cognitive_seed_refs_immutable_truncate BEFORE TRUNCATE ON clockgrove_birth.birth_cognitive_seed_refs FOR EACH STATEMENT EXECUTE FUNCTION clockgrove_birth.reject_mutation();

CREATE TRIGGER birth_random_streams_immutable_rows BEFORE DELETE OR UPDATE ON clockgrove_birth.birth_random_streams FOR EACH ROW EXECUTE FUNCTION clockgrove_birth.reject_mutation();

CREATE TRIGGER birth_random_streams_immutable_truncate BEFORE TRUNCATE ON clockgrove_birth.birth_random_streams FOR EACH STATEMENT EXECUTE FUNCTION clockgrove_birth.reject_mutation();

CREATE TRIGGER birth_schedules_immutable_rows BEFORE DELETE OR UPDATE ON clockgrove_birth.birth_schedules FOR EACH ROW EXECUTE FUNCTION clockgrove_birth.reject_mutation();

CREATE TRIGGER birth_schedules_immutable_truncate BEFORE TRUNCATE ON clockgrove_birth.birth_schedules FOR EACH STATEMENT EXECUTE FUNCTION clockgrove_birth.reject_mutation();

CREATE TRIGGER birth_space_state_immutable_rows BEFORE DELETE OR UPDATE ON clockgrove_birth.birth_space_state FOR EACH ROW EXECUTE FUNCTION clockgrove_birth.reject_mutation();

CREATE TRIGGER birth_space_state_immutable_truncate BEFORE TRUNCATE ON clockgrove_birth.birth_space_state FOR EACH STATEMENT EXECUTE FUNCTION clockgrove_birth.reject_mutation();

CREATE TRIGGER birth_state_sections_immutable_rows BEFORE DELETE OR UPDATE ON clockgrove_birth.birth_state_sections FOR EACH ROW EXECUTE FUNCTION clockgrove_birth.reject_mutation();

CREATE TRIGGER birth_state_sections_immutable_truncate BEFORE TRUNCATE ON clockgrove_birth.birth_state_sections FOR EACH STATEMENT EXECUTE FUNCTION clockgrove_birth.reject_mutation();

CREATE TRIGGER pack_artifact_resources_immutable_rows BEFORE DELETE OR UPDATE ON clockgrove_birth.pack_artifact_resources FOR EACH ROW EXECUTE FUNCTION clockgrove_birth.reject_mutation();

CREATE TRIGGER pack_artifact_resources_immutable_truncate BEFORE TRUNCATE ON clockgrove_birth.pack_artifact_resources FOR EACH STATEMENT EXECUTE FUNCTION clockgrove_birth.reject_mutation();

CREATE TRIGGER pack_artifacts_immutable_rows BEFORE DELETE OR UPDATE ON clockgrove_birth.pack_artifacts FOR EACH ROW EXECUTE FUNCTION clockgrove_birth.reject_mutation();

CREATE TRIGGER pack_artifacts_immutable_truncate BEFORE TRUNCATE ON clockgrove_birth.pack_artifacts FOR EACH STATEMENT EXECUTE FUNCTION clockgrove_birth.reject_mutation();

CREATE TRIGGER pack_installations_immutable_rows BEFORE DELETE OR UPDATE ON clockgrove_birth.pack_installations FOR EACH ROW EXECUTE FUNCTION clockgrove_birth.reject_mutation();

CREATE TRIGGER pack_installations_immutable_truncate BEFORE TRUNCATE ON clockgrove_birth.pack_installations FOR EACH STATEMENT EXECUTE FUNCTION clockgrove_birth.reject_mutation();

CREATE TRIGGER provisioning_cases_guard_transition BEFORE UPDATE ON clockgrove_birth.provisioning_cases FOR EACH ROW EXECUTE FUNCTION clockgrove_birth.guard_case_transition();

CREATE TRIGGER provisioning_workflow_registration_guard BEFORE UPDATE ON clockgrove_birth.provisioning_cases FOR EACH ROW EXECUTE FUNCTION clockgrove_birth.guard_workflow_registration();

CREATE TRIGGER world_birth_states_immutable_rows BEFORE DELETE OR UPDATE ON clockgrove_birth.world_birth_states FOR EACH ROW EXECUTE FUNCTION clockgrove_birth.reject_mutation();

CREATE TRIGGER world_birth_states_immutable_truncate BEFORE TRUNCATE ON clockgrove_birth.world_birth_states FOR EACH STATEMENT EXECUTE FUNCTION clockgrove_birth.reject_mutation();

ALTER TABLE ONLY clockgrove_birth.birth_cognitive_seed_refs
    ADD CONSTRAINT birth_cognitive_seed_refs_tenant_id_pack_id_pack_version_s_fkey FOREIGN KEY (tenant_id, pack_id, pack_version, seed_kind, seed_id, seed_version, sha256) REFERENCES clockgrove_birth.pack_artifact_resources(tenant_id, pack_id, pack_version, resource_kind, resource_id, resource_version, sha256);

ALTER TABLE ONLY clockgrove_birth.birth_cognitive_seed_refs
    ADD CONSTRAINT birth_cognitive_seed_refs_tenant_id_world_id_timeline_id_b_fkey FOREIGN KEY (tenant_id, world_id, timeline_id, birth_version) REFERENCES clockgrove_birth.world_birth_states(tenant_id, world_id, timeline_id, birth_version);

ALTER TABLE ONLY clockgrove_birth.birth_random_streams
    ADD CONSTRAINT birth_random_streams_tenant_id_world_id_timeline_id_birth__fkey FOREIGN KEY (tenant_id, world_id, timeline_id, birth_version) REFERENCES clockgrove_birth.world_birth_states(tenant_id, world_id, timeline_id, birth_version);

ALTER TABLE ONLY clockgrove_birth.birth_schedules
    ADD CONSTRAINT birth_schedules_tenant_id_world_id_timeline_id_birth_versi_fkey FOREIGN KEY (tenant_id, world_id, timeline_id, birth_version) REFERENCES clockgrove_birth.world_birth_states(tenant_id, world_id, timeline_id, birth_version);

ALTER TABLE ONLY clockgrove_birth.birth_space_state
    ADD CONSTRAINT birth_space_state_tenant_id_world_id_timeline_id_birth_ver_fkey FOREIGN KEY (tenant_id, world_id, timeline_id, birth_version) REFERENCES clockgrove_birth.world_birth_states(tenant_id, world_id, timeline_id, birth_version);

ALTER TABLE ONLY clockgrove_birth.birth_space_state
    ADD CONSTRAINT birth_space_state_tenant_id_world_id_timeline_id_partition_fkey FOREIGN KEY (tenant_id, world_id, timeline_id, partition_id, space_id) REFERENCES clockgrove.timeline_partitions(tenant_id, world_id, timeline_id, partition_id, space_id);

ALTER TABLE ONLY clockgrove_birth.birth_state_sections
    ADD CONSTRAINT birth_state_sections_tenant_id_world_id_timeline_id_birth__fkey FOREIGN KEY (tenant_id, world_id, timeline_id, birth_version) REFERENCES clockgrove_birth.world_birth_states(tenant_id, world_id, timeline_id, birth_version);

ALTER TABLE ONLY clockgrove_birth.pack_artifact_resources
    ADD CONSTRAINT pack_artifact_resources_tenant_id_pack_id_pack_version_fkey FOREIGN KEY (tenant_id, pack_id, pack_version) REFERENCES clockgrove_birth.pack_artifacts(tenant_id, pack_id, pack_version);

ALTER TABLE ONLY clockgrove_birth.pack_artifacts
    ADD CONSTRAINT pack_artifacts_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES clockgrove.tenants(tenant_id);

ALTER TABLE ONLY clockgrove_birth.pack_installations
    ADD CONSTRAINT pack_installations_tenant_id_case_id_world_id_fkey FOREIGN KEY (tenant_id, case_id, world_id) REFERENCES clockgrove_birth.provisioning_cases(tenant_id, case_id, world_id);

ALTER TABLE ONLY clockgrove_birth.pack_installations
    ADD CONSTRAINT pack_installations_tenant_id_pack_id_pack_version_content__fkey FOREIGN KEY (tenant_id, pack_id, pack_version, content_hash) REFERENCES clockgrove_birth.pack_artifacts(tenant_id, pack_id, pack_version, content_hash);

ALTER TABLE ONLY clockgrove_birth.provisioning_cases
    ADD CONSTRAINT provisioning_cases_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES clockgrove.tenants(tenant_id);

ALTER TABLE ONLY clockgrove_birth.provisioning_cases
    ADD CONSTRAINT provisioning_cases_tenant_id_world_id_fkey FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove.worlds(tenant_id, world_id);

ALTER TABLE ONLY clockgrove_birth.world_birth_states
    ADD CONSTRAINT world_birth_states_tenant_id_pack_id_pack_version_content__fkey FOREIGN KEY (tenant_id, pack_id, pack_version, content_hash) REFERENCES clockgrove_birth.pack_artifacts(tenant_id, pack_id, pack_version, content_hash);

ALTER TABLE ONLY clockgrove_birth.world_birth_states
    ADD CONSTRAINT world_birth_states_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

ALTER TABLE clockgrove_birth.birth_cognitive_seed_refs ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove_birth.birth_random_streams ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove_birth.birth_schedules ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove_birth.birth_space_state ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove_birth.birth_state_sections ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove_birth.pack_artifact_resources ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove_birth.pack_artifacts ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove_birth.pack_installations ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove_birth.provisioning_cases ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON clockgrove_birth.birth_cognitive_seed_refs USING (clockgrove.has_runtime_context(tenant_id)) WITH CHECK (clockgrove.has_runtime_context(tenant_id));

CREATE POLICY tenant_isolation ON clockgrove_birth.birth_random_streams USING (clockgrove.has_runtime_context(tenant_id)) WITH CHECK (clockgrove.has_runtime_context(tenant_id));

CREATE POLICY tenant_isolation ON clockgrove_birth.birth_schedules USING (clockgrove.has_runtime_context(tenant_id)) WITH CHECK (clockgrove.has_runtime_context(tenant_id));

CREATE POLICY tenant_isolation ON clockgrove_birth.birth_space_state USING (clockgrove.has_runtime_context(tenant_id)) WITH CHECK (clockgrove.has_runtime_context(tenant_id));

CREATE POLICY tenant_isolation ON clockgrove_birth.birth_state_sections USING (clockgrove.has_runtime_context(tenant_id)) WITH CHECK (clockgrove.has_runtime_context(tenant_id));

CREATE POLICY tenant_isolation ON clockgrove_birth.pack_artifact_resources USING (clockgrove.has_runtime_context(tenant_id)) WITH CHECK (clockgrove.has_runtime_context(tenant_id));

CREATE POLICY tenant_isolation ON clockgrove_birth.pack_artifacts USING (clockgrove.has_runtime_context(tenant_id)) WITH CHECK (clockgrove.has_runtime_context(tenant_id));

CREATE POLICY tenant_isolation ON clockgrove_birth.pack_installations USING (clockgrove.has_runtime_context(tenant_id)) WITH CHECK (clockgrove.has_runtime_context(tenant_id));

CREATE POLICY tenant_isolation ON clockgrove_birth.provisioning_cases USING (clockgrove.has_runtime_context(tenant_id)) WITH CHECK (clockgrove.has_runtime_context(tenant_id));

CREATE POLICY tenant_isolation ON clockgrove_birth.world_birth_states USING (clockgrove.has_runtime_context(tenant_id)) WITH CHECK (clockgrove.has_runtime_context(tenant_id));

ALTER TABLE clockgrove_birth.world_birth_states ENABLE ROW LEVEL SECURITY;

GRANT USAGE ON SCHEMA clockgrove_birth TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove_birth.open_workflow_cases(p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove_birth.open_workflow_cases(p_limit integer) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove_birth.read_workflow_request(p_tenant_id text, p_case_id text, p_run_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove_birth.read_workflow_request(p_tenant_id text, p_case_id text, p_run_id text) TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove_birth.birth_cognitive_seed_refs TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove_birth.birth_random_streams TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove_birth.birth_schedules TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove_birth.birth_space_state TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove_birth.birth_state_sections TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove_birth.pack_artifact_resources TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove_birth.pack_artifacts TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove_birth.pack_installations TO clockgrove_runtime;

GRANT SELECT,INSERT,UPDATE ON TABLE clockgrove_birth.provisioning_cases TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove_birth.world_birth_states TO clockgrove_runtime;
