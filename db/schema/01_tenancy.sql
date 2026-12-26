-- Tenants, principals, worlds, timelines and the runtime session context every policy reads.

SET check_function_bodies = false;
SELECT pg_catalog.set_config('search_path', '', false);

CREATE SCHEMA clockgrove;

-- Whether this transaction is restoring a world: `take_back` (30_undo.sql) says so, and only the
-- schema's owner may. Rows then go back to what they were, so the rules on how they may go forward do
-- not apply: every trigger on a store that goes back asks this first.
CREATE FUNCTION clockgrove.taking_back() RETURNS boolean
LANGUAGE sql STABLE SET search_path TO pg_catalog AS $$
  SELECT CASE WHEN coalesce(current_setting('app.taking_back', true), '') = '' THEN false
    ELSE current_user = pg_get_userbyid((SELECT nspowner FROM pg_namespace WHERE nspname = 'clockgrove'))
      AND current_setting('app.taking_back', true) = pg_current_xact_id()::text END
$$;
REVOKE ALL ON FUNCTION clockgrove.taking_back() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.taking_back() TO clockgrove_runtime;

CREATE FUNCTION clockgrove.has_runtime_context(row_tenant_id text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT row_tenant_id = clockgrove.runtime_tenant_id()
    AND EXISTS (
      SELECT 1
      FROM clockgrove.tenant_principals AS membership
      WHERE membership.tenant_id = row_tenant_id
        AND membership.principal_id = clockgrove.runtime_principal_id()
    )
$$;

CREATE FUNCTION clockgrove.install_world_system_principal() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id, system_world_id)
  VALUES (NEW.tenant_id, 'system:world:' || NEW.world_id, NEW.world_id)
  ON CONFLICT (tenant_id, principal_id) DO NOTHING;
  RETURN NULL;
END;
$$;

CREATE FUNCTION clockgrove.observable_world_readiness(tenant_id text, world_id text, timeline_id text, space_id text) RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT CASE
      WHEN world.lifecycle_status = 'ready' THEN 'ready'
      WHEN world.lifecycle_status = 'archived' THEN NULL
      WHEN (SELECT provisioning.status
              FROM clockgrove_birth.provisioning_cases AS provisioning
             WHERE provisioning.tenant_id = world.tenant_id AND provisioning.world_id = world.world_id
             ORDER BY provisioning.updated_at DESC, provisioning.case_id DESC
             LIMIT 1) = 'failed' THEN 'failed'
      ELSE 'provisioning'
    END
    FROM clockgrove.world_memberships AS membership
    JOIN clockgrove.worlds AS world
      ON world.tenant_id = membership.tenant_id AND world.world_id = membership.world_id
    JOIN clockgrove.timelines AS timeline
      ON timeline.tenant_id=membership.tenant_id AND timeline.world_id=membership.world_id
        AND timeline.timeline_id=membership.timeline_id AND timeline.kind='live'
   WHERE membership.principal_id = current_setting('app.principal_id', true)
     AND membership.tenant_id = observable_world_readiness.tenant_id
     AND membership.world_id = observable_world_readiness.world_id
     AND membership.timeline_id = observable_world_readiness.timeline_id
     AND membership.space_id = observable_world_readiness.space_id
     AND clockgrove.membership_in_force(membership)
     AND 'runtime:world-observe' = ANY (membership.grants)
   LIMIT 1;
$$;

