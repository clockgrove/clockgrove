-- The public id follows the player through spaces and returns in just this world.
-- Only the admission functions can derive one from the private principal.
CREATE FUNCTION clockgrove.world_player_persona(t text, w text, person text, guest boolean) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path TO pg_catalog AS $$
  SELECT (CASE WHEN guest THEN 'persona-guest-' ELSE 'persona-player-' END) ||
    left(encode(sha256(convert_to(jsonb_build_array(t, w, person)::text, 'UTF8')), 'hex'), 16)
$$;
REVOKE ALL ON FUNCTION clockgrove.world_player_persona(text,text,text,boolean) FROM PUBLIC;

-- Admit a guest to every space of one live timeline. The management identity and
-- principal follow the guest across worlds. Only the world persona is public.
-- Re-admission adds only the spaces the guest still lacks; an existing membership, revoked or
-- banned, is never touched. A pair already linked to another principal, a revoked guest, an empty
-- or padded issuer or subject, or a world that is not ready or a timeline that is not live and
-- active raises 22023. A town timeline at its operator's limit refuses a further guest with 53400
-- 'world-full'. The original 1024 places and the operator rule's 14 idle days are the defaults.
-- Only a world whose installed policy allows the requested kind of entry admits a
-- guest, and only of a private-game guest issuer (`urn:clockgrove:private-games` or an origin's
-- `/private-games`): any other world or issuer raises 42501. The definer (the migrator) bypasses
-- row-level security.
CREATE OR REPLACE FUNCTION clockgrove_management.admit_world_guest(guest_issuer text, guest_subject text, guest_tenant_id text, guest_world_id text, guest_timeline_id text) RETURNS TABLE(admitted_principal_id text, admitted_persona_id text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  h text;
  guest text;
  persona text;
  linked text;
  playing boolean := current_setting('app.guest_activity', true) IS NOT DISTINCT FROM 'on';
  kept boolean;
  private_entry boolean := current_setting('app.private_guest_entry', true) IS NOT DISTINCT FROM 'on';
  policy jsonb;
  shared boolean;
  private_allowed boolean;
  played bigint;
  idle_days bigint;
  cutoff bigint;
  capacity integer;
BEGIN
  IF coalesce(guest_issuer, '') = '' OR coalesce(guest_subject, '') = ''
     OR btrim(guest_issuer) <> guest_issuer OR btrim(guest_subject) <> guest_subject THEN
    RAISE EXCEPTION 'guest admission needs an unpadded issuer and subject' USING ERRCODE = '22023';
  END IF;
  -- FOR SHARE holds the world and timeline as they are until the admission commits.
  PERFORM 1 FROM clockgrove.worlds AS world
    JOIN clockgrove.timelines AS timeline USING (tenant_id, world_id)
    WHERE world.tenant_id = guest_tenant_id AND world.world_id = guest_world_id
      AND world.lifecycle_status = 'ready' AND timeline.timeline_id = guest_timeline_id
      AND timeline.kind = 'live' AND timeline.state = 'active'
    FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'guest admission needs a ready world and a live timeline' USING ERRCODE = '22023';
  END IF;
  IF guest_issuer <> 'urn:clockgrove:private-games'
     AND guest_issuer !~ '^https://[^/?#[:space:]]+/private-games$' THEN
    RAISE EXCEPTION 'guest admission needs a private-game guest issuer' USING ERRCODE = '42501';
  END IF;
  -- The world's own opt-in, as its installed pack declares it: never the caller's word.
  SELECT convert_from(resource.content, 'UTF8')::jsonb INTO policy
    FROM clockgrove_birth.pack_installations AS installation
    JOIN clockgrove_birth.pack_artifact_resources AS resource USING (tenant_id, pack_id, pack_version)
    WHERE installation.tenant_id = guest_tenant_id AND installation.world_id = guest_world_id
      AND resource.resource_kind = 'policies'
      AND convert_from(resource.content, 'UTF8')::jsonb->>'type' = 'clockgrove.visitor-policy';
  shared := coalesce(policy->'sharedGuests' = 'true'::jsonb, false);
  private_allowed := coalesce(policy->'privateGuests' = 'true'::jsonb, shared);
  kept := EXISTS (SELECT FROM clockgrove_birth.kept_worlds AS k
      WHERE k.tenant_id = guest_tenant_id AND k.world_id = guest_world_id);
  IF NOT (CASE WHEN kept OR private_entry THEN private_allowed ELSE shared END) THEN
    RAISE EXCEPTION 'this world does not let guests join its shared space' USING ERRCODE = '42501';
  END IF;
  h := encode(sha256(convert_to(guest_issuer || E'\n' || guest_subject, 'UTF8')), 'hex');
  guest := 'guest:' || h;
  -- Use the id recorded with the player's body, including on a kept-world return.
  SELECT m.persona_id INTO persona FROM clockgrove.world_memberships m
    WHERE (m.tenant_id, m.world_id, m.timeline_id, m.principal_id) =
          (guest_tenant_id, guest_world_id, guest_timeline_id, guest)
      AND clockgrove.membership_in_force(m)
    ORDER BY m.space_id COLLATE "C" LIMIT 1;
  persona := coalesce(persona, clockgrove.world_player_persona(guest_tenant_id, guest_world_id, guest, true));
  -- A private world is entered from its town (28_world_entry.sql): only a guest already in it comes back.
  IF kept AND NOT EXISTS (SELECT FROM clockgrove.world_memberships AS inside
      WHERE inside.tenant_id = guest_tenant_id AND inside.world_id = guest_world_id
        AND inside.principal_id = guest AND clockgrove.membership_in_force(inside)) THEN
    RAISE EXCEPTION 'a private world is entered by invitation' USING ERRCODE = '42501';
  END IF;
  -- Ordinary authorized activity may renew a place, never create a link or membership.
  IF NOT playing THEN
    INSERT INTO clockgrove_management.principals (principal_id, revoked_at) VALUES (guest, NULL)
      ON CONFLICT ON CONSTRAINT principals_pkey DO NOTHING;
    INSERT INTO clockgrove_management.identity_links
        (issuer, subject, external_identity_id, principal_id, linked_by_issuer, linked_by_subject)
      VALUES (guest_issuer, guest_subject, 'identity-guest-' || h, guest, guest_issuer, guest_subject)
      ON CONFLICT ON CONSTRAINT identity_links_pkey DO NOTHING;
  END IF;
  SELECT link.principal_id INTO linked FROM clockgrove_management.identity_links AS link
    JOIN clockgrove_management.principals AS principal USING (principal_id)
    WHERE link.issuer = guest_issuer AND link.subject = guest_subject
      AND link.revoked_at IS NULL AND principal.revoked_at IS NULL;
  IF linked IS DISTINCT FROM guest THEN
    RAISE EXCEPTION 'guest identity is linked elsewhere or revoked' USING ERRCODE = '22023';
  END IF;
  IF NOT kept AND shared THEN
    -- Recheck after the previous admission commits, including for returning identities.
    PERFORM pg_advisory_xact_lock(hashtextextended(
      'admit_world_guest' || E'\n' || guest_tenant_id || E'\n' || guest_world_id || E'\n' || guest_timeline_id, 0));
    SELECT coalesce(max(p.simulation_time), 0) INTO played FROM clockgrove.partition_states p
      WHERE (p.tenant_id, p.world_id, p.timeline_id) = (guest_tenant_id, guest_world_id, guest_timeline_id);
    SELECT g.guest_limit, r.guest_idle_days INTO capacity, idle_days
      FROM clockgrove_birth.world_start_rules r
      LEFT JOIN clockgrove_birth.guest_limits g USING (tenant_id)
      WHERE r.tenant_id = guest_tenant_id;
    -- Simulation milliseconds, including time advanced by play. A paused clock costs no days.
    cutoff := played - coalesce(idle_days, 14) * 86400000;
    IF NOT EXISTS (SELECT FROM clockgrove_management.guest_places p
        WHERE (p.tenant_id, p.world_id, p.timeline_id, p.principal_id) =
              (guest_tenant_id, guest_world_id, guest_timeline_id, guest)
          AND p.last_seen > cutoff) THEN
      DELETE FROM clockgrove_management.guest_places p
        WHERE (p.tenant_id, p.world_id, p.timeline_id) = (guest_tenant_id, guest_world_id, guest_timeline_id)
          AND (p.last_seen <= cutoff
            OR NOT EXISTS (SELECT FROM clockgrove.world_memberships m
              WHERE (m.tenant_id, m.world_id, m.timeline_id, m.principal_id) =
                    (p.tenant_id, p.world_id, p.timeline_id, p.principal_id)
                AND 'world-guest' = ANY (m.roles) AND clockgrove.membership_in_force(m)));
      IF (SELECT count(*) >= coalesce(capacity, 1024)
          FROM clockgrove_management.guest_places p
          WHERE (p.tenant_id, p.world_id, p.timeline_id) = (guest_tenant_id, guest_world_id, guest_timeline_id)) THEN
        RAISE EXCEPTION 'world-full' USING ERRCODE = '53400';
      END IF;
    END IF;
    INSERT INTO clockgrove_management.guest_places AS p VALUES
      (guest_tenant_id, guest_world_id, guest_timeline_id, guest, played)
      ON CONFLICT (tenant_id, world_id, timeline_id, principal_id)
      DO UPDATE SET last_seen = excluded.last_seen WHERE p.last_seen <> excluded.last_seen;
  END IF;
  IF playing THEN
    RETURN QUERY SELECT guest, persona;
    RETURN;
  END IF;
  INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES (guest_tenant_id, guest)
    ON CONFLICT ON CONSTRAINT tenant_principals_pkey DO NOTHING;
  -- A space the guest already has a membership of, revoked or banned included, keeps it untouched.
  INSERT INTO clockgrove.world_memberships (tenant_id, world_id, timeline_id, space_id, principal_id,
      membership_id, persona_id, roles, grants, privacy_ceiling, committed_at)
    SELECT DISTINCT guest_tenant_id, guest_world_id, guest_timeline_id, p.space_id, guest,
        'membership-guest-' || left(h, 16) || '-' || left(encode(sha256(convert_to(p.space_id, 'UTF8')), 'hex'), 8),
        persona, ARRAY['world-member', 'world-guest'],
        CASE WHEN shared OR kept THEN ARRAY['runtime:world-observe', 'runtime:world-command']
          ELSE ARRAY['runtime:private-world-entry'] END,
        '{"version":1,"allowedCategories":["public_scene"]}'::jsonb, now()
      FROM clockgrove.timeline_partitions AS p
      WHERE p.tenant_id = guest_tenant_id AND p.world_id = guest_world_id
        AND p.timeline_id = guest_timeline_id
    ON CONFLICT DO NOTHING;
  RETURN QUERY SELECT guest, persona;
END;
$$;

CREATE OR REPLACE FUNCTION clockgrove.copy_town_membership(t text, w text, person text, hold text) RETURNS void
LANGUAGE sql SET search_path TO pg_catalog AS $$
  INSERT INTO clockgrove.world_memberships (tenant_id, world_id, timeline_id, space_id, principal_id,
      membership_id, persona_id, roles, grants, privacy_ceiling, committed_at)
    SELECT k.tenant_id, k.world_id, p.timeline_id, p.space_id, m.principal_id,
        'membership-' || left(encode(sha256(convert_to(k.world_id || E'\n' || m.principal_id, 'UTF8')), 'hex'), 16)
          || '-' || left(encode(sha256(convert_to(p.space_id, 'UTF8')), 'hex'), 8),
        clockgrove.world_player_persona(t, w, person, 'world-guest' = ANY (m.roles)),
        CASE WHEN hold = 'play' THEN m.roles WHEN hold = 'oversee' THEN array_append(m.roles, 'world-overseer')
          WHEN 'world-guest' = ANY (m.roles)
          THEN ARRAY['world-guest', 'world-watcher'] ELSE ARRAY['world-watcher'] END,
        CASE hold WHEN 'watch' THEN ARRAY['runtime:world-observe'] WHEN 'oversee' THEN ARRAY(
            SELECT held FROM unnest(m.grants) AS held
             WHERE held <> ALL ('{runtime:world-command,runtime:world-move-object,runtime:world-repair,runtime:world-purchase}'))
          ELSE CASE WHEN 'runtime:private-world-entry' = ANY (m.grants)
            THEN ARRAY['runtime:world-observe', 'runtime:world-command'] ELSE m.grants END END,
        CASE hold WHEN 'watch' THEN '{"version":1,"allowedCategories":["public_scene"]}'::jsonb ELSE m.privacy_ceiling END,
        now()
      FROM clockgrove_birth.kept_worlds k
      JOIN clockgrove.timeline_partitions p ON p.tenant_id = k.tenant_id AND p.world_id = k.world_id
      JOIN clockgrove.world_memberships m ON m.tenant_id = k.tenant_id AND m.world_id = k.town_world_id AND m.space_id = p.space_id
      JOIN clockgrove.timelines l ON l.tenant_id = m.tenant_id AND l.world_id = m.world_id AND l.timeline_id = m.timeline_id
     WHERE k.tenant_id = t AND k.world_id = w AND m.principal_id = person AND clockgrove.membership_in_force(m)
       AND l.kind = 'live' AND l.state = 'active' AND m.grants && ARRAY['runtime:world-observe', 'runtime:private-world-entry']
       AND NOT ('actor' = ANY (m.roles))
    ON CONFLICT DO NOTHING
$$;
