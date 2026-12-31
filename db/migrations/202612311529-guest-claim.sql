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
CREATE OR REPLACE FUNCTION clockgrove.delete_kept_worlds(t text, doomed text[]) RETURNS void
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
DECLARE
  guests text[];
  towns text[];
BEGIN
  -- Wait for in-flight foreign key references before taking the deletion snapshot.
  PERFORM 1 FROM clockgrove.worlds WHERE tenant_id = t AND world_id = ANY (doomed) FOR UPDATE;
  PERFORM clockgrove.queue_expired_owners(t, doomed);
  SELECT array_agg(DISTINCT k.town_world_id) FILTER (WHERE k.town_world_id IS NOT NULL)
    INTO towns FROM clockgrove_birth.kept_worlds k WHERE k.tenant_id = t AND k.world_id = ANY (doomed);
  SELECT array_agg(DISTINCT departing.principal_id) INTO guests FROM clockgrove.world_memberships departing
    WHERE departing.tenant_id = t AND departing.world_id = ANY (doomed) AND departing.principal_id LIKE 'guest:%';
  -- Serialize two last-world sweeps and wait for in-flight admissions and account links.
  PERFORM FROM clockgrove_management.principals p WHERE p.principal_id = ANY (guests)
    ORDER BY p.principal_id FOR UPDATE;
  PERFORM FROM clockgrove.tenant_principals p WHERE p.tenant_id = t AND p.principal_id = ANY (guests)
    ORDER BY p.principal_id FOR UPDATE;
  WITH d1 AS (DELETE FROM clockgrove.actor_activation_policies WHERE tenant_id = t AND world_id = ANY (doomed)),
  d2 AS (DELETE FROM clockgrove.actor_activations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d3 AS (DELETE FROM clockgrove.actor_beliefs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d4 AS (DELETE FROM clockgrove.actor_document_versions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d5 AS (DELETE FROM clockgrove.actor_documents WHERE tenant_id = t AND world_id = ANY (doomed)),
  d6 AS (DELETE FROM clockgrove.actor_mute_changes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d7 AS (DELETE FROM clockgrove.actor_mutes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d8 AS (DELETE FROM clockgrove.actor_policy_bindings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d9 AS (DELETE FROM clockgrove.actor_policy_retirements WHERE tenant_id = t AND world_id = ANY (doomed)),
  d10 AS (DELETE FROM clockgrove.actor_process_segments WHERE tenant_id = t AND process_id IN (SELECT process_id FROM clockgrove.actor_processes WHERE tenant_id = t AND world_id = ANY (doomed))),
  d11 AS (DELETE FROM clockgrove.actor_processes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d12 AS (DELETE FROM clockgrove.actor_relationships WHERE tenant_id = t AND world_id = ANY (doomed)),
  d13 AS (DELETE FROM clockgrove.actor_reply_shadow WHERE tenant_id = t AND world_id = ANY (doomed)),
  d14 AS (DELETE FROM clockgrove.agent_runs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d15 AS (DELETE FROM clockgrove.artifact_data_keys WHERE tenant_id = t AND world_id = ANY (doomed)),
  d16 AS (DELETE FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed)),
  d17 AS (DELETE FROM clockgrove.artifact_tombstones WHERE tenant_id = t AND world_id = ANY (doomed)),
  d18 AS (DELETE FROM clockgrove.authoring_workflow_events WHERE tenant_id = t AND authority_decision_id IN (SELECT authority_decision_id FROM clockgrove.authority_decisions WHERE tenant_id = t AND world_id = ANY (doomed))),
  d19 AS (DELETE FROM clockgrove.authoring_workflow_transitions WHERE tenant_id = t AND run_id IN (SELECT run_id FROM clockgrove.authoring_workflows WHERE tenant_id = t AND world_id = ANY (doomed))),
  d20 AS (DELETE FROM clockgrove.authoring_workflows WHERE tenant_id = t AND world_id = ANY (doomed)),
  d21 AS (DELETE FROM clockgrove.authority_decisions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d22 AS (DELETE FROM clockgrove.changeset_applications WHERE tenant_id = t AND (branch_timeline_id, changeset_id) IN (SELECT branch_timeline_id, changeset_id FROM clockgrove.changesets WHERE tenant_id = t AND world_id = ANY (doomed))),
  d23 AS (DELETE FROM clockgrove.changesets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d24 AS (DELETE FROM clockgrove.channel_bindings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d25 AS (DELETE FROM clockgrove.clock_admissions WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d26 AS (DELETE FROM clockgrove.cognitive_embeddings WHERE tenant_id = t AND world_id = ANY (doomed)),
  recall AS (DELETE FROM clockgrove.resident_recall WHERE tenant_id = t AND world_id = ANY (doomed)),
  d27 AS (DELETE FROM clockgrove.cognitive_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d28 AS (DELETE FROM clockgrove.cognitive_search WHERE tenant_id = t AND world_id = ANY (doomed)),
  d29 AS (DELETE FROM clockgrove.command_receipts WHERE tenant_id = t AND target_address ->> 'worldId' = ANY (doomed)),
  d30 AS (DELETE FROM clockgrove.compiled_policy_artifacts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d31 AS (DELETE FROM clockgrove.consolidation_jobs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d32 AS (DELETE FROM clockgrove.consolidation_wake_inputs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d33 AS (DELETE FROM clockgrove.context_manifests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d34 AS (DELETE FROM clockgrove.conversation_messages WHERE tenant_id = t AND (content_artifact_id, privacy_class) IN (SELECT artifact_id, privacy_class FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed))),
  d35 AS (DELETE FROM clockgrove.conversation_participants WHERE tenant_id = t AND session_id IN (SELECT session_id FROM clockgrove.conversation_sessions WHERE tenant_id = t AND world_id = ANY (doomed))),
  d36 AS (DELETE FROM clockgrove.conversation_sessions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d37 AS (DELETE FROM clockgrove.conversation_turn_fibers WHERE tenant_id = t AND world_id = ANY (doomed)),
  d38 AS (DELETE FROM clockgrove.conversation_turns WHERE tenant_id = t AND (session_id, input_sequence) IN (SELECT session_id, sequence FROM clockgrove.conversation_messages WHERE tenant_id = t AND (content_artifact_id, privacy_class) IN (SELECT artifact_id, privacy_class FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed)))),
  d39 AS (DELETE FROM clockgrove.decision_call_recoveries WHERE tenant_id = t AND world_id = ANY (doomed)),
  d40 AS (DELETE FROM clockgrove.decision_calls WHERE tenant_id = t AND world_id = ANY (doomed)),
  d41 AS (DELETE FROM clockgrove.decision_cognition_reads WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d42 AS (DELETE FROM clockgrove.decision_utility_inputs WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d43 AS (DELETE FROM clockgrove.deliveries WHERE tenant_id = t AND world_id = ANY (doomed)),
  d44 AS (DELETE FROM clockgrove.delivery_consent WHERE tenant_id = t AND world_id = ANY (doomed)),
  d45 AS (DELETE FROM clockgrove.delivery_sink_receipts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d46 AS (DELETE FROM clockgrove.document_change_sets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_earlier_places AS (DELETE FROM clockgrove.earlier_places WHERE tenant_id = t AND world_id = ANY (doomed)),
  d47 AS (DELETE FROM clockgrove.effect_approvals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d48 AS (DELETE FROM clockgrove.effect_attempts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d49 AS (DELETE FROM clockgrove.effect_intents WHERE tenant_id = t AND world_id = ANY (doomed)),
  d50 AS (DELETE FROM clockgrove.effect_resolutions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d51 AS (DELETE FROM clockgrove.embedding_routes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d52 AS (DELETE FROM clockgrove.embedding_sweeps WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_taken_back AS (DELETE FROM clockgrove.taken_back WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_taken_back_rows AS (DELETE FROM clockgrove.taken_back_rows WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_undo_images AS (DELETE FROM clockgrove.undo_images WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d_undo_lines AS (DELETE FROM clockgrove.undo_lines WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_undo_points AS (DELETE FROM clockgrove.undo_points WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_undo_requests AS (DELETE FROM clockgrove.undo_requests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d53 AS (DELETE FROM clockgrove.event_dispatches WHERE tenant_id = t AND world_id = ANY (doomed)),
  d54 AS (DELETE FROM clockgrove.journal_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d55 AS (DELETE FROM clockgrove.feature_model_calls WHERE tenant_id = t AND world_id = ANY (doomed)),
  d56 AS (DELETE FROM clockgrove.field_guide_operations WHERE tenant_id = t AND proposal_artifact_id IN (SELECT artifact_id FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed))),
  d_fork_points AS (DELETE FROM clockgrove.fork_points WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_fork_rows AS (DELETE FROM clockgrove.fork_row_changes WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d_fork_decay AS (DELETE FROM clockgrove.fork_relationship_decay WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d57 AS (DELETE FROM clockgrove.fork_manifests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d58 AS (DELETE FROM clockgrove.graph_claims WHERE tenant_id = t AND world_id = ANY (doomed)),
  d59 AS (DELETE FROM clockgrove.graph_edges WHERE tenant_id = t AND world_id = ANY (doomed)),
  d60 AS (DELETE FROM clockgrove.graph_evidence WHERE tenant_id = t AND world_id = ANY (doomed)),
  d61 AS (DELETE FROM clockgrove.graph_nodes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d62 AS (DELETE FROM clockgrove.graph_proposal_decisions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d63 AS (DELETE FROM clockgrove.graph_proposals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d64 AS (DELETE FROM clockgrove.graph_provider_refusals WHERE tenant_id = t AND request_id IN (SELECT request_id FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed))),
  d_player_attempt_words AS (DELETE FROM clockgrove.player_attempt_words WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_player_history AS (DELETE FROM clockgrove.player_history WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_hint_requests AS (DELETE FROM clockgrove.hint_requests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_hint_rulings AS (DELETE FROM clockgrove.hint_rulings WHERE tenant_id = t AND town_id = ANY (doomed)),
  d65 AS (DELETE FROM clockgrove.ingestion_chunks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d66 AS (DELETE FROM clockgrove.ingestion_deletions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d67 AS (DELETE FROM clockgrove.ingestion_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d68 AS (DELETE FROM clockgrove.ingestion_reconcile_picks WHERE tenant_id = t AND request_id IN (SELECT request_id FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed))),
  d69 AS (DELETE FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d70_words AS (DELETE FROM clockgrove.living_report_words WHERE tenant_id = t AND world_id = ANY (doomed)),
  d70_reports AS (DELETE FROM clockgrove.living_reports WHERE tenant_id = t AND world_id = ANY (doomed)),
  d71 AS (DELETE FROM clockgrove.mcp_bindings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d72 AS (DELETE FROM clockgrove.mcp_installations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d73 AS (DELETE FROM clockgrove.mcp_read_admissions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d74 AS (DELETE FROM clockgrove.mcp_read_retry_refusals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d75 AS (DELETE FROM clockgrove.mcp_read_switches WHERE tenant_id = t AND world_id = ANY (doomed)),
  d76 AS (DELETE FROM clockgrove.mcp_read_turn_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d77 AS (DELETE FROM clockgrove.media_deletions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d78 AS (DELETE FROM clockgrove.media_consents WHERE tenant_id = t AND world_id = ANY (doomed)),
  d79_gone AS (DELETE FROM clockgrove.media_gone WHERE tenant_id = t AND world_id = ANY (doomed)),
  d79 AS (DELETE FROM clockgrove.media_items WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80 AS (DELETE FROM clockgrove.media_uploads WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_addresses AS (DELETE FROM clockgrove.member_news_addresses WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_news AS (DELETE FROM clockgrove.member_news WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_places AS (DELETE FROM clockgrove.member_news_places WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_signals AS (DELETE FROM clockgrove.member_news_signals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d81 AS (DELETE FROM clockgrove.media_forgettings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d82 AS (DELETE FROM clockgrove.media_forgotten_runs WHERE tenant_id = t AND world_id = ANY (doomed)),
  game_writings AS (DELETE FROM clockgrove.game_writings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d82_writings AS (DELETE FROM clockgrove.media_writings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d83 AS (DELETE FROM clockgrove.member_feed_cursors WHERE tenant_id = t AND world_id = ANY (doomed)),
  d84 AS (DELETE FROM clockgrove.model_breaker_transitions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d85 AS (DELETE FROM clockgrove.model_calls WHERE tenant_id = t AND world_id = ANY (doomed)),
  d86 AS (DELETE FROM clockgrove.model_delivery_heads WHERE tenant_id = t AND world_id = ANY (doomed)),
  d87 AS (DELETE FROM clockgrove.moderation_case_audit WHERE tenant_id = t AND world_id = ANY (doomed)),
  d88 AS (DELETE FROM clockgrove.moderation_case_evidence WHERE tenant_id = t AND world_id = ANY (doomed)),
  d89 AS (DELETE FROM clockgrove.moderation_case_grants WHERE tenant_id = t AND world_id = ANY (doomed)),
  d90 AS (DELETE FROM clockgrove.moderation_case_keys WHERE tenant_id = t AND world_id = ANY (doomed)),
  d91 AS (DELETE FROM clockgrove.moderation_case_widenings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d92 AS (DELETE FROM clockgrove.moderation_cases WHERE tenant_id = t AND world_id = ANY (doomed)),
  d93 AS (DELETE FROM clockgrove.moderation_eval_label_settings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d94 AS (DELETE FROM clockgrove.moderation_eval_labels WHERE tenant_id = t AND world_id = ANY (doomed)),
  d95 AS (DELETE FROM clockgrove.moderation_legal_holds WHERE tenant_id = t AND world_id = ANY (doomed)),
  d96 AS (DELETE FROM clockgrove.moderation_shadow WHERE tenant_id = t AND world_id = ANY (doomed)),
  d97 AS (DELETE FROM clockgrove.offer_presentations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d97_owners AS (DELETE FROM clockgrove.owner_placements WHERE tenant_id = t AND world_id = ANY (doomed)),
  d98 AS (DELETE FROM clockgrove.partition_cognition WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d99 AS (DELETE FROM clockgrove.partition_schedules WHERE tenant_id = t AND world_id = ANY (doomed)),
  d100 AS (DELETE FROM clockgrove.partition_state_rows WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d101 AS (DELETE FROM clockgrove.partition_states WHERE tenant_id = t AND world_id = ANY (doomed)),
  d102 AS (DELETE FROM clockgrove.perception_cursors WHERE tenant_id = t AND world_id = ANY (doomed)),
  d103 AS (DELETE FROM clockgrove.pilot_turn_budgets WHERE tenant_id = t AND session_id IN (SELECT session_id FROM clockgrove.conversation_sessions WHERE tenant_id = t AND world_id = ANY (doomed))),
  d104 AS (DELETE FROM clockgrove.pilot_world_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d105 AS (DELETE FROM clockgrove.preview_activity_receipts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d106 AS (DELETE FROM clockgrove.preview_installation_denials WHERE tenant_id = t AND world_id = ANY (doomed)),
  d107 AS (DELETE FROM clockgrove.preview_model_binding_denials WHERE tenant_id = t AND world_id = ANY (doomed)),
  d108 AS (DELETE FROM clockgrove.principal_sanction_journal WHERE tenant_id = t AND world_id = ANY (doomed)),
  d109 AS (DELETE FROM clockgrove.principal_sanction_statements WHERE tenant_id = t AND world_id = ANY (doomed)),
  d110 AS (DELETE FROM clockgrove.principal_sanctions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d111 AS (DELETE FROM clockgrove.promotions WHERE tenant_id = t AND authority_decision_id IN (SELECT authority_decision_id FROM clockgrove.authority_decisions WHERE tenant_id = t AND world_id = ANY (doomed))),
  d112 AS (DELETE FROM clockgrove.referee_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d113 AS (DELETE FROM clockgrove.rerun_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d114 AS (DELETE FROM clockgrove.retrieval_cache WHERE tenant_id = t AND world_id = ANY (doomed)),
  d115 AS (DELETE FROM clockgrove.rule_firings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d116 AS (DELETE FROM clockgrove.rule_pass_cursors WHERE tenant_id = t AND world_id = ANY (doomed)),
  d117 AS (DELETE FROM clockgrove.run_steps WHERE tenant_id = t AND run_id IN (SELECT run_id FROM clockgrove.agent_runs WHERE tenant_id = t AND world_id = ANY (doomed))),
  d118 AS (DELETE FROM clockgrove.runtime_operator_actions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d119 AS (DELETE FROM clockgrove.snapshot_cognition WHERE tenant_id = t AND snapshot_id IN (SELECT snapshot_id FROM clockgrove.snapshots WHERE tenant_id = t AND world_id = ANY (doomed))),
  d120 AS (DELETE FROM clockgrove.snapshots WHERE tenant_id = t AND world_id = ANY (doomed)),
  d121 AS (DELETE FROM clockgrove.streams WHERE tenant_id = t AND world_id = ANY (doomed)),
  d122 AS (DELETE FROM clockgrove.tenant_principals WHERE tenant_id = t AND system_world_id = ANY (doomed)),
  d123 AS (DELETE FROM clockgrove.timeline_partitions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d124 AS (DELETE FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed)),
  d124_choices AS (DELETE FROM clockgrove.turn_choices WHERE tenant_id = t AND world_id = ANY (doomed)),
  d125 AS (DELETE FROM clockgrove.turn_memory_selections WHERE tenant_id = t AND (session_id, message_id) IN (SELECT session_id, message_id FROM clockgrove.conversation_turn_fibers WHERE tenant_id = t AND world_id = ANY (doomed))),
  d126 AS (DELETE FROM clockgrove.usage_admission_hooks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d127 AS (DELETE FROM clockgrove.usage_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d128 AS (DELETE FROM clockgrove.usage_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d129 AS (DELETE FROM clockgrove.usage_reservations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d130 AS (DELETE FROM clockgrove.usage_tallies WHERE tenant_id = t AND world_id = ANY (doomed)),
  d131 AS (DELETE FROM clockgrove.usage_webhooks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d132 AS (DELETE FROM clockgrove.visitor_moderation_settings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d133 AS (DELETE FROM clockgrove.visitor_moderator_actions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d134 AS (DELETE FROM clockgrove.visitor_reviews WHERE tenant_id = t AND world_id = ANY (doomed)),
  d134_waiting AS (DELETE FROM clockgrove.waiting_acts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135 AS (DELETE FROM clockgrove.wake_triage WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_checks AS (DELETE FROM clockgrove.player_media_checks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_counters AS (DELETE FROM clockgrove.media_counters WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_counts AS (DELETE FROM clockgrove.player_media_counts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_media AS (DELETE FROM clockgrove.world_media WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_shelf_withdrawals AS (DELETE FROM clockgrove.media_shelf_withdrawals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_shelf AS (DELETE FROM clockgrove.media_shelf WHERE tenant_id = t AND world_id = ANY (doomed)),
  d136 AS (DELETE FROM clockgrove.world_memberships WHERE tenant_id = t AND world_id = ANY (doomed)),
  d137 AS (DELETE FROM clockgrove.world_modes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d138 AS (DELETE FROM clockgrove.world_offers WHERE tenant_id = t AND world_id = ANY (doomed)),
  d139 AS (DELETE FROM clockgrove_birth.birth_cognitive_seed_refs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d140 AS (DELETE FROM clockgrove_birth.birth_random_streams WHERE tenant_id = t AND world_id = ANY (doomed)),
  d141 AS (DELETE FROM clockgrove_birth.birth_schedules WHERE tenant_id = t AND world_id = ANY (doomed)),
  d142 AS (DELETE FROM clockgrove_birth.birth_space_state WHERE tenant_id = t AND world_id = ANY (doomed)),
  d143 AS (DELETE FROM clockgrove_birth.birth_state_sections WHERE tenant_id = t AND world_id = ANY (doomed)),
  owner_history AS (DELETE FROM clockgrove_birth.owner_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d144 AS (DELETE FROM clockgrove_birth.pack_installations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d145 AS (DELETE FROM clockgrove_birth.provisioning_cases WHERE tenant_id = t AND world_id = ANY (doomed)),
  d146 AS (DELETE FROM clockgrove_birth.world_birth_states WHERE tenant_id = t AND world_id = ANY (doomed)),
  guest_claims AS (DELETE FROM clockgrove_management.guest_claims WHERE tenant_id = t AND world_id = ANY (doomed)),
  guest_places AS (DELETE FROM clockgrove_management.guest_places WHERE tenant_id = t AND world_id = ANY (doomed)),
  d147 AS (DELETE FROM clockgrove_mcp.credentials WHERE tenant_id = t AND world_id = ANY (doomed)),
  d148 AS (DELETE FROM clockgrove_birth.world_invitations WHERE tenant_id = t AND world_id = ANY (doomed))
  DELETE FROM clockgrove.worlds WHERE tenant_id = t AND world_id = ANY (doomed);

  -- Private entry creates a town membership even when the guest never joined shared play.
  -- Keep an actual shared stay, any other private world and anyone linked to an account.
  SELECT array_agg(p.principal_id) INTO guests FROM clockgrove_management.principals p
    WHERE p.principal_id = ANY (guests)
      AND EXISTS (SELECT FROM clockgrove_management.identity_links l WHERE l.principal_id = p.principal_id
        AND l.external_identity_id = 'identity-guest-' || substr(p.principal_id, 7))
      AND NOT EXISTS (SELECT FROM clockgrove_management.identity_links l WHERE l.principal_id = p.principal_id
        AND l.external_identity_id <> 'identity-guest-' || substr(p.principal_id, 7))
      AND NOT EXISTS (SELECT FROM clockgrove_management.workspace_memberships a WHERE a.principal_id = p.principal_id)
      AND NOT EXISTS (SELECT FROM clockgrove_birth.kept_worlds k WHERE k.tenant_id = t AND k.person_id = p.principal_id)
      AND NOT EXISTS (SELECT FROM clockgrove.world_memberships remaining
        WHERE remaining.tenant_id = t AND remaining.principal_id = p.principal_id
          AND ((remaining.world_id = ANY (towns)) IS NOT TRUE OR EXISTS (
            SELECT FROM clockgrove.journal_events e
             WHERE (e.tenant_id,e.timeline_id,e.principal_id) = (remaining.tenant_id,remaining.timeline_id,remaining.principal_id)
               AND e.event_type = 'VisitorTransition' AND e.payload->>'kind' = 'joined')));
  DELETE FROM clockgrove_management.guest_places WHERE tenant_id = t AND principal_id = ANY (guests);
  DELETE FROM clockgrove.world_memberships bootstrap WHERE tenant_id = t AND principal_id = ANY (guests);
  DELETE FROM clockgrove.tenant_principals WHERE tenant_id = t AND principal_id = ANY (guests);
  DELETE FROM clockgrove_management.identity_links l WHERE l.principal_id = ANY (guests)
    AND NOT EXISTS (SELECT FROM clockgrove.tenant_principals a WHERE a.principal_id = l.principal_id);
  DELETE FROM clockgrove_management.principals p WHERE p.principal_id = ANY (guests)
    AND NOT EXISTS (SELECT FROM clockgrove.tenant_principals a WHERE a.principal_id = p.principal_id);
END $$;

CREATE OR REPLACE FUNCTION clockgrove.remove_player(t text, w text, tl text, s text, persona text, departing text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  caller text := clockgrove.runtime_principal_id();
  is_private boolean;
  player text;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE THEN RETURN NULL; END IF;
  PERFORM FROM clockgrove_birth.kept_worlds k
    WHERE k.tenant_id = t AND k.world_id = w FOR UPDATE;
  is_private := FOUND;
  IF is_private AND NOT EXISTS (
    SELECT FROM clockgrove.world_leader(t,w,tl) leader WHERE leader.self
  ) THEN RETURN NULL; END IF;
  PERFORM FROM clockgrove.world_memberships m
    JOIN clockgrove.timelines l USING (tenant_id, world_id, timeline_id)
    WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.principal_id) = (t,w,tl,s,caller)
      AND l.kind = 'live' AND l.state = 'active' AND clockgrove.membership_in_force(m)
      AND 'runtime:world-command' = ANY (m.grants) AND NOT ('actor' = ANY (m.roles))
      AND caller NOT LIKE 'system:%'
      AND (is_private OR 'owner' = ANY (m.roles))
    FOR UPDATE OF m;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT min(m.principal_id) INTO player FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.persona_id) = (t,w,tl,s,persona)
      AND clockgrove.membership_in_force(m) AND 'runtime:world-command' = ANY (m.grants)
      AND NOT ('actor' = ANY (m.roles)) AND m.principal_id NOT LIKE 'system:%'
      AND NOT ('owner' = ANY (m.roles))
    HAVING count(*) = 1;
  IF player IS NULL OR player = caller THEN RETURN NULL; END IF;
  IF departing IS NULL THEN RETURN player; END IF;
  IF departing <> player THEN RETURN NULL; END IF;
  UPDATE clockgrove.world_memberships m
     SET revoked_at = statement_timestamp(), banned_at = statement_timestamp(),
         roles = array_append(m.roles, 'player-removed')
   WHERE m.tenant_id = t AND m.world_id = w AND m.principal_id = player
     AND clockgrove.membership_in_force(m);
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- Read the claim after acquiring the player's rows, so a claim that
  -- committed while removal waited cannot leave town entry open.
  UPDATE clockgrove.world_memberships m
     SET revoked_at = statement_timestamp(), banned_at = statement_timestamp(),
         roles = array_append(m.roles, 'player-removed')
    FROM clockgrove_management.guest_claims c
   WHERE (c.tenant_id,c.world_id,c.guest_id) = (t,w,player)
     AND (m.tenant_id,m.world_id,m.principal_id) = (t,w,c.account_id)
     AND clockgrove.membership_in_force(m);
  UPDATE clockgrove_birth.world_invitations i SET ended='cancelled'
    WHERE i.tenant_id=t AND i.world_id=w AND i.ended IS NULL
      AND i.issued_at + interval '24 hours' > clock_timestamp();
  PERFORM clockgrove.end_stay(t, w, tl, player);
  RETURN player;
END $$;
