-- Bans and identity links (issue 669), as the two reader connections. Runs as the superuser over
-- seed.sql, which authorization.sql cannot: it logs in as the runtime role and may not assume a
-- reader role.
BEGIN;
INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id)
VALUES ('tenant-a', 'principal-banned'), ('tenant-a', 'principal-revoked');
INSERT INTO clockgrove.world_memberships (
  tenant_id, world_id, timeline_id, space_id, principal_id, membership_id, persona_id,
  roles, grants, privacy_ceiling, committed_at, revoked_at, banned_at
) VALUES
  ('tenant-a', 'world-a', 'timeline-a', 'space-a', 'principal-banned', 'membership-banned',
   'persona-banned', ARRAY['member'], ARRAY['runtime:world-observe'],
   '{"version":1,"allowedCategories":["public_scene"]}', now() - interval '1 minute', now(), now()),
  ('tenant-a', 'world-a', 'timeline-a', 'space-a', 'principal-revoked', 'membership-revoked',
   'persona-revoked', ARRAY['member'], ARRAY['runtime:world-observe'],
   '{"version":1,"allowedCategories":["public_scene"]}', now() - interval '1 minute', now(), NULL);
DO $$
DECLARE constraint_name text;
BEGIN
  BEGIN
    UPDATE clockgrove.world_memberships SET banned_at = now() WHERE membership_id = 'world-membership-a';
    RAISE EXCEPTION 'a ban without a revocation was stored';
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS constraint_name = CONSTRAINT_NAME;
    IF constraint_name <> 'world_memberships_ban_revokes' THEN RAISE; END IF;
  END;
END;
$$;

-- The world reader sees a banned membership, so it can say "banned"; a merely revoked one stays absent.
SET LOCAL ROLE clockgrove_world_reader;
SELECT set_config('app.tenant_id', 'tenant-a', true), set_config('app.world_id', 'world-a', true),
       set_config('app.timeline_id', 'timeline-a', true), set_config('app.space_id', 'space-a', true);
DO $$
BEGIN
  PERFORM set_config('app.principal_id', 'principal-banned', true);
  IF (SELECT count(*) FROM clockgrove.world_memberships WHERE banned_at IS NOT NULL) <> 1 THEN
    RAISE EXCEPTION 'the world reader did not see the banned membership';
  END IF;
  IF EXISTS (SELECT 1 FROM clockgrove.observable_world_scopes()) THEN
    RAISE EXCEPTION 'a banned membership listed an observable world';
  END IF;
  PERFORM set_config('app.principal_id', 'principal-revoked', true);
  IF EXISTS (SELECT 1 FROM clockgrove.world_memberships) THEN
    RAISE EXCEPTION 'the world reader saw a revoked, unbanned membership';
  END IF;
  PERFORM set_config('app.principal_id', 'principal-a', true);
  IF (SELECT count(*) FROM clockgrove.observable_world_scopes()) <> 1 THEN
    RAISE EXCEPTION 'the live observer lost its world';
  END IF;
END;
$$;
RESET ROLE;

INSERT INTO clockgrove_management.principals (principal_id, revoked_at)
VALUES ('principal-gone', now());
UPDATE clockgrove_management.identity_links SET revoked_at = now() WHERE subject = 'subject-b';

-- The Management connection links a new pair once, never re-points a pair, revoked or not, and
-- writes identity_links only through link_identity.
SET LOCAL ROLE clockgrove_management_reader;
DO $$
DECLARE attempt text;
BEGIN
  IF NOT clockgrove_management.link_identity('test', 'subject-new', 'principal-a', 'identity-new', 'test', 'subject-a')
     OR clockgrove_management.link_identity('test', 'subject-new', 'principal-b', 'identity-other', 'test', 'subject-a')
     OR clockgrove_management.link_identity('test', 'subject-a', 'principal-b', 'identity-other', 'test', 'subject-a')
     OR clockgrove_management.link_identity('test', 'subject-b', 'principal-a', 'identity-other', 'test', 'subject-a') THEN
    RAISE EXCEPTION 'link_identity linked other than exactly the new pair';
  END IF;
  PERFORM set_config('lookup.issuer', 'test', true), set_config('lookup.subject', 'subject-new', true);
  IF NOT EXISTS (SELECT 1 FROM clockgrove_management.identity_links
      WHERE subject = 'subject-new' AND linked_by_issuer = 'test' AND linked_by_subject = 'subject-a'
        AND linked_at IS NOT NULL) THEN
    RAISE EXCEPTION 'link_identity did not record who linked the pair and when';
  END IF;
  FOREACH attempt IN ARRAY ARRAY[
    $q$SELECT clockgrove_management.link_identity('test', 'subject-gone', 'principal-gone', 'identity-gone', 'test', 'subject-a')$q$,
    $q$SELECT clockgrove_management.link_identity('test', 'subject-none', 'principal-none', 'identity-none', 'test', 'subject-a')$q$,
    $q$SELECT clockgrove_management.link_identity('test', ' subject-pad', 'principal-a', 'identity-pad', 'test', 'subject-a')$q$,
    $q$SELECT clockgrove_management.link_identity('', 'subject-empty', 'principal-a', 'identity-empty', 'test', 'subject-a')$q$,
    $q$SELECT clockgrove_management.link_identity('test', 'subject-nolinker', 'principal-a', 'identity-nolinker', '', 'subject-a')$q$,
    $q$SELECT clockgrove_management.link_identity('test', 'subject-nolinker', 'principal-a', 'identity-nolinker', 'test', NULL)$q$] LOOP
    BEGIN
      EXECUTE attempt;
      RAISE EXCEPTION 'link_identity accepted %', attempt;
    EXCEPTION WHEN invalid_parameter_value THEN NULL;
    END;
  END LOOP;
  FOREACH attempt IN ARRAY ARRAY[
    $q$INSERT INTO clockgrove_management.identity_links (issuer, subject, external_identity_id, principal_id) VALUES ('test', 'subject-x', 'identity-x', 'principal-a')$q$,
    $q$UPDATE clockgrove_management.identity_links SET principal_id = 'principal-b'$q$,
    $q$DELETE FROM clockgrove_management.identity_links$q$] LOOP
    BEGIN
      EXECUTE attempt;
      RAISE EXCEPTION 'the Management connection wrote identity_links directly: %', attempt;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
