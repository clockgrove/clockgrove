-- Reviewed role provisioning and privilege normalization, run by the migration role in one
-- transaction. Neon makes every role created through its API a member of neon_superuser, which
-- reads and writes all data and which a non-superuser cannot revoke, so the restricted roles are
-- created here with SQL instead (https://neon.com/docs/manage/roles). On PostgreSQL 16 and later
-- the creating role administers each role it creates, so later runs can alter them.
-- deployment-roles.mjs prepends the psql variables password_<role key> on standard input, so the
-- passwords never appear in arguments, the environment or logs. A failed check raises
-- "clockgrove role check: <role> <problem>", which the deploy reports by name.
-- Never grant runtime, support, backup or the readers the migration/provider operator role.
CREATE FUNCTION pg_temp.check_existing_roles(fixture boolean) RETURNS void
LANGUAGE plpgsql AS $preconditions$
DECLARE
  restricted text;
  parents text;
BEGIN
  IF NOT (SELECT rolsuper OR rolcreaterole FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'clockgrove role check: % lacks CREATEROLE', current_user;
  END IF;
  -- An existing restricted role must be one this role created: no role membership, administered
  -- by this role. A Neon API role fails here, by name, before anything changes.
  FOREACH restricted IN ARRAY ARRAY['clockgrove_runtime', 'clockgrove_support', 'clockgrove_backup', 'clockgrove_management_reader', 'clockgrove_guest_admission', 'clockgrove_mcp_secrets','clockgrove_research_executor'] LOOP
    CONTINUE WHEN NOT fixture AND restricted = 'clockgrove_research_executor';
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = restricted);
    SELECT string_agg(parent.rolname, ', ' ORDER BY parent.rolname) INTO parents
      FROM pg_auth_members membership
      JOIN pg_roles member ON member.oid = membership.member
      JOIN pg_roles parent ON parent.oid = membership.roleid
     WHERE member.rolname = restricted;
    IF parents IS NOT NULL THEN
      RAISE EXCEPTION 'clockgrove role check: % is a member of %', restricted, parents;
    END IF;
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AND NOT EXISTS (
      SELECT 1
        FROM pg_auth_members membership
        JOIN pg_roles member ON member.oid = membership.member
        JOIN pg_roles granted ON granted.oid = membership.roleid
       WHERE granted.rolname = restricted AND member.rolname = current_user AND membership.admin_option
    ) THEN
      RAISE EXCEPTION 'clockgrove role check: % is not administered by %', restricted, current_user;
    END IF;
  END LOOP;
END;
$preconditions$;
SELECT pg_temp.check_existing_roles(:{?password_researchExecutor});

SELECT format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS', restricted)
  FROM unnest(ARRAY['clockgrove_runtime', 'clockgrove_support', 'clockgrove_backup', 'clockgrove_management_reader', 'clockgrove_mcp_secrets']) AS restricted
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = restricted)
\gexec

-- Sets one role's login, password and attributes. The password arrives as a bound parameter and
-- the ALTER runs inside this function, so neither the statement text that pg_stat_statements
-- stores nor a failed statement the server logs carries it, and a refusal (such as a password
-- policy) raises only the role name and SQLSTATE. CREATEDB, REPLICATION and BYPASSRLS are cleared
-- only to undo drift: clearing one needs the attribute itself, so drift the migration role cannot
-- clear is refused by name. The postconditions check all three.
CREATE FUNCTION pg_temp.set_password(target text, secret text) RETURNS void
LANGUAGE plpgsql AS $set_password$
DECLARE
  existing pg_roles%ROWTYPE;
  caller pg_roles%ROWTYPE;
