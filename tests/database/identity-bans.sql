-- Run as each deployed login over seed.sql, sharing one backend. Standings expire
-- with their calls, even if settings from another caller are already installed.
BEGIN;
SET LOCAL ROLE clockgrove_runtime;
DO $$
DECLARE
  a jsonb;
  b jsonb;
  attempt text;
BEGIN
  FOREACH attempt IN ARRAY ARRAY[
    'SELECT * FROM clockgrove_management.identity_links',
    'SELECT * FROM clockgrove_management.workspace_memberships',
    'SELECT * FROM clockgrove.world_memberships'
  ] LOOP
    BEGIN
      EXECUTE attempt;
      RAISE EXCEPTION 'runtime could read authority tables: %', attempt;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
  BEGIN
    PERFORM clockgrove_management.admit_world_guest(
      'urn:clockgrove:private-games','closed','tenant-a','world-a','timeline-a');
    RAISE EXCEPTION 'guest entered without an installed guest policy';
  EXCEPTION WHEN insufficient_privilege THEN
    IF SQLERRM <> 'this world does not let guests join its shared space' THEN RAISE; END IF;
  END;
  a := clockgrove.check_caller('test','subject-a','tenant-a','world-a','timeline-a','space-a','a','a',NULL);
  b := clockgrove.check_caller('test','subject-b','tenant-b','world-b','timeline-b','space-b','b','b',NULL);
  IF (a->>'principal_id', a#>>'{workspace,membership_id}', a#>>'{membership,membership_id}')
       IS DISTINCT FROM ('principal-a','workspace-membership-a','world-membership-a')
     OR (b->>'principal_id', b#>>'{workspace,membership_id}', b#>>'{membership,membership_id}')
       IS DISTINCT FROM ('principal-b','workspace-membership-b','world-membership-b')
     OR a::text ~ 'issuer|subject|"test"|principal-b' OR b::text ~ 'issuer|subject|"test"|principal-a'
     OR clockgrove.check_caller('test','subject-b','tenant-a','world-a','timeline-a','space-a','b','b',NULL)
       IS DISTINCT FROM '{"external_identity_id":"identity-b","principal_id":"principal-b","workspace":null,
          "membership":null,"recorded":null,"conversation":null,"physical":null,"refusal":null}'::jsonb
     OR clockgrove.check_caller('test','subject-a',NULL,NULL,NULL,NULL,NULL,NULL,NULL)
       IS DISTINCT FROM '{"principal_id":"principal-a","external_identity_id":"identity-a"}'::jsonb
     OR clockgrove.check_caller('other','subject-a',NULL,NULL,NULL,NULL,NULL,NULL,NULL) IS DISTINCT FROM '{}'::jsonb
     OR clockgrove.check_caller('test',' subject-a',NULL,NULL,NULL,NULL,NULL,NULL,NULL) IS DISTINCT FROM '{}'::jsonb THEN
    RAISE EXCEPTION 'caller standing was not isolated to the exact pair and scope';
  END IF;
END;
$$;
ROLLBACK;

BEGIN;
DO $$
BEGIN
  IF clockgrove.runtime_principal_id() IS NOT NULL OR clockgrove.runtime_tenant_id() IS NOT NULL
     OR current_setting('application_name') IN ('a','b')
     OR nullif(current_setting('app.request_id',true),'') IS NOT NULL THEN
    RAISE EXCEPTION 'caller settings escaped the transaction';
  END IF;
END;
$$;

-- Make world-a a shared town. Admission is available here, but check_caller
-- cannot create the first membership or a link even under this policy.
DELETE FROM clockgrove_birth.kept_worlds WHERE tenant_id='tenant-a';
INSERT INTO clockgrove_birth.pack_artifact_resources
  (tenant_id,pack_id,pack_version,resource_kind,resource_id,resource_version,path,sha256,content)
SELECT 'tenant-a','pack','1','policies','visitor',1,'visitor.json',encode(sha256(bytes),'hex'),bytes
FROM (SELECT convert_to('{"type":"clockgrove.visitor-policy","sharedGuests":true}', 'UTF8') AS bytes) policy;
DO $$
DECLARE
  issuer_name CONSTANT text := 'urn:clockgrove:private-games';
  guest text;
  answer jsonb;
  reserved boolean;
  expected text;
BEGIN
  SET LOCAL ROLE clockgrove_runtime;
  answer := clockgrove.check_caller(issuer_name,'return','tenant-a','world-a','timeline-a','space-a','r','r','play');
  RESET ROLE;
  IF answer IS DISTINCT FROM '{}'::jsonb OR EXISTS (SELECT FROM clockgrove_management.identity_links WHERE subject='return')
      OR EXISTS (SELECT FROM clockgrove_management.guest_places WHERE tenant_id='tenant-a') THEN
    RAISE EXCEPTION 'caller check admitted a new guest';
  END IF;
  SET LOCAL ROLE clockgrove_runtime;
  BEGIN
    PERFORM clockgrove_management.admit_world_guest('test','subject-a','tenant-a','world-a','timeline-a');
    RAISE EXCEPTION 'guest admission accepted an ordinary member identity';
  EXCEPTION WHEN insufficient_privilege THEN
    IF SQLERRM <> 'guest admission needs a private-game guest issuer' THEN RAISE; END IF;
  END;
  SELECT admitted_principal_id INTO STRICT guest FROM clockgrove_management.admit_world_guest(
      issuer_name,'return','tenant-a','world-a','timeline-a');
  PERFORM clockgrove_management.admit_world_guest(issuer_name,'other','tenant-a','world-a','timeline-a');
  RESET ROLE;
  IF NOT EXISTS (SELECT FROM clockgrove.world_memberships WHERE principal_id=guest
      AND tenant_id='tenant-a' AND world_id='world-a' AND timeline_id='timeline-a'
      AND roles=ARRAY['world-member','world-guest']
      AND grants=ARRAY['runtime:world-observe','runtime:world-command']) THEN
    RAISE EXCEPTION 'admission did not grant exactly guest play';
  END IF;
  UPDATE clockgrove_management.guest_places SET last_seen=-1 WHERE principal_id=guest;
  SET LOCAL ROLE clockgrove_runtime;
  answer := clockgrove.check_caller(issuer_name,'return','tenant-a','world-a','timeline-a','space-a','r','r',NULL);
  RESET ROLE;
  IF answer#>>'{membership,principal_id}' IS DISTINCT FROM guest OR
     (SELECT last_seen FROM clockgrove_management.guest_places WHERE principal_id=guest) IS DISTINCT FROM -1 THEN
    RAISE EXCEPTION 'pre-body town lookup failed to read standing without renewal';
  END IF;
  SET LOCAL ROLE clockgrove_runtime;
  answer := clockgrove.check_caller(issuer_name,'return','tenant-a','world-a','timeline-a','space-a','r','r','play');
  RESET ROLE;
  IF answer->>'principal_id' IS DISTINCT FROM guest OR answer->>'refusal' IS NOT NULL OR
     (SELECT last_seen FROM clockgrove_management.guest_places WHERE principal_id=guest) IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'caller check did not renew the existing guest';
  END IF;
  DELETE FROM clockgrove_management.guest_places WHERE principal_id=guest;
  UPDATE clockgrove_birth.guest_limits SET guest_limit=1 WHERE tenant_id='tenant-a';
  FOREACH expected IN ARRAY ARRAY['world-full','guest-signed-in'] LOOP
    IF expected='guest-signed-in' THEN
      INSERT INTO clockgrove_management.guest_claims(tenant_id,world_id,guest_id,account_id,pass_digest)
      VALUES ('tenant-a','world-a',guest,'principal-a',repeat('a',64));
    END IF;
    DELETE FROM clockgrove.world_mcp_budgets WHERE principal_id=guest;
    SET LOCAL ROLE clockgrove_runtime;
    answer := clockgrove.check_caller(issuer_name,'return','tenant-a','world-a','timeline-a','space-a','r','r',NULL);
    IF answer->>'principal_id' IS DISTINCT FROM guest OR answer->>'refusal' IS NOT NULL THEN
      RAISE EXCEPTION 'pre-body town lookup refused the caller for %', expected;
    END IF;
    PERFORM set_config('app.principal_id',guest,true);
    WITH budget AS MATERIALIZED (SELECT clockgrove.reserve_world_mcp_request('exchange',1) AS accepted)
    SELECT accepted, clockgrove.check_caller(issuer_name,'return','tenant-a','world-a','timeline-a','space-a','r','r','play')
      INTO STRICT reserved, answer FROM budget;
    RESET ROLE;
    IF reserved IS NOT TRUE OR answer->>'refusal' IS DISTINCT FROM expected OR
       (SELECT calls FROM clockgrove.world_mcp_budgets WHERE principal_id=guest) IS DISTINCT FROM 1 THEN
      RAISE EXCEPTION '% did not preserve the reservation', expected;
    END IF;
  END LOOP;
END;
$$;
ROLLBACK;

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

SAVEPOINT ban_callers;
INSERT INTO clockgrove_management.principals (principal_id) VALUES ('principal-banned'), ('principal-revoked');
INSERT INTO clockgrove_management.identity_links (issuer,subject,external_identity_id,principal_id)
VALUES ('test','banned','identity-banned','principal-banned'), ('test','revoked','identity-revoked','principal-revoked');
SET LOCAL ROLE clockgrove_runtime;
DO $$
DECLARE banned jsonb;
BEGIN
  banned := clockgrove.check_caller('test','banned','tenant-a','world-a','timeline-a','space-a',NULL,NULL,NULL)->'membership';
  IF banned->>'banned_at' IS NULL OR banned ? 'grants' OR banned ? 'roles' THEN
    RAISE EXCEPTION 'the banned membership must convey only the ban';
  END IF;
  IF EXISTS (SELECT 1 FROM clockgrove.observable_world_scopes()) THEN
    RAISE EXCEPTION 'a banned membership listed an observable world';
  END IF;
  IF clockgrove.check_caller('test','revoked','tenant-a','world-a','timeline-a','space-a',NULL,NULL,NULL)->'membership'
       IS DISTINCT FROM 'null'::jsonb THEN
    RAISE EXCEPTION 'the runtime saw a revoked, unbanned membership';
  END IF;
  PERFORM set_config('app.principal_id', 'principal-a', true);
  IF (SELECT count(*) FROM clockgrove.observable_world_scopes()) <> 1 THEN
    RAISE EXCEPTION 'the live observer lost its world';
  END IF;
END;
$$;
ROLLBACK TO ban_callers;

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
    $q$SELECT * FROM clockgrove_management.identity_links$q$,
    $q$SELECT * FROM clockgrove_management.workspace_memberships$q$,
    $q$INSERT INTO clockgrove_management.identity_links (issuer, subject, external_identity_id, principal_id) VALUES ('test', 'subject-x', 'identity-x', 'principal-a')$q$,
    $q$UPDATE clockgrove_management.identity_links SET principal_id = 'principal-b'$q$,
    $q$DELETE FROM clockgrove_management.identity_links$q$] LOOP
    BEGIN
      EXECUTE attempt;
      RAISE EXCEPTION 'the Management connection accessed authority tables directly: %', attempt;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
