DROP POLICY scoped_authority_read ON clockgrove.world_memberships;
DROP POLICY identity_lookup ON clockgrove_management.identity_links;
DROP POLICY principal_lookup ON clockgrove_management.principals;
DROP POLICY workspace_lookup ON clockgrove_management.workspace_memberships;

REVOKE SELECT ON clockgrove_management.identity_links, clockgrove_management.principals,
  clockgrove_management.workspace_memberships FROM clockgrove_management_reader;
DO $retire$
BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname='clockgrove_world_reader') THEN
    REVOKE SELECT ON clockgrove.world_memberships FROM clockgrove_world_reader;
    REVOKE EXECUTE ON FUNCTION clockgrove.observable_world_readiness(text,text,text,text),
      clockgrove.observable_world_scopes(), clockgrove.world_is_ready(text,text),
      clockgrove.membership_in_force(clockgrove.world_memberships,boolean),
      clockgrove.physical_membership_scope_is_addressable(boolean),
      clockgrove.physical_branch_member(text,text,text,text,text),
      clockgrove.conversation_membership_scope_is_active(),
      clockgrove.play_membership(text,text,text,text,text) FROM clockgrove_world_reader;
    REVOKE USAGE ON SCHEMA clockgrove FROM clockgrove_world_reader;
  END IF;
END
$retire$;
DROP FUNCTION clockgrove.physical_membership_scope_is_addressable(boolean);
DROP FUNCTION clockgrove.conversation_membership_scope_is_active();
GRANT EXECUTE ON FUNCTION clockgrove.observable_world_readiness(text,text,text,text),
  clockgrove.observable_world_scopes() TO clockgrove_runtime;

-- Background work already has an attributed principal. Restrict its read to that
-- principal and the exact installed space. No Management data crosses this boundary.
CREATE FUNCTION clockgrove.scoped_play_membership(t text, w text, tl text, s text, person text, inspection text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT jsonb_build_object(
      'tenant_id', t, 'world_id', w, 'timeline_id', tl, 'space_id', s,
      'principal_id', person, 'membership_id', m.membership_id) ||
    CASE WHEN m.banned_at IS NOT NULL THEN jsonb_build_object('banned_at', m.banned_at)
    ELSE jsonb_build_object(
      'persona_id', m.persona_id, 'roles', m.roles, 'grants', m.grants,
      'privacy_ceiling', m.privacy_ceiling,
      'player_id', p.principal_id, 'player_membership', p.membership_id,
      'player_persona', p.persona_id, 'signed_in', p.signed_in, 'player_banned', p.banned) END
    FROM clockgrove.world_memberships m
    JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
    LEFT JOIN clockgrove.play_membership(t,w,tl,s,person) p ON true
   WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.principal_id) = (t,w,tl,s,person)
     AND (t,w,tl,s,person) = (clockgrove.runtime_tenant_id(),current_setting('app.world_id',true),
       current_setting('app.timeline_id',true),current_setting('app.space_id',true),clockgrove.runtime_principal_id())
     AND clockgrove.membership_in_force(m,true)
     AND NOT ('player-left' = ANY(m.roles))
     AND clockgrove.world_is_ready(t,w)
     AND ((l.retired_at IS NULL AND (l.kind='live' OR m.banned_at IS NOT NULL OR inspection='recorded-read'))
       OR (inspection='conversation' AND l.kind='branch' AND l.state='active' AND m.banned_at IS NULL))
