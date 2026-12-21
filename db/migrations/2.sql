-- Release 2 (issue 1761): guest admission to a world's shared space, as db/schema/02_authority.sql declares it.
CREATE FUNCTION clockgrove_management.admit_world_guest(guest_issuer text, guest_subject text, guest_tenant_id text, guest_world_id text, guest_timeline_id text) RETURNS TABLE(admitted_principal_id text, admitted_persona_id text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  h text;
  guest text;
  persona text;
  linked text;
  fresh integer;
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
  -- Admissions to one timeline queue, so concurrent guests cannot pass the cap together.
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'admit_world_guest' || E'\n' || guest_tenant_id || E'\n' || guest_world_id || E'\n' || guest_timeline_id, 0));
  INSERT INTO clockgrove_management.principals (principal_id, revoked_at) VALUES (guest, NULL)
    ON CONFLICT ON CONSTRAINT principals_pkey DO NOTHING;
  INSERT INTO clockgrove_management.identity_links
      (issuer, subject, external_identity_id, principal_id, linked_by_issuer, linked_by_subject)
    VALUES (guest_issuer, guest_subject, 'identity-guest-' || h, guest, guest_issuer, guest_subject)
    ON CONFLICT ON CONSTRAINT identity_links_pkey DO NOTHING;
  -- A new link is a new guest: only a new guest counts against the cap.
  GET DIAGNOSTICS fresh = ROW_COUNT;
  SELECT link.principal_id INTO linked FROM clockgrove_management.identity_links AS link
    JOIN clockgrove_management.principals AS principal USING (principal_id)
    WHERE link.issuer = guest_issuer AND link.subject = guest_subject
      AND link.revoked_at IS NULL AND principal.revoked_at IS NULL;
  IF linked IS DISTINCT FROM guest THEN
    RAISE EXCEPTION 'guest identity is linked elsewhere or revoked' USING ERRCODE = '22023';
  END IF;
  IF fresh = 1 AND (
       SELECT count(DISTINCT m.principal_id) FROM clockgrove.world_memberships AS m
        WHERE m.tenant_id = guest_tenant_id AND m.world_id = guest_world_id
          AND m.timeline_id = guest_timeline_id AND 'world-guest' = ANY (m.roles)
          AND clockgrove.membership_in_force(m)) >= 1024 THEN
    RAISE EXCEPTION 'world-full' USING ERRCODE = '53400';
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

GRANT USAGE ON SCHEMA clockgrove_management TO clockgrove_guest_admission;

REVOKE ALL ON FUNCTION clockgrove_management.admit_world_guest(guest_issuer text, guest_subject text, guest_tenant_id text, guest_world_id text, guest_timeline_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove_management.admit_world_guest(guest_issuer text, guest_subject text, guest_tenant_id text, guest_world_id text, guest_timeline_id text) TO clockgrove_guest_admission;

ALTER TABLE clockgrove.member_feed_cursors
  ADD COLUMN guest_partition_id text,
  ADD COLUMN guest_partition_sequence bigint CHECK (guest_partition_sequence >= 0),
  ADD CHECK ((guest_partition_id IS NULL) = (guest_partition_sequence IS NULL));
