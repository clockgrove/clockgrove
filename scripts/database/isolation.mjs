// Shared effective catalog verification; no credentials or provider calls.
// The runtime connection's own check: it is the runtime role and cannot create in the canonical schema.
export const runtimeRoleIsolationQuery =
  "SELECT current_user = 'clockgrove_runtime' AND NOT has_schema_privilege(current_user, 'clockgrove', 'CREATE') AS isolated";
const isolationQuery = (providerLogin) => `
      WITH RECURSIVE effective AS (
        SELECT oid AS role_oid, oid AS inherited FROM pg_roles WHERE rolname IN ('clockgrove_runtime', 'clockgrove_support', 'clockgrove_backup', 'clockgrove_management_reader', 'clockgrove_mcp_secrets')
        UNION
        SELECT effective.role_oid, membership.roleid FROM effective JOIN pg_auth_members membership ON membership.member = effective.inherited
      ) SELECT
        current_user = 'clockgrove_migrator' AS migration_identity,
        (SELECT count(*) = 6 FROM pg_roles WHERE rolname IN ('clockgrove_migrator', 'clockgrove_runtime', 'clockgrove_support', 'clockgrove_backup', 'clockgrove_management_reader', 'clockgrove_mcp_secrets')) AS declared_roles,
        NOT EXISTS (SELECT 1 FROM effective JOIN pg_roles role ON role.oid = effective.inherited WHERE role.rolsuper OR role.rolbypassrls OR role.rolcreatedb OR role.rolcreaterole OR role.rolname IN ('clockgrove_migrator', 'neon_superuser')) AS effective_isolation,
        NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('clockgrove_runtime', 'clockgrove_support', 'clockgrove_backup', 'clockgrove_management_reader', 'clockgrove_mcp_secrets') AND (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole)) AS direct_isolation,
        NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'clockgrove' AND has_schema_privilege('clockgrove_runtime', oid, 'CREATE')) AS no_runtime_schema_create,
        NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'clockgrove' AND c.relkind = 'r' AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity)) AS forced_rls,
        NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('clockgrove', 'clockgrove_management', 'clockgrove_mcp') AND c.relkind = 'r' AND (has_table_privilege('clockgrove_support', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR has_table_privilege('clockgrove_backup', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))) AS support_backup_read_only,
        NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_roles owner ON owner.oid = c.relowner WHERE n.nspname IN ('clockgrove', 'clockgrove_management', 'clockgrove_mcp') AND owner.rolname != 'clockgrove_migrator') AS migration_ownership,
        (SELECT count(*) = 3 FROM pg_namespace WHERE nspname IN ('clockgrove', 'clockgrove_management', 'clockgrove_mcp') AND nspowner = 'clockgrove_migrator'::regrole) AS migration_schema_ownership,
        NOT EXISTS (
          SELECT 1 FROM effective JOIN pg_roles role ON role.oid = effective.role_oid CROSS JOIN pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE role.rolname = 'clockgrove_management_reader'
            AND n.nspname IN ('clockgrove', 'clockgrove_management', 'clockgrove_mcp') AND c.relkind IN ('r', 'S')
            AND (CASE WHEN c.relkind = 'S' THEN has_sequence_privilege(effective.inherited, c.oid, 'USAGE,SELECT,UPDATE')
              ELSE has_table_privilege(effective.inherited, c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') END)
        ) AS readers_cannot_write,
        NOT EXISTS (
          SELECT 1 FROM effective JOIN pg_roles role ON role.oid = effective.role_oid CROSS JOIN pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE role.rolname = 'clockgrove_management_reader'
            AND n.nspname IN ('clockgrove', 'clockgrove_management', 'clockgrove_mcp') AND c.relkind = 'r'
            AND has_table_privilege(effective.inherited, c.oid, 'SELECT')
        ) AS readers_scoped_select,
        NOT EXISTS (SELECT 1 FROM effective JOIN pg_roles role ON role.oid = effective.role_oid CROSS JOIN pg_namespace n
          WHERE role.rolname IN ('clockgrove_management_reader', 'clockgrove_mcp_secrets')
          AND n.nspname IN ('clockgrove', 'clockgrove_management', 'public')
          AND has_schema_privilege(effective.inherited, n.oid, 'CREATE')) AS readers_cannot_create,
        NOT EXISTS (SELECT 1 FROM effective JOIN pg_roles role ON role.oid = effective.role_oid WHERE role.rolname IN ('clockgrove_management_reader', 'clockgrove_mcp_secrets')
          AND has_function_privilege(effective.inherited, 'clockgrove.execute_journal(bytea,jsonb,text)', 'EXECUTE')) AS readers_cannot_execute_journal,
        (SELECT array_agg(c.relname::text ORDER BY c.relname) =
          ARRAY['guest_claims','guest_places','identity_links','principals','workspace_memberships']
          AND bool_and(c.relrowsecurity AND c.relforcerowsecurity)
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'clockgrove_management' AND c.relkind = 'r') AS management_forced_rls,
        has_function_privilege('clockgrove_management_reader', 'clockgrove_management.link_identity(text,text,text,text,text,text)', 'EXECUTE')
          AND NOT EXISTS (SELECT 1 FROM effective JOIN pg_roles role ON role.oid = effective.role_oid
            WHERE role.rolname <> 'clockgrove_management_reader'
              AND has_function_privilege(effective.inherited, 'clockgrove_management.link_identity(text,text,text,text,text,text)', 'EXECUTE'))
          AS identity_link_grant,
        NOT EXISTS (SELECT 1 FROM effective JOIN pg_roles role ON role.oid = effective.role_oid
          CROSS JOIN unnest(ARRAY['clockgrove_management.identity_links','clockgrove_management.workspace_memberships','clockgrove.world_memberships']) AS relation
          WHERE role.rolname = 'clockgrove_runtime' AND has_any_column_privilege(effective.inherited, relation, 'SELECT,INSERT,UPDATE,REFERENCES')) AS runtime_no_authority_tables,
        has_schema_privilege('clockgrove_runtime', 'clockgrove_management', 'USAGE')
          AND NOT has_schema_privilege('clockgrove_runtime', 'clockgrove_management', 'CREATE')
          AND has_function_privilege('clockgrove_runtime', 'clockgrove_management.admit_world_guest(text,text,text,text,text)', 'EXECUTE')
          AND NOT EXISTS (SELECT 1 FROM effective JOIN pg_roles role ON role.oid = effective.role_oid
            WHERE role.rolname <> 'clockgrove_runtime'
              AND has_function_privilege(effective.inherited, 'clockgrove_management.admit_world_guest(text,text,text,text,text)', 'EXECUTE'))
          AS guest_admission_grant,
        NOT EXISTS (SELECT 1 FROM effective JOIN pg_roles role ON role.oid = effective.role_oid CROSS JOIN pg_namespace n
          WHERE role.rolname = 'clockgrove_management_reader'
            AND (has_schema_privilege(effective.inherited, n.oid, 'CREATE')
              OR (n.nspname LIKE 'clockgrove%' AND n.nspname <> 'clockgrove_management' AND has_schema_privilege(effective.inherited, n.oid, 'USAGE'))))
          AS identity_writers_schemas,
        NOT EXISTS (SELECT 1 FROM effective JOIN pg_roles role ON role.oid = effective.role_oid CROSS JOIN pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE (role.rolname = 'clockgrove_management_reader' AND n.nspname LIKE 'clockgrove%' OR role.rolname = 'clockgrove_runtime' AND n.nspname = 'clockgrove_management') AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
            AND (CASE WHEN c.relkind = 'S' THEN has_sequence_privilege(effective.inherited, c.oid, 'USAGE,SELECT,UPDATE')
              ELSE has_table_privilege(effective.inherited, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                OR has_any_column_privilege(effective.inherited, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES') END))
          AS identity_writers_no_tables,
        NOT EXISTS (SELECT 1 FROM effective JOIN pg_roles role ON role.oid = effective.role_oid CROSS JOIN pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE (role.rolname = 'clockgrove_management_reader' AND n.nspname LIKE 'clockgrove%'
              OR role.rolname = 'clockgrove_runtime' AND n.nspname = 'clockgrove_management')
            AND has_schema_privilege(effective.inherited, n.oid, 'USAGE')
            AND has_function_privilege(effective.inherited, p.oid, 'EXECUTE')
            AND p.oid <> CASE role.rolname
              WHEN 'clockgrove_runtime' THEN 'clockgrove_management.admit_world_guest(text,text,text,text,text)'::regprocedure
              ELSE 'clockgrove_management.link_identity(text,text,text,text,text,text)'::regprocedure END)
          AS identity_writers_one_function,
        (SELECT rolcanlogin = ${providerLogin} AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreatedb AND NOT rolcreaterole
           FROM pg_roles WHERE rolname = 'clockgrove_mcp_secrets') AS secret_provider_isolated_role,
        has_schema_privilege('clockgrove_mcp_secrets', 'clockgrove_mcp', 'USAGE')
          AND NOT has_schema_privilege('clockgrove_mcp_secrets', 'clockgrove_mcp', 'CREATE')
          AND has_table_privilege('clockgrove_mcp_secrets', 'clockgrove_mcp.credentials', 'SELECT')
          AND has_table_privilege('clockgrove_mcp_secrets', 'clockgrove_mcp.credentials', 'INSERT')
          AND has_table_privilege('clockgrove_mcp_secrets', 'clockgrove_mcp.credentials', 'UPDATE')
          AND NOT has_table_privilege('clockgrove_mcp_secrets', 'clockgrove_mcp.credentials',
            'DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN') AS secret_provider_grants,
        NOT EXISTS (SELECT 1 FROM effective JOIN pg_roles role ON role.oid = effective.role_oid
          WHERE role.rolname <> 'clockgrove_mcp_secrets' AND
            (has_schema_privilege(effective.inherited, 'clockgrove_mcp', 'USAGE') OR
             has_table_privilege(effective.inherited, 'clockgrove_mcp.credentials', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')))
          AS no_ordinary_secret_access,
        (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class
           WHERE oid = 'clockgrove_mcp.credentials'::regclass) AS secret_provider_forced_rls,
        NOT EXISTS (SELECT 1 FROM effective JOIN pg_roles role ON role.oid = effective.role_oid
          CROSS JOIN pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE role.rolname = 'clockgrove_mcp_secrets'
            AND n.nspname IN ('clockgrove', 'clockgrove_management', 'clockgrove_birth')
            AND c.relkind IN ('r', 'p')
            AND has_table_privilege(effective.inherited, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))
          AS secret_provider_no_canonical_access`;

export const databaseIsolationQuery = isolationQuery(false);
export const fixtureDatabaseIsolationQuery = `${isolationQuery(true)},
  (SELECT rolcanlogin AND NOT (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolinherit OR rolreplication)
      AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid)
      AND NOT has_schema_privilege(r.oid,'clockgrove','CREATE')
      AND NOT has_schema_privilege(r.oid,'clockgrove_mcp','USAGE')
      AND NOT has_table_privilege(r.oid,'clockgrove_mcp.credentials','SELECT,INSERT,UPDATE,DELETE')
      AND NOT has_function_privilege(r.oid,'clockgrove.execute_journal(bytea,jsonb,text)','EXECUTE')
      AND NOT has_any_column_privilege(r.oid,'clockgrove.journal_events','INSERT,UPDATE')
      AND has_table_privilege(r.oid,'clockgrove.effect_intents','INSERT')
      AND has_table_privilege(r.oid,'clockgrove.research_partition_clock','SELECT')
    FROM pg_roles r WHERE rolname = 'clockgrove_research_executor') AS research_executor_isolated`;