CREATE FUNCTION clockgrove.observable_world_scopes() RETURNS TABLE(tenant_id text, world_id text, timeline_id text, space_id text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT DISTINCT ON (membership.tenant_id, membership.world_id, membership.space_id)
         membership.tenant_id, membership.world_id, membership.timeline_id, membership.space_id
    FROM clockgrove.world_memberships AS membership
    JOIN clockgrove.worlds AS world
      ON world.tenant_id = membership.tenant_id AND world.world_id = membership.world_id
    JOIN clockgrove.timelines AS timeline
      ON timeline.tenant_id = membership.tenant_id AND timeline.timeline_id = membership.timeline_id
   WHERE membership.principal_id = current_setting('app.principal_id', true)
     AND clockgrove.membership_in_force(membership)
     AND 'runtime:world-observe' = ANY (membership.grants)
     AND world.lifecycle_status = 'ready'
     AND timeline.kind = 'live'
   ORDER BY membership.tenant_id, membership.world_id, membership.space_id,
            timeline.created_at, membership.timeline_id;
$$;

CREATE FUNCTION clockgrove.privacy_allows(category text) RETURNS boolean
    LANGUAGE plpgsql STABLE PARALLEL SAFE
    AS $$
DECLARE
  ceiling jsonb;
  categories jsonb;
  total_count integer;
  distinct_count integer;
BEGIN
  BEGIN
    ceiling := nullif(current_setting('app.privacy_ceiling', true), '')::jsonb;
  EXCEPTION WHEN OTHERS THEN
    RETURN false;
  END;
  IF ceiling IS NULL
     OR jsonb_typeof(ceiling) <> 'object'
     OR ceiling <> jsonb_build_object(
       'version', 1,
       'allowedCategories', ceiling->'allowedCategories'
     )
     OR jsonb_typeof(ceiling->'allowedCategories') <> 'array' THEN
    RETURN false;
  END IF;
  categories := ceiling->'allowedCategories';
  SELECT count(*), count(DISTINCT value)
    INTO total_count, distinct_count
    FROM jsonb_array_elements_text(categories);
  IF total_count <> distinct_count OR EXISTS (
    SELECT 1
    FROM jsonb_array_elements_text(categories) AS allowed(value)
    WHERE value NOT IN (
      'public_scene',
      'private_cognition',
      'conversation',
      'credential',
      'operator_evidence'
    )
  ) THEN
    RETURN false;
  END IF;
  RETURN categories ? category;
EXCEPTION WHEN OTHERS THEN
  RETURN false;
END;
$$;

-- The privacy classes `privacy_allows` allows, for a check that asks once a statement.
CREATE FUNCTION clockgrove.runtime_privacy_classes() RETURNS text[]
    LANGUAGE sql STABLE PARALLEL SAFE
    AS $$
  SELECT array_agg(category) FROM unnest(ARRAY['public_scene', 'private_cognition', 'conversation',
    'credential', 'operator_evidence']) AS category WHERE clockgrove.privacy_allows(category)
$$;

CREATE FUNCTION clockgrove.runtime_can_access(row_tenant_id text, category text) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
  SELECT clockgrove.has_runtime_context(row_tenant_id)
    AND clockgrove.privacy_allows(category)
$$;

CREATE FUNCTION clockgrove.runtime_principal_id() RETURNS text
    LANGUAGE sql STABLE PARALLEL SAFE
    AS $$ SELECT nullif(current_setting('app.principal_id', true), '') $$;

CREATE FUNCTION clockgrove.runtime_tenant_id() RETURNS text
    LANGUAGE sql STABLE PARALLEL SAFE
    AS $$ SELECT nullif(current_setting('app.tenant_id', true), '') $$;

CREATE FUNCTION clockgrove.set_world_mode(t text, w text, tl text, s text, md text, why text) RETURNS TABLE(mode text, reason text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
#variable_conflict use_column
BEGIN
  IF NOT clockgrove.runtime_usage_reader(t, w, tl, s) OR NOT EXISTS (
       SELECT 1 FROM clockgrove.world_memberships m
        WHERE m.tenant_id = t AND m.world_id = w AND m.timeline_id = tl AND m.space_id = s
          AND m.principal_id = clockgrove.runtime_principal_id() AND clockgrove.membership_in_force(m)
          AND 'runtime:world-operate' = ANY(m.grants)) THEN
    RAISE EXCEPTION 'world mode refused' USING ERRCODE = '42501';
  END IF;
  INSERT INTO clockgrove.world_modes AS x (tenant_id, world_id, timeline_id, space_id, mode,
    reason, principal_id, updated_at)
  VALUES (t, w, tl, s, md, why, clockgrove.runtime_principal_id(), statement_timestamp())
  ON CONFLICT (tenant_id, world_id, timeline_id, space_id)
  DO UPDATE SET mode = EXCLUDED.mode, reason = EXCLUDED.reason,
    principal_id = EXCLUDED.principal_id, updated_at = EXCLUDED.updated_at;
  RETURN QUERY SELECT md, why;
END $$;

CREATE FUNCTION clockgrove.world_is_ready(row_tenant_id text, row_world_id text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT EXISTS (
    SELECT 1
    FROM clockgrove.worlds AS world
    WHERE world.tenant_id = row_tenant_id
      AND world.world_id = row_world_id
      AND world.lifecycle_status = 'ready'
  );
$$;

CREATE FUNCTION clockgrove.world_mode(t text, w text, tl text, s text) RETURNS TABLE(mode text, reason text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  -- A private world is held by its own mode and its town's together, so neither weakens the other:
  -- one that refuses commands and one that refuses spending refuse both, as `paused` does.
  SELECT CASE WHEN m.commands AND m.spending THEN 'paused' WHEN m.commands THEN 'read_only'
      WHEN m.spending THEN 'restricted' ELSE 'active' END, m.reason
    FROM (
      SELECT bool_or(x.mode IN ('paused', 'read_only')) AS commands,
          bool_or(x.mode IN ('paused', 'restricted')) AS spending,
          (array_agg(x.reason ORDER BY x.mode = 'paused' DESC, x.world_id = w DESC))[1] AS reason
        FROM clockgrove.world_modes x
       WHERE x.tenant_id = t AND x.space_id = s AND x.mode <> 'active'
         AND (x.world_id, x.timeline_id) IN
           (SELECT w, tl UNION SELECT g.world_id, g.timeline_id FROM clockgrove.governing_scope(t, w, tl) g)
    ) m
   WHERE clockgrove.runtime_tenant_id() IS NULL OR clockgrove.runtime_tenant_id() = t
$$;

CREATE TABLE clockgrove.tenant_principals (
    tenant_id text NOT NULL,
    principal_id text NOT NULL,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    system_world_id text,
    CONSTRAINT tenant_principals_system_identity CHECK (
CASE
    WHEN (system_world_id IS NULL) THEN ("left"(principal_id, 7) <> 'system:'::text)
    ELSE (principal_id = ('system:world:'::text || system_world_id))
END)
);

ALTER TABLE ONLY clockgrove.tenant_principals FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.tenants (
    tenant_id text NOT NULL,
    display_name text NOT NULL,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL
);

ALTER TABLE ONLY clockgrove.tenants FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.timeline_partitions (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    partition_id text NOT NULL,
    space_id text NOT NULL,
    routing_epoch integer DEFAULT 0 NOT NULL,
    head_sequence bigint DEFAULT 0 NOT NULL,
    CONSTRAINT timeline_partitions_head_sequence_check CHECK ((head_sequence >= 0)),
    CONSTRAINT timeline_partitions_routing_epoch_check CHECK ((routing_epoch >= 0))
);

ALTER TABLE ONLY clockgrove.timeline_partitions FORCE ROW LEVEL SECURITY;

-- The own-event bound of a preview branch (issue 528).
CREATE FUNCTION clockgrove.branch_event_limit() RETURNS integer
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$ SELECT 100000 $$;

CREATE TABLE clockgrove.timelines (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    kind text DEFAULT 'live'::text NOT NULL,
    state text DEFAULT 'active'::text NOT NULL,
    parent_timeline_id text,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    own_event_count integer DEFAULT 0 NOT NULL,
    model_calls_admitted bigint DEFAULT 0 NOT NULL CHECK (model_calls_admitted >= 0),
    archived_at timestamp with time zone,
    retired_at timestamp with time zone,
    CONSTRAINT timelines_retired_check CHECK (retired_at IS NULL OR (archived_at IS NOT NULL AND retired_at >= archived_at + interval '7 days')),
    retirement_attempted_at timestamp with time zone,
    CONSTRAINT timelines_retirement_attempt_check CHECK (retirement_attempted_at IS NULL OR archived_at IS NOT NULL),
    CONSTRAINT timelines_archive_time_check CHECK ((kind = 'branch' AND state = 'archived') = (archived_at IS NOT NULL)),
    CONSTRAINT timelines_kind_check CHECK ((kind = ANY (ARRAY['live'::text, 'branch'::text]))),
    CONSTRAINT timelines_state_check CHECK ((state = ANY (ARRAY['active'::text, 'archived'::text]))),
    CONSTRAINT timelines_own_event_count_check CHECK (
      own_event_count BETWEEN 0 AND clockgrove.branch_event_limit()
      AND (kind = 'branch' OR own_event_count = 0)
    )
);

ALTER TABLE ONLY clockgrove.timelines FORCE ROW LEVEL SECURITY;

CREATE INDEX timelines_expired_branches ON clockgrove.timelines (coalesce(retirement_attempted_at, archived_at), tenant_id, world_id, timeline_id)
    WHERE archived_at IS NOT NULL AND retired_at IS NULL;

CREATE TABLE clockgrove.world_memberships (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    principal_id text NOT NULL,
    membership_id text NOT NULL,
    persona_id text NOT NULL,
    roles text[] NOT NULL,
    grants text[] NOT NULL,
    privacy_ceiling jsonb NOT NULL,
    committed_at timestamp with time zone NOT NULL,
    revoked_at timestamp with time zone,
    banned_at timestamp with time zone,
    CONSTRAINT world_memberships_ban_revokes CHECK (((banned_at IS NULL) OR (revoked_at IS NOT NULL)))
);

ALTER TABLE ONLY clockgrove.world_memberships FORCE ROW LEVEL SECURITY;

-- The one rule for a membership in force (issue 1209): committed by the statement's time, and
-- neither revoked nor banned. `with_bans` also returns a banned membership, so a reader can answer
-- "banned"; a merely revoked one stays out either way. Every function and policy that reads
-- world_memberships applies it (scripts/check-membership-in-force.mjs). A SQL-standard body, so it
-- is parsed once here, not under each caller's search_path, and still inlines.
CREATE FUNCTION clockgrove.membership_in_force(m clockgrove.world_memberships, with_bans boolean DEFAULT false) RETURNS boolean
    LANGUAGE sql STABLE PARALLEL SAFE
    RETURN m.committed_at <= pg_catalog.statement_timestamp()
      AND ((m.revoked_at IS NULL AND m.banned_at IS NULL) OR (with_bans AND m.banned_at IS NOT NULL));

CREATE TABLE clockgrove.world_modes (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    mode text NOT NULL,
    reason text,
    principal_id text NOT NULL,
    updated_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT world_modes_check CHECK (((mode <> 'active'::text) OR (reason IS NULL))),
    CONSTRAINT world_modes_mode_check CHECK ((mode = ANY (ARRAY['active'::text, 'restricted'::text, 'read_only'::text, 'paused'::text]))),
    CONSTRAINT world_modes_reason_check CHECK ((reason ~ '^[a-z0-9_]{1,64}$'::text))
);

ALTER TABLE ONLY clockgrove.world_modes FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.worlds (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    lifecycle_status text DEFAULT 'initializing'::text NOT NULL,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT worlds_lifecycle_status_check CHECK ((lifecycle_status = ANY (ARRAY['initializing'::text, 'provisioning'::text, 'ready'::text, 'archived'::text])))
);

ALTER TABLE ONLY clockgrove.worlds FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY clockgrove.tenant_principals
    ADD CONSTRAINT tenant_principals_pkey PRIMARY KEY (tenant_id, principal_id);

ALTER TABLE ONLY clockgrove.tenants
    ADD CONSTRAINT tenants_pkey PRIMARY KEY (tenant_id);

ALTER TABLE ONLY clockgrove.timeline_partitions
    ADD CONSTRAINT timeline_partitions_pkey PRIMARY KEY (tenant_id, timeline_id, partition_id);

ALTER TABLE ONLY clockgrove.timeline_partitions
    ADD CONSTRAINT timeline_partitions_tenant_id_world_id_timeline_id_partiti_key1 UNIQUE (tenant_id, world_id, timeline_id, partition_id, space_id);

ALTER TABLE ONLY clockgrove.timeline_partitions
    ADD CONSTRAINT timeline_partitions_tenant_id_world_id_timeline_id_partitio_key UNIQUE (tenant_id, world_id, timeline_id, partition_id);

ALTER TABLE ONLY clockgrove.timelines
    ADD CONSTRAINT timelines_pkey PRIMARY KEY (tenant_id, timeline_id);

ALTER TABLE ONLY clockgrove.timelines
    ADD CONSTRAINT timelines_tenant_id_world_id_timeline_id_key UNIQUE (tenant_id, world_id, timeline_id);

ALTER TABLE ONLY clockgrove.world_memberships
    ADD CONSTRAINT world_memberships_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, space_id, principal_id);

ALTER TABLE ONLY clockgrove.world_modes
    ADD CONSTRAINT world_modes_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, space_id);

ALTER TABLE ONLY clockgrove.worlds
    ADD CONSTRAINT worlds_pkey PRIMARY KEY (tenant_id, world_id);

CREATE UNIQUE INDEX tenant_principals_system_world_idx ON clockgrove.tenant_principals USING btree (tenant_id, system_world_id) WHERE (system_world_id IS NOT NULL);

CREATE INDEX world_memberships_principal ON clockgrove.world_memberships USING btree (principal_id);

CREATE TRIGGER worlds_system_principal AFTER INSERT ON clockgrove.worlds FOR EACH ROW EXECUTE FUNCTION clockgrove.install_world_system_principal();

ALTER TABLE ONLY clockgrove.tenant_principals
    ADD CONSTRAINT tenant_principals_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES clockgrove.tenants(tenant_id);

ALTER TABLE ONLY clockgrove.timeline_partitions
    ADD CONSTRAINT timeline_partitions_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

ALTER TABLE ONLY clockgrove.timelines
    ADD CONSTRAINT timelines_tenant_id_world_id_fkey FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove.worlds(tenant_id, world_id);

ALTER TABLE ONLY clockgrove.world_memberships
    ADD CONSTRAINT world_memberships_tenant_id_principal_id_fkey FOREIGN KEY (tenant_id, principal_id) REFERENCES clockgrove.tenant_principals(tenant_id, principal_id);

ALTER TABLE ONLY clockgrove.world_memberships
    ADD CONSTRAINT world_memberships_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

ALTER TABLE ONLY clockgrove.world_modes
    ADD CONSTRAINT world_modes_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

ALTER TABLE ONLY clockgrove.worlds
    ADD CONSTRAINT worlds_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES clockgrove.tenants(tenant_id);

CREATE POLICY scoped_authority_read ON clockgrove.world_memberships FOR SELECT TO clockgrove_world_reader USING ((clockgrove.membership_in_force(world_memberships, true) AND (tenant_id = current_setting('app.tenant_id'::text, true)) AND (principal_id = current_setting('app.principal_id'::text, true)) AND (world_id = current_setting('app.world_id'::text, true)) AND (timeline_id = current_setting('app.timeline_id'::text, true)) AND (space_id = current_setting('app.space_id'::text, true)) AND clockgrove.world_is_ready(tenant_id, world_id)));

CREATE POLICY tenant_isolation ON clockgrove.tenants USING (clockgrove.has_runtime_context(tenant_id)) WITH CHECK (clockgrove.has_runtime_context(tenant_id));

CREATE POLICY tenant_isolation ON clockgrove.timeline_partitions USING (clockgrove.has_runtime_context(tenant_id)) WITH CHECK (clockgrove.has_runtime_context(tenant_id));

CREATE POLICY tenant_isolation ON clockgrove.timelines USING (clockgrove.has_runtime_context(tenant_id)) WITH CHECK (clockgrove.has_runtime_context(tenant_id));

CREATE POLICY tenant_isolation ON clockgrove.worlds USING (clockgrove.has_runtime_context(tenant_id)) WITH CHECK (clockgrove.has_runtime_context(tenant_id));

CREATE POLICY tenant_principal_isolation ON clockgrove.tenant_principals USING (((tenant_id = clockgrove.runtime_tenant_id()) AND (principal_id = clockgrove.runtime_principal_id()))) WITH CHECK (((tenant_id = clockgrove.runtime_tenant_id()) AND (principal_id = clockgrove.runtime_principal_id())));

ALTER TABLE clockgrove.tenant_principals ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.tenants ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.timeline_partitions ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.timelines ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.world_memberships ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.world_modes ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.worlds ENABLE ROW LEVEL SECURITY;

GRANT USAGE ON SCHEMA clockgrove TO clockgrove_runtime;
GRANT USAGE ON SCHEMA clockgrove TO clockgrove_world_reader;

REVOKE ALL ON FUNCTION clockgrove.has_runtime_context(row_tenant_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.has_runtime_context(row_tenant_id text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.install_world_system_principal() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.observable_world_readiness(tenant_id text, world_id text, timeline_id text, space_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.observable_world_readiness(tenant_id text, world_id text, timeline_id text, space_id text) TO clockgrove_world_reader;

REVOKE ALL ON FUNCTION clockgrove.observable_world_scopes() FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.observable_world_scopes() TO clockgrove_world_reader;

GRANT ALL ON FUNCTION clockgrove.privacy_allows(category text) TO clockgrove_runtime;

GRANT ALL ON FUNCTION clockgrove.runtime_can_access(row_tenant_id text, category text) TO clockgrove_runtime;

GRANT ALL ON FUNCTION clockgrove.runtime_principal_id() TO clockgrove_runtime;

GRANT ALL ON FUNCTION clockgrove.runtime_privacy_classes() TO clockgrove_runtime;

GRANT ALL ON FUNCTION clockgrove.runtime_tenant_id() TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.set_world_mode(t text, w text, tl text, s text, md text, why text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.set_world_mode(t text, w text, tl text, s text, md text, why text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.world_is_ready(row_tenant_id text, row_world_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.world_is_ready(row_tenant_id text, row_world_id text) TO clockgrove_world_reader;

REVOKE ALL ON FUNCTION clockgrove.world_mode(t text, w text, tl text, s text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.world_mode(t text, w text, tl text, s text) TO clockgrove_runtime;

-- The scoped_authority_read policy calls it as the world reader; definer functions as their owner.
REVOKE ALL ON FUNCTION clockgrove.membership_in_force(m clockgrove.world_memberships, with_bans boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.membership_in_force(m clockgrove.world_memberships, with_bans boolean) TO clockgrove_world_reader;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE clockgrove.tenant_principals TO clockgrove_runtime;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE clockgrove.tenants TO clockgrove_runtime;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE clockgrove.timeline_partitions TO clockgrove_runtime;

-- The branch counter is initialized by its default and moved only by the event trigger.
GRANT SELECT,DELETE ON TABLE clockgrove.timelines TO clockgrove_runtime;
GRANT INSERT (tenant_id, world_id, timeline_id, kind, state, parent_timeline_id, created_at),
      UPDATE (tenant_id, world_id, timeline_id, kind, state, parent_timeline_id, created_at)
  ON TABLE clockgrove.timelines TO clockgrove_runtime;

GRANT SELECT ON TABLE clockgrove.world_memberships TO clockgrove_world_reader;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE clockgrove.worlds TO clockgrove_runtime;