END;
$$;
RESET ROLE;
DO $$
BEGIN
  IF (SELECT string_agg(subject || '>' || principal_id || '>' || external_identity_id, ','
        ORDER BY subject) FROM clockgrove_management.identity_links)
     IS DISTINCT FROM 'subject-a>principal-a>identity-a,subject-b>principal-b>identity-b,subject-new>principal-a>identity-new' THEN
    RAISE EXCEPTION 'identity links changed beyond the one new pair';
  END IF;
END;
$$;

-- The caller's membership stamp (issue 1970): only the runtime role runs it, only for its own
-- tenant and principal, and it moves with a ban, a revocation or a grant change, and with nothing else.
DO $$
DECLARE
  stamp CONSTANT text := $q$SELECT clockgrove.caller_membership_stamp('tenant-a', 'world-a', 'timeline-a', 'space-a', 'principal-a')$q$;
  stranger text;
  base text;
  again text;
  granted text;
  revoked text;
  banned text;
BEGIN
  SELECT string_agg(rolname, ', ') INTO stranger FROM pg_roles
   WHERE rolname LIKE 'clockgrove\_%' AND NOT rolsuper
     AND rolname NOT IN ('clockgrove_runtime', 'clockgrove_migrator')
     AND has_function_privilege(oid, 'clockgrove.caller_membership_stamp(text,text,text,text,text)', 'EXECUTE');
  IF stranger IS NOT NULL OR EXISTS (
       SELECT 1 FROM pg_proc, aclexplode(proacl) AS acl
        WHERE oid = 'clockgrove.caller_membership_stamp(text,text,text,text,text)'::regprocedure
          AND acl.grantee = 0) THEN
    RAISE EXCEPTION 'a role other than the runtime may read the membership stamp: %', coalesce(stranger, 'PUBLIC');
  END IF;
  FOREACH stranger IN ARRAY ARRAY['clockgrove_world_reader', 'clockgrove_management_reader'] LOOP
    EXECUTE format('SET LOCAL ROLE %I', stranger);
    BEGIN
      EXECUTE stamp;
      RAISE EXCEPTION '% read the membership stamp', stranger;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    RESET ROLE;
  END LOOP;

  PERFORM set_config('app.tenant_id', 'tenant-a', true), set_config('app.principal_id', 'principal-a', true);
  SET LOCAL ROLE clockgrove_runtime;
  EXECUTE stamp INTO base;
  IF base !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'the runtime got no stamp for its own membership: %', base;
  END IF;
  IF clockgrove.caller_membership_stamp('tenant-b', 'world-b', 'timeline-b', 'space-b', 'principal-a') IS NOT NULL
     OR clockgrove.caller_membership_stamp('tenant-a', 'world-a', 'timeline-a', 'space-a', 'principal-a2') IS NOT NULL THEN
    RAISE EXCEPTION 'the runtime read a stamp for another tenant or principal than its own';
  END IF;
  RESET ROLE;

  UPDATE clockgrove.world_memberships SET grants = grants || 'runtime:other'::text
   WHERE membership_id = 'world-membership-a2';
  SET LOCAL ROLE clockgrove_runtime;
  EXECUTE stamp INTO again;
  RESET ROLE;
  IF again IS DISTINCT FROM base THEN
    RAISE EXCEPTION 'the stamp moved without a change to the caller''s standing';
  END IF;

  UPDATE clockgrove.world_memberships SET grants = grants || 'runtime:other'::text
   WHERE membership_id = 'world-membership-a';
  SET LOCAL ROLE clockgrove_runtime;
  EXECUTE stamp INTO granted;
  RESET ROLE;
  UPDATE clockgrove.world_memberships SET revoked_at = statement_timestamp()
   WHERE membership_id = 'world-membership-a';
  SET LOCAL ROLE clockgrove_runtime;
  EXECUTE stamp INTO revoked;
  RESET ROLE;
  UPDATE clockgrove.world_memberships SET banned_at = statement_timestamp()
   WHERE membership_id = 'world-membership-a';
  SET LOCAL ROLE clockgrove_runtime;
  EXECUTE stamp INTO banned;
  RESET ROLE;
  IF granted = base OR revoked = granted OR banned = revoked OR banned = granted
     OR revoked IS NULL OR banned IS NULL THEN
    RAISE EXCEPTION 'a grant change, revocation or ban left the stamp in place';
  END IF;
END;
$$;
ROLLBACK;

SELECT 'identity_bans_ok';
