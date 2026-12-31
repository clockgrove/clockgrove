-- Only the issuer sees pass words. A digest identifies retries even after its
-- short-lived pass is gone. The binding survives the loss of either membership.
CREATE TABLE clockgrove_management.guest_claims (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  guest_id text NOT NULL,
  account_id text NOT NULL,
  pass_digest text NOT NULL,
  claimed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, world_id, guest_id),
  UNIQUE (tenant_id, world_id, account_id),
  FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove.worlds (tenant_id, world_id) ON DELETE CASCADE
);
ALTER TABLE clockgrove_management.guest_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove_management.guest_claims FORCE ROW LEVEL SECURITY;

CREATE FUNCTION clockgrove.guest_signed_in(t text, w text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT t=clockgrove.runtime_tenant_id() AND EXISTS (
    SELECT FROM clockgrove_management.guest_claims c
    WHERE (c.tenant_id,c.world_id,c.guest_id)=(t,w,clockgrove.runtime_principal_id()))
$$;
REVOKE ALL ON FUNCTION clockgrove.guest_signed_in(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.guest_signed_in(text,text) TO clockgrove_runtime;

-- The account is still authorized on its own row. Resolve only the ids for play,
-- never the identity behind another person's claim. Private entry keeps its caller.
CREATE FUNCTION clockgrove.play_membership(t text,w text,tl text,s text,person text)
RETURNS TABLE(principal_id text,membership_id text,persona_id text,signed_in boolean,banned boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT coalesce(c.guest_id,person), m.membership_id, m.persona_id,
    EXISTS (SELECT FROM clockgrove_management.guest_claims g
      WHERE (g.tenant_id,g.world_id,g.guest_id)=(t,w,person)),
    m.banned_at IS NOT NULL
  FROM clockgrove.world_memberships a
  LEFT JOIN clockgrove_management.guest_claims c
    ON (c.tenant_id,c.world_id,c.account_id)=(t,w,person)
  LEFT JOIN clockgrove.world_memberships m
    ON (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.principal_id)=(t,w,tl,s,coalesce(c.guest_id,person))
    AND clockgrove.membership_in_force(m,true)
  WHERE (a.tenant_id,a.world_id,a.timeline_id,a.space_id,a.principal_id)=(t,w,tl,s,person)
    AND clockgrove.membership_in_force(a)
    AND (t,w,tl,s,person)=(current_setting('app.tenant_id',true),current_setting('app.world_id',true),
      current_setting('app.timeline_id',true),current_setting('app.space_id',true),current_setting('app.principal_id',true))
    AND clockgrove.world_is_ready(t,w)
$$;
REVOKE ALL ON FUNCTION clockgrove.play_membership(text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.play_membership(text,text,text,text,text) TO clockgrove_world_reader;

CREATE FUNCTION clockgrove.claim_guest(t text,w text,tl text,s text,guest text,stay text,digest text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  person text := clockgrove.runtime_principal_id();
  previous clockgrove_management.guest_claims;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE OR digest IS NULL OR digest=''
      OR person LIKE 'system:%' OR person LIKE 'guest:%' THEN RETURN 'refused'; END IF;
  IF EXISTS (SELECT FROM clockgrove_birth.kept_worlds k WHERE (k.tenant_id,k.world_id)=(t,w))
    THEN RETURN 'private'; END IF;
  PERFORM FROM clockgrove.worlds h JOIN clockgrove.timelines l USING (tenant_id,world_id)
    WHERE (h.tenant_id,h.world_id,l.timeline_id)=(t,w,tl) AND h.lifecycle_status='ready'
      AND l.kind='live' AND l.state='active' FOR SHARE;
  IF NOT FOUND THEN RETURN 'refused'; END IF;

  -- Share admission's lock so no concurrent guest renewal can reclaim the slot.
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'admit_world_guest' || E'\n' || t || E'\n' || w || E'\n' || tl, 0));
  SELECT * INTO previous FROM clockgrove_management.guest_claims c
    WHERE (c.tenant_id,c.world_id,c.account_id)=(t,w,person);
  IF FOUND THEN
    IF previous.pass_digest<>digest THEN RETURN 'already-joined'; END IF;
    guest := previous.guest_id;
  ELSIF EXISTS (SELECT FROM clockgrove_management.guest_claims c
      WHERE (c.tenant_id,c.world_id,c.guest_id)=(t,w,guest)) THEN RETURN 'signed-in';
  END IF;
  -- Fence joins and removals across all spaces, then read the journal after
  -- waiting for any player act which had already locked a membership.
  PERFORM FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.timeline_id)=(t,w,tl)
      AND m.principal_id IN (person,guest) AND clockgrove.membership_in_force(m)
    ORDER BY m.principal_id,m.space_id FOR UPDATE;
  IF EXISTS (SELECT FROM clockgrove.journal_events e
    WHERE (e.tenant_id,e.world_id,e.principal_id)=(t,w,person)
      AND e.event_type='VisitorTransition' AND e.payload->>'kind'='joined')
    THEN RETURN 'already-joined'; END IF;
  IF EXISTS (SELECT FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.principal_id)=(t,w,person)
      AND clockgrove.membership_in_force(m) AND 'owner'=ANY(m.roles))
    OR NOT EXISTS (SELECT FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.principal_id)=(t,w,tl,s,person)
      AND clockgrove.membership_in_force(m) AND 'runtime:world-command'=ANY(m.grants)
      AND NOT (m.roles && ARRAY['world-guest','actor']) AND m.privacy_ceiling->'allowedCategories' ? 'public_scene')
    OR NOT EXISTS (SELECT FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.principal_id)=(t,w,tl,s,guest)
      AND clockgrove.membership_in_force(m) AND 'runtime:world-command'=ANY(m.grants)
      AND 'world-guest'=ANY(m.roles))
    THEN RETURN 'refused'; END IF;
  IF previous.guest_id IS NOT NULL THEN RETURN 'claimed'; END IF;
  IF NOT EXISTS (SELECT FROM clockgrove.world_players(t,w,tl,guest) p WHERE p.latest::text=stay)
    THEN RETURN 'refused'; END IF;
  INSERT INTO clockgrove_management.guest_claims(tenant_id,world_id,guest_id,account_id,pass_digest)
    VALUES(t,w,guest,person,digest);
  DELETE FROM clockgrove_management.guest_places p
    WHERE (p.tenant_id,p.world_id,p.principal_id)=(t,w,guest);
  RETURN 'claimed';
