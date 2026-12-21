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

-- Hold the scope's counter lock until commit, so no later settlement can
-- become visible first. Keep the counter even when moderation evidence expires.
CREATE TABLE clockgrove.model_delivery_heads (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    head bigint NOT NULL CHECK (head > 0),
    PRIMARY KEY (tenant_id, world_id, timeline_id, space_id),
    FOREIGN KEY (tenant_id, world_id, timeline_id)
        REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id)
);
ALTER TABLE clockgrove.model_delivery_heads ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.model_delivery_heads FORCE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.feature_model_calls ADD COLUMN delivery_position bigint;
ALTER TABLE clockgrove.model_calls ADD COLUMN delivery_position bigint;

-- The column additions hold exclusive locks until commit. Allow only this
-- backfill to update settled rows, leaving all evidence fields untouched.
ALTER TABLE clockgrove.feature_model_calls DISABLE TRIGGER feature_model_calls_immutable;
ALTER TABLE clockgrove.model_calls DISABLE TRIGGER model_calls_settled;

-- Historical commit order is unavailable. Rank both sources together within
-- the inspector's scope so a cursor cannot reveal activity in another scope.
WITH settled AS (
    SELECT tenant_id, world_id, timeline_id, space_id, recorded_at, invocation_id, call_id
    FROM clockgrove.feature_model_calls
    UNION ALL
    SELECT c.tenant_id, c.world_id, r.timeline_id, r.space_id, c.recorded_at, NULL, c.call_id
    FROM clockgrove.model_calls c
    JOIN clockgrove.agent_runs r USING (tenant_id, run_id)
    WHERE c.evidence IS NOT NULL
), ranked AS (
    SELECT *, row_number() OVER (
        PARTITION BY tenant_id, world_id, timeline_id, space_id
        ORDER BY recorded_at, invocation_id, call_id
    ) AS position
    FROM settled
), assign_feature AS (
    UPDATE clockgrove.feature_model_calls f SET delivery_position = r.position
    FROM ranked r
    WHERE f.invocation_id = r.invocation_id
), assign_talk AS (
    UPDATE clockgrove.model_calls c SET delivery_position = r.position
    FROM ranked r
    WHERE r.invocation_id IS NULL AND c.tenant_id = r.tenant_id AND c.call_id = r.call_id
)
INSERT INTO clockgrove.model_delivery_heads (tenant_id, world_id, timeline_id, space_id, head)
SELECT tenant_id, world_id, timeline_id, space_id, max(position)
FROM ranked
GROUP BY tenant_id, world_id, timeline_id, space_id;

ALTER TABLE clockgrove.feature_model_calls ENABLE TRIGGER feature_model_calls_immutable;
ALTER TABLE clockgrove.model_calls ENABLE TRIGGER model_calls_settled;
ALTER TABLE clockgrove.feature_model_calls ALTER COLUMN delivery_position SET NOT NULL;

CREATE INDEX feature_model_calls_delivery ON clockgrove.feature_model_calls
    (tenant_id, world_id, timeline_id, space_id, delivery_position);

CREATE INDEX model_calls_delivery ON clockgrove.model_calls
    (tenant_id, world_id, delivery_position) WHERE evidence IS NOT NULL;

CREATE FUNCTION clockgrove.assign_model_delivery_position() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  timeline text;
  space text;
BEGIN
  IF NEW.evidence IS NULL THEN
    NEW.delivery_position := NULL;
    RETURN NEW;
  END IF;
  IF TG_TABLE_NAME = 'model_calls' THEN
    SELECT r.timeline_id, r.space_id INTO STRICT timeline, space
      FROM clockgrove.agent_runs r
     WHERE r.tenant_id = NEW.tenant_id AND r.world_id = NEW.world_id AND r.run_id = NEW.run_id;
  ELSE
    timeline := NEW.timeline_id;
    space := NEW.space_id;
  END IF;
  INSERT INTO clockgrove.model_delivery_heads AS h (tenant_id, world_id, timeline_id, space_id, head)
    VALUES (NEW.tenant_id, NEW.world_id, timeline, space, 1)
    ON CONFLICT (tenant_id, world_id, timeline_id, space_id)
    DO UPDATE SET head = h.head + 1
    RETURNING head INTO NEW.delivery_position;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION clockgrove.assign_model_delivery_position() FROM PUBLIC;
CREATE TRIGGER model_calls_position BEFORE INSERT OR UPDATE ON clockgrove.model_calls
    FOR EACH ROW EXECUTE FUNCTION clockgrove.assign_model_delivery_position();
CREATE TRIGGER feature_model_calls_position BEFORE INSERT ON clockgrove.feature_model_calls
    FOR EACH ROW EXECUTE FUNCTION clockgrove.assign_model_delivery_position();
