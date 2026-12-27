ALTER TABLE clockgrove_birth.world_start_rules
  ADD COLUMN guest_limit integer NOT NULL DEFAULT 1024 CHECK (guest_limit BETWEEN 1 AND 100000);
DROP FUNCTION clockgrove.configure_world_starts(text,text,integer,integer,integer);
CREATE FUNCTION clockgrove.configure_world_starts(t text, w text, worlds integer, guest_days integer, person_days integer, places integer DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE OR NOT clockgrove.world_is_ready(t, w)
    OR EXISTS (SELECT FROM clockgrove_birth.kept_worlds k WHERE (k.tenant_id, k.world_id) = (t, w))
    OR NOT EXISTS (
      SELECT FROM clockgrove.world_memberships m
      JOIN clockgrove.timelines l USING (tenant_id, world_id, timeline_id)
      WHERE m.tenant_id = t AND m.world_id = w AND l.kind = 'live' AND l.state = 'active'
        AND m.principal_id = clockgrove.runtime_principal_id() AND m.principal_id NOT LIKE 'system:%'
        AND 'owner' = ANY (m.roles) AND NOT ('actor' = ANY (m.roles)) AND clockgrove.membership_in_force(m)
      FOR SHARE OF m
    ) THEN
    RAISE EXCEPTION 'world start rule refused' USING ERRCODE = '42501';
  END IF;
  INSERT INTO clockgrove_birth.world_start_rules (tenant_id, worlds_per_person, guest_idle_days, person_idle_days, guest_limit)
    VALUES (t, worlds, coalesce(guest_days, 14), coalesce(person_days, 365), coalesce(places, 1024))
    ON CONFLICT (tenant_id) DO UPDATE SET worlds_per_person = excluded.worlds_per_person,
      guest_idle_days = excluded.guest_idle_days, person_idle_days = excluded.person_idle_days,
      guest_limit = excluded.guest_limit;
END $$;
REVOKE ALL ON FUNCTION clockgrove.configure_world_starts(text,text,integer,integer,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.configure_world_starts(text,text,integer,integer,integer,integer) TO clockgrove_runtime;

-- Only occupancy expires. The timeline owns these places, never the visitor's history.
CREATE TABLE clockgrove_management.guest_places (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  principal_id text NOT NULL,
  last_seen bigint NOT NULL,
  PRIMARY KEY (tenant_id, world_id, timeline_id, principal_id),
  FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines (tenant_id, world_id, timeline_id) ON DELETE CASCADE
);
ALTER TABLE clockgrove_management.guest_places ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove_management.guest_places FORCE ROW LEVEL SECURITY;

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
  played bigint;
  idle bigint;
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
  PERFORM 1 FROM clockgrove_birth.pack_installations AS installation
    JOIN clockgrove_birth.pack_artifact_resources AS resource USING (tenant_id, pack_id, pack_version)
    WHERE installation.tenant_id = guest_tenant_id AND installation.world_id = guest_world_id
      AND resource.resource_kind = 'policies'
      AND convert_from(resource.content, 'UTF8')::jsonb->>'type' = 'clockgrove.visitor-policy'
      AND convert_from(resource.content, 'UTF8')::jsonb->'sharedGuests' = 'true'::jsonb;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'this world does not let guests join its shared space' USING ERRCODE = '42501';
  END IF;
  h := encode(sha256(convert_to(guest_issuer || E'\n' || guest_subject, 'UTF8')), 'hex');
  guest := 'guest:' || h;
  persona := 'persona-guest-' || left(h, 16);
  -- A private world is entered from its town (28_world_entry.sql): only a guest already in it comes back.
  kept := EXISTS (SELECT FROM clockgrove_birth.kept_worlds AS k
      WHERE k.tenant_id = guest_tenant_id AND k.world_id = guest_world_id);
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
  IF NOT kept THEN
    -- Recheck after the previous admission commits, including for returning identities.
    PERFORM pg_advisory_xact_lock(hashtextextended(
      'admit_world_guest' || E'\n' || guest_tenant_id || E'\n' || guest_world_id || E'\n' || guest_timeline_id, 0));
    SELECT coalesce(max(p.simulation_time), 0) INTO played FROM clockgrove.partition_states p
      WHERE (p.tenant_id, p.world_id, p.timeline_id) = (guest_tenant_id, guest_world_id, guest_timeline_id);
    SELECT r.guest_limit, r.guest_idle_days INTO capacity, idle
      FROM clockgrove_birth.world_start_rules r WHERE r.tenant_id = guest_tenant_id;
    -- Simulation milliseconds, including time advanced by play. A paused clock costs no days.
    IF playing AND EXISTS (SELECT FROM clockgrove_management.guest_places p
        WHERE (p.tenant_id, p.world_id, p.timeline_id, p.principal_id) =
              (guest_tenant_id, guest_world_id, guest_timeline_id, guest)
          AND p.last_seen > played - coalesce(idle, 14) * 86400000) THEN
      UPDATE clockgrove_management.guest_places p SET last_seen = played
        WHERE (p.tenant_id, p.world_id, p.timeline_id, p.principal_id) =
              (guest_tenant_id, guest_world_id, guest_timeline_id, guest)
          AND p.last_seen <> played;
      RETURN QUERY SELECT guest, persona;
      RETURN;
    END IF;
    DELETE FROM clockgrove_management.guest_places p
      WHERE (p.tenant_id, p.world_id, p.timeline_id) = (guest_tenant_id, guest_world_id, guest_timeline_id)
        AND (p.last_seen <= played - coalesce(idle, 14) * 86400000
          OR NOT EXISTS (SELECT FROM clockgrove.world_memberships m
            WHERE (m.tenant_id, m.world_id, m.timeline_id, m.principal_id) =
                  (p.tenant_id, p.world_id, p.timeline_id, p.principal_id)
              AND 'world-guest' = ANY (m.roles) AND clockgrove.membership_in_force(m)));
    IF (SELECT count(*) >= coalesce(capacity, 1024) AND NOT bool_or(p.principal_id = guest)
        FROM clockgrove_management.guest_places p
        WHERE (p.tenant_id, p.world_id, p.timeline_id) = (guest_tenant_id, guest_world_id, guest_timeline_id)) THEN
      RAISE EXCEPTION 'world-full' USING ERRCODE = '53400';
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
        ARRAY['runtime:world-observe', 'runtime:world-command'],
        '{"version":1,"allowedCategories":["public_scene"]}'::jsonb, now()
      FROM clockgrove.timeline_partitions AS p
      WHERE p.tenant_id = guest_tenant_id AND p.world_id = guest_world_id
        AND p.timeline_id = guest_timeline_id
    ON CONFLICT DO NOTHING;
  RETURN QUERY SELECT guest, persona;
END;
$$;