END;
$$;
RESET ROLE;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM clockgrove_management.identity_links
      WHERE subject = 'subject-new' AND linked_by_issuer = 'test' AND linked_by_subject = 'subject-a'
        AND linked_at IS NOT NULL) THEN
    RAISE EXCEPTION 'link_identity did not record who linked the pair and when';
  END IF;
  IF (SELECT string_agg(subject || '>' || principal_id || '>' || external_identity_id, ','
        ORDER BY subject) FROM clockgrove_management.identity_links)
     IS DISTINCT FROM 'subject-a>principal-a>identity-a,subject-b>principal-b>identity-b,subject-later>principal-later>identity-later,subject-new>principal-a>identity-new' THEN
    RAISE EXCEPTION 'identity links changed beyond the one new pair';
  END IF;
END;
$$;

-- The caller's membership stamp (issue 1970): only the runtime role runs it, only for its own
-- tenant, principal and identity link. It moves with a ban, a revocation, a grant change, a workspace
-- change or a link's change, never comes back after a change is undone, and is NULL whenever the
-- caller holds nothing a remembered answer could stand on.
DO $$
DECLARE
  stamp CONSTANT text := $q$SELECT clockgrove.caller_membership_stamp('tenant-a', 'world-a', 'timeline-a', 'space-a', 'principal-a', 'identity-a')$q$;
  signature CONSTANT text := 'clockgrove.caller_membership_stamp(text,text,text,text,text,text)';
  stranger text;
  base text;
  again text;
  granted text;
  restored text;
  workspace text;
  unlinked text;
  relinked text;
  gone text;
  revoked text;
  banned text;