$$;
REVOKE ALL ON FUNCTION clockgrove.scoped_play_membership(text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.scoped_play_membership(text,text,text,text,text,text) TO clockgrove_runtime;

-- The verified pair is the only source of the principal. No link row, issuer
-- or subject is returned. The handler selects the applicable branch facts and
-- checks the grant once it knows which operation was requested.
CREATE FUNCTION clockgrove.check_caller(
    p_issuer text, p_subject text, t text, w text, tl text, s text,
    p_request_id text, p_correlation_id text, activity text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  person text;
  external_id text;
  caller jsonb;
  workspace jsonb;
  membership jsonb;
  recorded jsonb;
  conversation jsonb;
  physical jsonb;
  refusal text;
  private_entry boolean;
BEGIN
  IF coalesce(p_issuer,'') = '' OR coalesce(p_subject,'') = ''
      OR p_issuer ~ '^[[:space:]]|[[:space:]]$' OR p_subject ~ '^[[:space:]]|[[:space:]]$' THEN
    RETURN '{}'::jsonb;
  END IF;
  PERFORM set_config('application_name', coalesce(p_correlation_id,current_setting('application_name')), true),
          set_config('app.request_id', coalesce(p_request_id,''), true);
  SELECT link.external_identity_id, link.principal_id INTO external_id, person
    FROM clockgrove_management.identity_links link
    JOIN clockgrove_management.principals principal USING (principal_id)
   WHERE link.issuer = p_issuer AND link.subject = p_subject
     AND link.revoked_at IS NULL AND principal.revoked_at IS NULL;
  IF NOT FOUND THEN RETURN '{}'::jsonb; END IF;
  caller := jsonb_build_object('external_identity_id',external_id,'principal_id',person);
  IF t IS NULL OR w IS NULL OR tl IS NULL OR s IS NULL THEN RETURN caller; END IF;

  PERFORM set_config('app.tenant_id', t, true), set_config('app.principal_id', person, true),
          set_config('app.world_id', w, true), set_config('app.timeline_id', tl, true),
          set_config('app.space_id', s, true);
  SELECT jsonb_build_object('tenant_id',t,'principal_id',person,'membership_id',m.membership_id,
                            'roles',m.roles,'grants',m.grants)
    INTO workspace FROM clockgrove_management.workspace_memberships m
   WHERE m.tenant_id=t AND m.principal_id=person AND m.revoked_at IS NULL;
  membership := clockgrove.scoped_play_membership(t,w,tl,s,person,NULL);
  recorded := membership;
  conversation := membership;
  IF membership IS NULL AND tl LIKE 'branch:%' THEN
    recorded := clockgrove.scoped_play_membership(t,w,tl,s,person,'recorded-read');
    conversation := clockgrove.scoped_play_membership(t,w,tl,s,person,'conversation');
    physical := clockgrove.physical_branch_member(t,w,tl,s,person);
  END IF;

  IF person LIKE 'guest:%' AND activity IN ('play','private','list')
      -- Fork projections can authorize a read without a direct membership.
      -- Admission still requires a live timeline for every guest.
      AND coalesce(membership,physical,recorded,conversation) IS NOT NULL
      AND membership->>'banned_at' IS NULL THEN
    private_entry := activity='private' OR (activity='list' AND NOT (membership->'grants' ? 'runtime:world-command'));
    -- Only the activity path is reachable. A capacity or claim refusal rolls
    -- back just the renewal, preserving any budget reserved by this statement.
    PERFORM set_config('app.guest_activity','on',true),
            set_config('app.private_guest_entry',CASE WHEN private_entry THEN 'on' ELSE 'off' END,true);
    BEGIN
      PERFORM clockgrove_management.admit_world_guest(p_issuer,p_subject,t,w,tl);
    EXCEPTION
      WHEN SQLSTATE '53400' THEN refusal := 'world-full';
      WHEN SQLSTATE '42501' THEN
        refusal := CASE WHEN SQLERRM='guest-signed-in' THEN 'guest-signed-in' ELSE 'not-shared' END;
      WHEN SQLSTATE '22023' THEN refusal := 'not-shared';
    END;
  END IF;
  RETURN caller || jsonb_build_object('workspace',workspace,'membership',membership,
    'recorded',recorded,'conversation',conversation,'physical',physical,'refusal',refusal);
END
$$;
REVOKE ALL ON FUNCTION clockgrove.check_caller(text,text,text,text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.check_caller(text,text,text,text,text,text,text,text,text) TO clockgrove_runtime;