BEGIN
  SELECT * INTO existing FROM pg_roles WHERE rolname = target;
  SELECT * INTO caller FROM pg_roles WHERE rolname = current_user;
  IF NOT caller.rolsuper THEN
    IF existing.rolcreatedb AND NOT caller.rolcreatedb THEN
      RAISE EXCEPTION 'clockgrove role check: % has CREATEDB, which % cannot clear', target, current_user;
    END IF;
    IF existing.rolreplication AND NOT caller.rolreplication THEN
      RAISE EXCEPTION 'clockgrove role check: % has REPLICATION, which % cannot clear', target, current_user;
    END IF;
    IF existing.rolbypassrls AND NOT caller.rolbypassrls THEN
      RAISE EXCEPTION 'clockgrove role check: % has BYPASSRLS, which % cannot clear', target, current_user;
    END IF;
  END IF;
  BEGIN
    EXECUTE format(
      'ALTER ROLE %I %s NOCREATEROLE NOINHERIT%s%s%s PASSWORD %L',
      target,
      CASE WHEN secret IS NULL THEN 'NOLOGIN' ELSE 'LOGIN' END,
      CASE WHEN existing.rolcreatedb THEN ' NOCREATEDB' ELSE '' END,
      CASE WHEN existing.rolreplication THEN ' NOREPLICATION' ELSE '' END,
      CASE WHEN existing.rolbypassrls THEN ' NOBYPASSRLS' ELSE '' END,
      secret
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'clockgrove role check: % password not set (%)', target, SQLSTATE;
  END;
END;
$set_password$;

-- The values are letters and digits only, so psql's unquoted interpolation passes each exactly.
SELECT pg_temp.set_password($1, $2) \bind 'clockgrove_runtime' :password_runtime \g
SELECT pg_temp.set_password($1, $2) \bind 'clockgrove_support' :password_support \g
SELECT pg_temp.set_password($1, $2) \bind 'clockgrove_backup' :password_backup \g
SELECT pg_temp.set_password($1, $2) \bind 'clockgrove_management_reader' :password_management \g
-- Retire credentials on projects provisioned before the pooled caller check.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'clockgrove_world_reader' AND rolcanlogin) THEN
    ALTER ROLE clockgrove_world_reader NOLOGIN PASSWORD NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'clockgrove_guest_admission') THEN
    ALTER ROLE clockgrove_guest_admission NOLOGIN PASSWORD NULL;
  END IF;
END $$;
\if :{?password_researchExecutor}
SELECT 'CREATE ROLE clockgrove_research_executor NOLOGIN NOINHERIT'
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='clockgrove_research_executor')
\gexec
SELECT pg_temp.set_password($1, $2) \bind 'clockgrove_research_executor' :password_researchExecutor \g
\endif
\if :{?password_mcpSecrets}
SELECT pg_temp.set_password($1, $2) \bind 'clockgrove_mcp_secrets' :password_mcpSecrets \g
\else
SELECT pg_temp.set_password('clockgrove_mcp_secrets', NULL);
\endif

-- Every restricted role ends with no role membership and no elevated or unexpected attribute.
CREATE FUNCTION pg_temp.check_roles(provider_login boolean) RETURNS void
LANGUAGE plpgsql AS $postconditions$
DECLARE
  restricted record;
BEGIN
  FOR restricted IN
    SELECT role.rolname,
           role.rolcanlogin <> (provider_login OR role.rolname NOT IN ('clockgrove_mcp_secrets','clockgrove_research_executor')) OR role.rolsuper
             OR role.rolcreatedb OR role.rolcreaterole OR role.rolinherit OR role.rolreplication
             OR role.rolbypassrls AS elevated,
           (SELECT string_agg(parent.rolname, ', ' ORDER BY parent.rolname)
              FROM pg_auth_members membership JOIN pg_roles parent ON parent.oid = membership.roleid
             WHERE membership.member = role.oid) AS parents
      FROM pg_roles role
     WHERE role.rolname IN ('clockgrove_runtime', 'clockgrove_support', 'clockgrove_backup', 'clockgrove_management_reader', 'clockgrove_mcp_secrets')
        OR (provider_login AND role.rolname='clockgrove_research_executor')
  LOOP
    IF restricted.parents IS NOT NULL THEN
      RAISE EXCEPTION 'clockgrove role check: % is a member of %', restricted.rolname, restricted.parents;
    END IF;
    IF restricted.elevated THEN
      RAISE EXCEPTION 'clockgrove role check: % has an elevated or unexpected attribute', restricted.rolname;
    END IF;
  END LOOP;
END;
$postconditions$;
SELECT pg_temp.check_roles(:{?password_mcpSecrets});

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
DO $database$
BEGIN
  EXECUTE format('REVOKE CREATE ON DATABASE %I FROM PUBLIC', current_database());
END;
$database$;