BEGIN
  SELECT string_agg(rolname, ', ') INTO stranger FROM pg_roles
   WHERE rolname LIKE 'clockgrove\_%' AND NOT rolsuper
     AND rolname NOT IN ('clockgrove_runtime', 'clockgrove_migrator')
     AND has_function_privilege(oid, signature, 'EXECUTE');
  IF stranger IS NOT NULL OR EXISTS (
       SELECT 1 FROM pg_proc, aclexplode(proacl) AS acl
        WHERE oid = signature::regprocedure AND acl.grantee = 0) THEN
    RAISE EXCEPTION 'a role other than the runtime may read the membership stamp: %', coalesce(stranger, 'PUBLIC');
  END IF;
  FOREACH stranger IN ARRAY ARRAY['clockgrove_management_reader'] LOOP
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
  IF base IS NULL OR base !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'the runtime got no stamp for its own membership: %', base;
  END IF;
  IF clockgrove.caller_membership_stamp('tenant-b', 'world-b', 'timeline-b', 'space-b', 'principal-a', 'identity-a') IS NOT NULL
     OR clockgrove.caller_membership_stamp('tenant-a', 'world-a', 'timeline-a', 'space-a', 'principal-a2', 'identity-a') IS NOT NULL
     OR clockgrove.caller_membership_stamp('tenant-a', 'world-a', 'timeline-a', 'space-a', 'principal-a', 'identity-b') IS NOT NULL THEN
    RAISE EXCEPTION 'the runtime read a stamp for another tenant, principal or identity than its own';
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

  -- A right granted and taken back again leaves a new stamp: an answer read in between stays apart.
  UPDATE clockgrove.world_memberships SET grants = grants || 'runtime:other'::text
   WHERE membership_id = 'world-membership-a';
  SET LOCAL ROLE clockgrove_runtime;
  EXECUTE stamp INTO granted;
  RESET ROLE;
  UPDATE clockgrove.world_memberships SET grants = array_remove(grants, 'runtime:other')
   WHERE membership_id = 'world-membership-a';
  SET LOCAL ROLE clockgrove_runtime;
  EXECUTE stamp INTO restored;
  RESET ROLE;
  UPDATE clockgrove_management.workspace_memberships SET grants = grants || 'runtime:other'::text
   WHERE tenant_id = 'tenant-a' AND principal_id = 'principal-a';
  SET LOCAL ROLE clockgrove_runtime;
  EXECUTE stamp INTO workspace;
  RESET ROLE;
  IF granted IS NULL OR restored IS NULL OR workspace IS NULL OR granted = base
     OR restored = base OR restored = granted OR workspace = restored THEN
    RAISE EXCEPTION 'a grant change, its undoing or a workspace change left the stamp in place';
  END IF;

  UPDATE clockgrove_management.identity_links SET revoked_at = now() WHERE external_identity_id = 'identity-a';
  SET LOCAL ROLE clockgrove_runtime;
  EXECUTE stamp INTO unlinked;
  RESET ROLE;
  UPDATE clockgrove_management.identity_links SET revoked_at = NULL WHERE external_identity_id = 'identity-a';
  SET LOCAL ROLE clockgrove_runtime;
  EXECUTE stamp INTO relinked;
  RESET ROLE;
  UPDATE clockgrove_management.principals SET revoked_at = now() WHERE principal_id = 'principal-a';
  SET LOCAL ROLE clockgrove_runtime;
  EXECUTE stamp INTO gone;
  RESET ROLE;
  UPDATE clockgrove_management.principals SET revoked_at = NULL WHERE principal_id = 'principal-a';
  IF unlinked IS NOT NULL OR gone IS NOT NULL OR relinked IS NULL OR relinked = workspace THEN
    RAISE EXCEPTION 'a revoked identity link or principal kept a stamp, or relinking restored one';
  END IF;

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
  IF revoked IS NOT NULL OR banned IS NULL OR banned = relinked THEN
    RAISE EXCEPTION 'a revocation kept a stamp, or a ban left the stamp in place';
  END IF;
END;
$$;
ROLLBACK;

SELECT 'identity_bans_ok';