END $$;
REVOKE ALL ON FUNCTION clockgrove.claim_guest(text,text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.claim_guest(text,text,text,text,text,text,text) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.owner_guest_claims(t text,w text,tl text)
RETURNS TABLE(guest_id text,account_id text,claimed_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT c.guest_id,c.account_id,c.claimed_at FROM clockgrove_management.guest_claims c
  WHERE (c.tenant_id,c.world_id)=(t,w) AND t=clockgrove.runtime_tenant_id()
    AND EXISTS (SELECT FROM clockgrove.world_memberships m
      WHERE (m.tenant_id,m.world_id,m.timeline_id,m.principal_id)=(t,w,tl,clockgrove.runtime_principal_id())
        AND clockgrove.membership_in_force(m) AND 'owner'=ANY(m.roles) AND NOT ('actor'=ANY(m.roles)))
$$;
REVOKE ALL ON FUNCTION clockgrove.owner_guest_claims(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.owner_guest_claims(text,text,text) TO clockgrove_runtime;

-- A join authorized just before a claim can reach the journal just after
-- it. Both transactions lock the account membership, then check again.
CREATE FUNCTION clockgrove.guard_claimed_join() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  PERFORM FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.principal_id)=
      (NEW.tenant_id,NEW.world_id,NEW.timeline_id,NEW.space_id,NEW.principal_id)
      AND clockgrove.membership_in_force(m) FOR SHARE;
  IF EXISTS (SELECT FROM clockgrove_management.guest_claims c
    WHERE (c.tenant_id,c.world_id,c.account_id)=(NEW.tenant_id,NEW.world_id,NEW.principal_id)) THEN
    RAISE EXCEPTION 'this account already plays as another person' USING ERRCODE='42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION clockgrove.guard_claimed_join() FROM PUBLIC;
CREATE TRIGGER guard_claimed_join BEFORE INSERT ON clockgrove.journal_events
  FOR EACH ROW WHEN (NEW.event_type='VisitorTransition' AND NEW.payload->>'kind'='joined')
  EXECUTE FUNCTION clockgrove.guard_claimed_join();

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
  -- Only a guest already admitted from town may return to a kept world.
  IF kept AND NOT FOUND THEN
    RAISE EXCEPTION 'a private world is entered by invitation' USING ERRCODE = '42501';
  END IF;
  persona := coalesce(persona, clockgrove.world_player_persona(guest_tenant_id, guest_world_id, guest, true));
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
      AND link.revoked_at IS NULL AND principal.revoked_at IS NULL
    FOR KEY SHARE OF principal;
  IF linked IS DISTINCT FROM guest THEN
    RAISE EXCEPTION 'guest identity is linked elsewhere or revoked' USING ERRCODE = '22023';
  END IF;
  IF NOT kept AND shared THEN
    -- Recheck after the previous admission commits, including for returning identities.
    PERFORM pg_advisory_xact_lock(hashtextextended(
      'admit_world_guest' || E'\n' || guest_tenant_id || E'\n' || guest_world_id || E'\n' || guest_timeline_id, 0));
    IF EXISTS (SELECT FROM clockgrove_management.guest_claims c
        WHERE (c.tenant_id,c.world_id,c.guest_id)=(guest_tenant_id,guest_world_id,guest)) THEN
      IF NOT private_entry THEN
        RAISE EXCEPTION 'guest-signed-in' USING ERRCODE = '42501';
      END IF;
      RETURN QUERY SELECT guest, persona;
      RETURN;
    END IF;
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

CREATE OR REPLACE FUNCTION clockgrove.caller_membership_stamp(t text, w text, tl text, s text, p text, e text) RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT encode(sha256(convert_to(jsonb_build_array(facts.own, facts.inherited, facts.timeline,
      clockgrove.branch_membership_revoked(t, w, tl, s, p), clockgrove.world_is_ready(t, w),
      facts.links, facts.principal, facts.workspace)::text, 'UTF8')), 'hex')
  FROM (SELECT
      (SELECT jsonb_agg(jsonb_build_array(m.xmin::text, to_jsonb(m))) FROM clockgrove.world_memberships m
        WHERE m.tenant_id = t AND m.world_id = w AND m.timeline_id = tl AND m.space_id = s
          AND m.principal_id = p AND clockgrove.membership_in_force(m, true)) AS own,
      (SELECT jsonb_agg(jsonb_build_array(live.xmin::text, to_jsonb(live), cut.fork_request_id,
                cut.physical_members #> ARRAY[s, p]))
         FROM clockgrove.fork_manifests cut
         JOIN clockgrove.world_memberships live ON live.tenant_id = t AND live.world_id = w
          AND live.timeline_id = cut.parent_timeline_id AND live.space_id = s AND live.principal_id = p
          AND clockgrove.membership_in_force(live)
        WHERE cut.tenant_id = t AND cut.world_id = w AND cut.branch_timeline_id = tl) AS inherited,
      (SELECT jsonb_build_array(x.kind, x.retired_at IS NOT NULL) FROM clockgrove.timelines x
        WHERE x.tenant_id = t AND x.world_id = w AND x.timeline_id = tl) AS timeline,
      (SELECT jsonb_agg(jsonb_build_array(k.xmin::text, to_jsonb(k)) ORDER BY k.issuer, k.subject)
         FROM clockgrove_management.identity_links k
        WHERE k.principal_id = p OR k.external_identity_id = e) AS links,
      (SELECT jsonb_agg(jsonb_build_array(x.xmin::text, to_jsonb(x)))
         FROM clockgrove_management.principals x WHERE x.principal_id = p) AS principal,
      (SELECT jsonb_agg(jsonb_build_array(x.xmin::text, to_jsonb(x)) ORDER BY x.membership_id)
         FROM clockgrove_management.workspace_memberships x
        WHERE x.tenant_id = t AND x.principal_id = p) AS workspace) facts
  WHERE t = clockgrove.runtime_tenant_id() AND p = clockgrove.runtime_principal_id()
    AND EXISTS (SELECT 1 FROM clockgrove_management.identity_links k
                  JOIN clockgrove_management.principals x ON x.principal_id = k.principal_id
                 WHERE k.external_identity_id = e AND k.principal_id = p
                   AND k.revoked_at IS NULL AND x.revoked_at IS NULL)
    -- A claimed player's rights rest on two memberships. Resolve both on every act.
    AND NOT EXISTS (SELECT FROM clockgrove_management.guest_claims c
      WHERE c.tenant_id=t AND c.world_id=w AND p IN (c.account_id,c.guest_id))
    AND CASE facts.timeline ->> 0 WHEN 'live' THEN facts.own IS NOT NULL
          WHEN 'branch' THEN facts.inherited IS NOT NULL ELSE false END
$$;

CREATE OR REPLACE FUNCTION clockgrove.visitor_authorized(t text,w text,tl text,p text,s text,membership text,persona text, expected_roles text[] DEFAULT NULL, recipient_event text DEFAULT NULL, sender_grant text DEFAULT 'runtime:world-command')
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH route AS MATERIALIZED (
    SELECT coalesce(l.parent_timeline_id,tl) AS live_id, f.physical_members AS members,
      (head->>'headSequence')::bigint AS cut
    FROM clockgrove.timeline_partitions h
    JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
    LEFT JOIN clockgrove.fork_manifests f ON f.tenant_id=t AND f.world_id=w
      AND f.branch_timeline_id=tl AND f.parent_timeline_id=l.parent_timeline_id
    LEFT JOIN LATERAL jsonb_array_elements(f.manifest->'partitionHeads') head
      ON head->>'partitionId'=p AND head->>'spaceId'=s
    WHERE t=clockgrove.runtime_tenant_id() AND h.tenant_id=t AND h.world_id=w AND h.timeline_id=tl
      AND h.partition_id=p AND h.space_id=s AND l.state='active' AND clockgrove.world_is_ready(t,w)
      AND (l.kind='live' OR (l.kind='branch' AND l.retired_at IS NULL AND head IS NOT NULL))
  ), participants AS MATERIALIZED (
    SELECT clockgrove.runtime_principal_id() AS principal_id, membership AS membership_id,
      persona AS persona_id,true AS is_sender
    UNION ALL
    SELECT e.principal_id,e.attribution->>'worldMembershipId',e.attribution->>'personaId',false
      FROM route JOIN clockgrove.events e ON e.tenant_id=t AND e.world_id=w
       AND (e.timeline_id=tl OR (e.timeline_id=route.live_id AND e.partition_sequence<=route.cut))
       AND e.partition_id=p AND e.space_id=s AND e.event_id=recipient_event
       AND e.event_type='VisitorTransition' AND e.privacy_class='public_scene'
  ), candidates AS MATERIALIZED (
    SELECT a.is_sender,rights.privacy_ceiling
    FROM route CROSS JOIN participants a JOIN clockgrove.world_memberships m
      USING (principal_id,membership_id,persona_id)
    LEFT JOIN clockgrove_management.guest_claims c
      ON (c.tenant_id,c.world_id,c.guest_id)=(t,w,m.principal_id)
    JOIN clockgrove.world_memberships rights
      ON (rights.tenant_id,rights.world_id,rights.timeline_id,rights.space_id,rights.principal_id)
       = (t,w,route.live_id,m.space_id,coalesce(c.account_id,m.principal_id))
      AND clockgrove.membership_in_force(rights)
    CROSS JOIN LATERAL (SELECT route.members->m.space_id->m.principal_id AS facts, to_jsonb(expected_roles) AS roles_json,
      clockgrove.branch_membership_revoked(t,w,tl,m.space_id,m.principal_id) AS revoked,
      -- Taking one's own deleted thing out needs only the right to observe.
      CASE WHEN a.is_sender AND sender_grant='runtime:world-observe' THEN sender_grant
        ELSE 'runtime:world-command' END AS needed) pinned
    WHERE m.tenant_id=t AND m.world_id=w AND m.timeline_id=route.live_id
      AND clockgrove.membership_reaches(m.tenant_id,m.world_id,m.space_id,s)
      AND m.principal_id NOT LIKE 'system:%' AND clockgrove.membership_in_force(m)
      AND NOT ('actor'=ANY(m.roles)) AND pinned.needed=ANY(m.grants)
      AND NOT ('actor'=ANY(rights.roles)) AND pinned.needed=ANY(rights.grants)
      AND NOT EXISTS (SELECT FROM clockgrove_management.guest_claims claimed
        WHERE (claimed.tenant_id,claimed.world_id,claimed.account_id)=(t,w,m.principal_id))
      AND (NOT a.is_sender OR expected_roles IS NULL OR (rights.roles @> expected_roles AND rights.roles <@ expected_roles))
      AND (tl=route.live_id OR (
        facts->>'membership'=m.membership_id AND facts->>'persona'=m.persona_id
        AND facts->'grants' ? pinned.needed AND facts->'categories' ? 'public_scene'
        AND (NOT a.is_sender OR expected_roles IS NULL OR
          (facts->'roles' @> roles_json AND facts->'roles' <@ roles_json))
        AND NOT pinned.revoked))
    FOR SHARE OF m,rights
  ), valid AS (
    SELECT is_sender FROM candidates
    WHERE privacy_ceiling = jsonb_build_object(
        'version', 1, 'allowedCategories', privacy_ceiling->'allowedCategories')
      AND CASE WHEN jsonb_typeof(privacy_ceiling->'allowedCategories') = 'array' THEN (
        SELECT count(*) = count(DISTINCT value) FILTER (WHERE value IN (
          'public_scene', 'private_cognition', 'conversation', 'credential', 'operator_evidence'))
        FROM jsonb_array_elements_text(privacy_ceiling->'allowedCategories')
      ) ELSE false END
      AND privacy_ceiling->'allowedCategories' ? 'public_scene'
  )
  SELECT (EXISTS (SELECT 1 FROM valid WHERE is_sender)
    OR (membership IS NULL AND persona IS NULL AND recipient_event IS NOT NULL
      AND current_setting('app.world_step', true)=w
      AND current_setting('app.world_step_timeline', true)=tl)
    OR (membership IS NULL AND persona IS NULL AND recipient_event IS NOT NULL AND EXISTS (
      SELECT 1 FROM (SELECT nullif(current_setting('app.journal_command', true), '')::jsonb AS cmd) opened
      JOIN clockgrove.authority_decisions d ON d.tenant_id=t AND d.world_id=w AND d.timeline_id=tl
        AND d.command_id=cmd->>'commandId' AND d.authority_decision_id=cmd->>'authorityDecisionId'
      WHERE d.outcome='allow' AND cmd#>>'{route,partitionId}'=p AND cmd#>>'{route,spaceId}'=s
        AND d.inputs->>'principalId'=clockgrove.runtime_principal_id()
        AND cmd->>'basisRevision' IS NOT NULL
    )))
    AND (recipient_event IS NULL OR EXISTS (SELECT 1 FROM valid WHERE NOT is_sender))
$$;

CREATE OR REPLACE FUNCTION clockgrove.placed_visitor_roles(t text, w text, tl text, p text, s text, placed text) RETURNS text[]
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH visit AS MATERIALIZED (
    SELECT e.principal_id, e.attribution ->> 'worldMembershipId' AS membership_id, e.attribution ->> 'personaId' AS persona_id,
           coalesce(l.parent_timeline_id, tl) AS live_id, l.kind, f.physical_members AS members
      FROM clockgrove.timelines AS l
      JOIN clockgrove.events AS e ON e.tenant_id = t AND e.world_id = w AND e.partition_id = p AND e.space_id = s
       AND e.event_id = placed AND e.event_type = 'VisitorTransition'
       AND e.timeline_id IN (tl, l.parent_timeline_id)
      LEFT JOIN clockgrove.fork_manifests AS f ON f.tenant_id = t AND f.world_id = w
       AND f.branch_timeline_id = tl AND f.parent_timeline_id = l.parent_timeline_id
     WHERE t = clockgrove.runtime_tenant_id() AND (l.tenant_id, l.world_id, l.timeline_id) = (t, w, tl)
       AND clockgrove.visitor_authorized(t, w, tl, p, s, NULL, NULL, NULL, placed))
  SELECT CASE WHEN visit.kind = 'branch' THEN ARRAY(SELECT jsonb_array_elements_text(
      visit.members #> ARRAY[m.space_id, m.principal_id, 'roles'])) ELSE rights.roles END
    FROM visit
    JOIN clockgrove.world_memberships AS m
      ON (m.tenant_id, m.world_id, m.timeline_id, m.principal_id, m.membership_id, m.persona_id)
       = (t, w, visit.live_id, visit.principal_id, visit.membership_id, visit.persona_id)
     AND clockgrove.membership_reaches(m.tenant_id, m.world_id, m.space_id, s)
    LEFT JOIN clockgrove_management.guest_claims c
      ON (c.tenant_id,c.world_id,c.guest_id)=(t,w,m.principal_id)
    JOIN clockgrove.world_memberships rights
      ON (rights.tenant_id,rights.world_id,rights.timeline_id,rights.space_id,rights.principal_id)
       = (t,w,visit.live_id,m.space_id,coalesce(c.account_id,m.principal_id))
      AND clockgrove.membership_in_force(rights)
   WHERE clockgrove.membership_in_force(m)
   ORDER BY m.space_id COLLATE "C" LIMIT 1
$$;

CREATE OR REPLACE FUNCTION clockgrove.player_worlds(t text, town text)
RETURNS TABLE(world_id text, timeline_id text, space_id text, keeper boolean, last_visit timestamptz, watching boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH mine AS MATERIALIZED (
    SELECT m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.principal_id,
           m.membership_id,m.persona_id,m.committed_at
    FROM clockgrove.world_memberships a
    LEFT JOIN clockgrove_management.guest_claims c
      ON (c.tenant_id,c.world_id,c.account_id)=(t,a.world_id,a.principal_id)
    JOIN clockgrove.world_memberships m
      ON (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.principal_id)
       = (t,a.world_id,a.timeline_id,a.space_id,coalesce(c.guest_id,a.principal_id))
    WHERE a.tenant_id=t AND a.principal_id=clockgrove.runtime_principal_id()
      AND clockgrove.membership_in_force(a) AND 'runtime:world-command'=ANY(a.grants)
      AND NOT ('actor'=ANY(a.roles))
      AND NOT EXISTS (SELECT FROM clockgrove_management.guest_claims g
        WHERE (g.tenant_id,g.world_id,g.guest_id)=(t,a.world_id,a.principal_id))
      AND clockgrove.membership_in_force(m) AND 'runtime:world-command'=ANY(m.grants)
      AND NOT ('actor'=ANY(m.roles))
  ), placed AS (
    -- A crossing leaves a body in each visited partition. Only the latest
    -- placement counts, even if it is a final departure from the world.
    SELECT DISTINCT ON (m.world_id) m.*, b.value, e.payload->>'crossing' AS crossing,
           coalesce(k.person_id=m.principal_id,false) AS keeper
    FROM mine m
    LEFT JOIN clockgrove_birth.kept_worlds k USING (tenant_id,world_id)
    JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
    JOIN clockgrove.timeline_partitions p USING (tenant_id,world_id,timeline_id,space_id)
    JOIN clockgrove.partition_state_rows b USING (tenant_id,timeline_id,partition_id)
    CROSS JOIN LATERAL jsonb_array_elements(b.value->1) field
    JOIN clockgrove.events e ON e.tenant_id=t AND e.event_id=field#>>'{1,1}'
    WHERE clockgrove.has_runtime_context(t)
      AND ((m.world_id=town AND k.world_id IS NULL) OR (k.town_world_id=town AND NOT k.surrendered))
      AND l.kind='live' AND l.state='active' AND clockgrove.world_is_ready(t,m.world_id)
      AND b.collection='visitor' AND field->>0='placedBy'
      AND CASE WHEN b.collection='visitor' THEN b.row_key::jsonb END
            =jsonb_build_array(m.principal_id,m.membership_id,m.persona_id)
    ORDER BY m.world_id, e.journal_position DESC
  ), watched AS (
    SELECT DISTINCT ON (m.world_id) m.*, k.person_id=m.principal_id AS keeper
    FROM clockgrove.world_memberships m
    JOIN clockgrove_birth.kept_worlds k USING (tenant_id,world_id)
    JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
    WHERE m.tenant_id=t AND m.principal_id=clockgrove.runtime_principal_id()
      AND clockgrove.membership_in_force(m) AND 'world-watcher'=ANY(m.roles)
      AND k.town_world_id=town AND NOT k.surrendered AND l.kind='live' AND l.state='active'
    ORDER BY m.world_id, m.space_id COLLATE "C"
  ), listed AS (
    SELECT m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.principal_id,m.committed_at,m.keeper,false AS watching
    FROM placed m
    WHERE m.crossing='departs' OR EXISTS (SELECT FROM jsonb_array_elements(m.value->1) field
        WHERE (field->>0='spaceId' AND field->1->>0='string') OR field->>0='steppedOut')
    UNION ALL
    SELECT m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.principal_id,m.committed_at,m.keeper,true
    FROM watched m WHERE clockgrove.has_runtime_context(t) AND clockgrove.world_is_ready(t,m.world_id)
  )
  SELECT m.world_id, m.timeline_id, m.space_id, m.keeper,
    greatest(m.committed_at, c.guest_seen_at, (
      SELECT max(d.decided_at) FROM clockgrove.authority_decisions d
       WHERE d.tenant_id=t AND d.world_id=m.world_id AND d.timeline_id=m.timeline_id
         AND d.outcome='allow' AND d.inputs->>'principalId'=m.principal_id)), m.watching
  FROM listed m
  LEFT JOIN clockgrove.member_feed_cursors c USING (tenant_id,world_id,timeline_id,principal_id)
  ORDER BY 5 DESC, m.world_id COLLATE "C"
$$;
