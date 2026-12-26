-- Rule replay carries who left for another place and who came (issue 1969).
INSERT INTO clockgrove.event_type_uses (event_type, use) VALUES
  ('place.arrived', 'replayed'),
  ('place.departed', 'replayed'),
  ('place.refused', 'replayed'),
  ('place.returned', 'replayed');

-- What a world of many places takes from outside, which its first place hands to the others in order.
CREATE INDEX events_world_inputs_idx ON clockgrove.journal_events (tenant_id, timeline_id, partition_id, partition_sequence)
  WHERE event_type IN ('ClockPolicyChanged', 'weather.changed');

-- Whoever enters a world of many places does so by its first.
CREATE OR REPLACE FUNCTION clockgrove.enter_world(t text, asked text, words text)
RETURNS TABLE(entered_world_id text, entered_timeline_id text, entered_space_id text, entered_as text, world_entry text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  person text := clockgrove.runtime_principal_id();
  invited clockgrove_birth.world_invitations;
  kept clockgrove_birth.kept_worlds;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE THEN
    RAISE EXCEPTION 'world entry refused' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO invited FROM clockgrove_birth.world_invitations i WHERE i.tenant_id = t AND i.digest = words;
  -- The row lock holds the world against its expiry until the caller is in.
  SELECT * INTO kept FROM clockgrove_birth.kept_worlds k
   WHERE k.tenant_id = t AND k.world_id = coalesce(invited.world_id, asked) FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  -- Recheck the invitation after waiting for any concurrent replacement or removal.
  IF words IS NOT NULL AND NOT EXISTS (
    SELECT FROM clockgrove_birth.world_invitations i
     WHERE i.tenant_id = t AND i.world_id = kept.world_id AND i.digest = words
  ) THEN RETURN; END IF;
  IF invited.kind = 'play' THEN
    -- Only a fresh invitation to play lifts a removal. Other bans remain in force.
    DELETE FROM clockgrove.world_memberships m WHERE m.tenant_id = t AND m.world_id = kept.world_id
      AND m.principal_id = person AND clockgrove.membership_in_force(m, true)
      AND m.banned_at IS NOT NULL AND 'player-removed' = ANY (m.roles);
    DELETE FROM clockgrove.world_memberships m WHERE m.tenant_id = t AND m.world_id = kept.world_id
      AND m.principal_id = person AND NOT ('runtime:world-command' = ANY (m.grants))
      AND clockgrove.membership_in_force(m);
  ELSIF invited.kind = 'watch' THEN
    UPDATE clockgrove.world_memberships m SET roles = array_append(m.roles, 'world-watcher')
     WHERE m.tenant_id = t AND m.world_id = kept.world_id AND m.principal_id = person
       AND NOT ('runtime:world-command' = ANY (m.grants)) AND NOT ('world-watcher' = ANY (m.roles))
       AND clockgrove.membership_in_force(m);
  END IF;
  IF invited.world_id IS NOT NULL OR (words IS NULL AND kept.entry = 'anyone') THEN
    PERFORM clockgrove.copy_town_membership(t, kept.world_id, person, coalesce(invited.kind, 'play'));
  END IF;
  RETURN QUERY SELECT m.world_id, m.timeline_id, m.space_id,
        CASE WHEN 'world-watcher' = ANY (m.roles) THEN 'watch'
          WHEN 'runtime:world-command' = ANY (m.grants) THEN 'play' ELSE 'oversee' END, kept.entry
    FROM clockgrove.world_memberships m
    JOIN clockgrove.partition_states s USING (tenant_id, world_id, timeline_id, space_id)
    JOIN clockgrove.timelines l USING (tenant_id, world_id, timeline_id)
   WHERE m.tenant_id = t AND m.world_id = kept.world_id AND m.principal_id = person
     AND clockgrove.membership_in_force(m) AND l.kind = 'live' AND l.state = 'active'
   -- Players enter a world of many places by its first, which begins with the least space.
   ORDER BY m.space_id COLLATE "C" LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;
  -- An owner looking in keeps nobody's world from its expiry.
  UPDATE clockgrove_birth.kept_worlds k SET played_at = statement_timestamp()
   WHERE k.tenant_id = t AND k.world_id = kept.world_id AND EXISTS (
     SELECT FROM clockgrove.world_memberships m WHERE m.tenant_id = t AND m.world_id = kept.world_id
        AND m.principal_id = person AND clockgrove.membership_in_force(m)
        AND ('world-watcher' = ANY (m.roles) OR 'runtime:world-command' = ANY (m.grants)));
END $$;

-- The space whose partition runs the place `s` is in, as the installed pack divides the world: the first
-- of its place, or `s` itself in a world of one place. NULL where no pack is installed.
CREATE FUNCTION clockgrove.home_of_space(t text, w text, s text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT coalesce((
      SELECT place.value #>> '{spaces,0}'
        FROM clockgrove_birth.pack_artifact_resources AS resource
        CROSS JOIN LATERAL (SELECT convert_from(resource.content, 'UTF8')::jsonb AS value) AS policy
        CROSS JOIN LATERAL jsonb_array_elements(CASE
          WHEN policy.value->>'type' = 'clockgrove.world-behavior-policy'
            THEN coalesce(policy.value #> '{policy,places}', '[]') ELSE '[]' END) AS place
       WHERE (resource.tenant_id, resource.pack_id, resource.pack_version) =
             (installed.tenant_id, installed.pack_id, installed.pack_version)
         AND resource.resource_kind = 'policies' AND place.value->'spaces' ? s), s)
    FROM clockgrove_birth.pack_installations AS installed
   WHERE t = clockgrove.runtime_tenant_id() AND installed.tenant_id = t AND installed.world_id = w
$$;
REVOKE ALL ON FUNCTION clockgrove.home_of_space(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.home_of_space(text,text,text) TO clockgrove_runtime;

-- Whether a membership of `room` admits to the partition named by `s`: `s` itself, or a room of the place it runs.
CREATE FUNCTION clockgrove.membership_reaches(t text, w text, room text, s text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT room = s OR clockgrove.home_of_space(t, w, room) = s
$$;
REVOKE ALL ON FUNCTION clockgrove.membership_reaches(text,text,text,text) FROM PUBLIC;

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
    SELECT a.is_sender,m.privacy_ceiling
    FROM route CROSS JOIN participants a JOIN clockgrove.world_memberships m
      USING (principal_id,membership_id,persona_id)
    CROSS JOIN LATERAL (SELECT route.members->m.space_id->m.principal_id AS facts, to_jsonb(expected_roles) AS roles_json,
      clockgrove.branch_membership_revoked(t,w,tl,m.space_id,m.principal_id) AS revoked,
      -- Taking one's own deleted thing out needs only the right to observe.
      CASE WHEN a.is_sender AND sender_grant='runtime:world-observe' THEN sender_grant
        ELSE 'runtime:world-command' END AS needed) pinned
    WHERE m.tenant_id=t AND m.world_id=w AND m.timeline_id=route.live_id
      AND clockgrove.membership_reaches(m.tenant_id,m.world_id,m.space_id,s)
      AND m.principal_id NOT LIKE 'system:%' AND clockgrove.membership_in_force(m)
      AND NOT ('actor'=ANY(m.roles)) AND pinned.needed=ANY(m.grants)
      AND (NOT a.is_sender OR expected_roles IS NULL OR (m.roles @> expected_roles AND m.roles <@ expected_roles))
      AND (tl=route.live_id OR (
        facts->>'membership'=m.membership_id AND facts->>'persona'=m.persona_id
        AND facts->'grants' ? pinned.needed AND facts->'categories' ? 'public_scene'
        AND (NOT a.is_sender OR expected_roles IS NULL OR
          (facts->'roles' @> roles_json AND facts->'roles' <@ roles_json))
        AND NOT pinned.revoked))
    FOR SHARE OF m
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
      visit.members #> ARRAY[m.space_id, m.principal_id, 'roles'])) ELSE m.roles END
    FROM visit
    JOIN clockgrove.world_memberships AS m
      ON (m.tenant_id, m.world_id, m.timeline_id, m.principal_id, m.membership_id, m.persona_id)
       = (t, w, visit.live_id, visit.principal_id, visit.membership_id, visit.persona_id)
     AND clockgrove.membership_reaches(m.tenant_id, m.world_id, m.space_id, s)
   WHERE clockgrove.membership_in_force(m)
   ORDER BY m.space_id COLLATE "C" LIMIT 1
$$;

-- Whether the caller may act in some room of the place whose partition is named by `s`.
CREATE FUNCTION clockgrove.place_caller(t text, w text, tl text, s text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT clockgrove.runtime_space_caller(t, w, tl, s) OR EXISTS (
    SELECT 1 FROM clockgrove.world_memberships AS m
     WHERE m.tenant_id = t AND m.world_id = w AND m.space_id <> s
       AND m.principal_id = clockgrove.runtime_principal_id() AND clockgrove.membership_in_force(m)
       AND clockgrove.membership_reaches(m.tenant_id, m.world_id, m.space_id, s)
       AND (m.timeline_id = tl
         OR clockgrove.physical_branch_member(t, w, tl, m.space_id, m.principal_id) IS NOT NULL))
$$;
REVOKE ALL ON FUNCTION clockgrove.place_caller(text,text,text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION clockgrove.brought_media_words(t text, w text, tl text, played_event text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT clockgrove.played_media_words(t, w, played.event_id)
    FROM clockgrove.events AS played
    LEFT JOIN LATERAL clockgrove.public_graph_fork_cut(t, w, tl) AS cut ON cut.partition_id = played.partition_id
   WHERE (played.tenant_id, played.world_id, played.timeline_id, played.event_id) = (t, w, tl, played_event)
     AND played.event_type = 'visitor.media' AND played.privacy_class = 'public_scene'
     AND clockgrove.runtime_can_access(t, 'public_scene')
     AND clockgrove.place_caller(t, w, tl, played.space_id)
     AND played.payload ->> 'spaceId' = coalesce((
       WITH RECURSIVE stood(persona_id, sequence, room) AS (
         SELECT m.persona_id, placed.partition_sequence, placed.room
           FROM clockgrove.world_memberships AS m
          CROSS JOIN LATERAL (
            SELECT visit.partition_sequence,
                   CASE WHEN visit.payload ->> 'kind' = 'left' THEN NULL ELSE visit.payload ->> 'spaceId' END AS room
              FROM clockgrove.events AS visit
             WHERE (visit.tenant_id, visit.world_id, visit.partition_id, visit.space_id, visit.principal_id)
                 = (t, w, played.partition_id, played.space_id, m.principal_id)
               AND visit.attribution ->> 'worldMembershipId' = m.membership_id
               AND visit.attribution ->> 'personaId' = m.persona_id
               AND visit.event_type = 'VisitorTransition' AND visit.privacy_class = 'public_scene'
               AND visit.partition_sequence < played.partition_sequence
               AND (visit.timeline_id = tl
                 OR (visit.timeline_id = cut.parent_timeline_id AND visit.partition_sequence <= cut.head_sequence))
             ORDER BY visit.partition_sequence DESC LIMIT 1) AS placed
          WHERE (m.tenant_id, m.world_id, m.timeline_id, m.principal_id)
              = (t, w, coalesce(cut.parent_timeline_id, tl), clockgrove.runtime_principal_id())
            AND clockgrove.membership_reaches(m.tenant_id, m.world_id, m.space_id, played.space_id)
            AND clockgrove.membership_in_force(m)
         UNION ALL
         -- Whoever bears a thing with others goes with it, though another of them led the way: but only
         -- from the room it left, since someone else may use their persona there.
         SELECT stood.persona_id, borne.partition_sequence, borne.room
           FROM stood
          CROSS JOIN LATERAL (
            SELECT lift.partition_sequence, carried.room
              FROM clockgrove.events AS lift
             CROSS JOIN LATERAL (
               SELECT max(field #>> '{1,1}') FILTER (WHERE field ->> 0 = 'fromSpaceId') AS origin,
                      max(field #>> '{1,1}') FILTER (WHERE field ->> 0 = 'spaceId') AS room
                 FROM jsonb_array_elements(lift.payload #> '{kernelEvent,1}') AS member
                CROSS JOIN LATERAL jsonb_array_elements(
                  CASE WHEN member ->> 0 = 'payload' THEN member #> '{1,1}' END) AS field) AS carried
             WHERE (lift.tenant_id, lift.world_id, lift.partition_id, lift.space_id)
                 = (t, w, played.partition_id, played.space_id)
               AND lift.event_type = 'lift.carried' AND lift.privacy_class = 'public_scene'
               AND lift.partition_sequence > stood.sequence
               AND lift.partition_sequence < played.partition_sequence
               AND (lift.timeline_id = tl
                 OR (lift.timeline_id = cut.parent_timeline_id AND lift.partition_sequence <= cut.head_sequence))
               AND carried.origin = stood.room
               AND EXISTS (SELECT FROM jsonb_array_elements(lift.payload #> '{kernelEvent,1}') AS member
                 CROSS JOIN LATERAL jsonb_array_elements(
                   CASE WHEN member ->> 0 = 'payload' THEN member #> '{1,1}' END) AS field
                 CROSS JOIN LATERAL jsonb_array_elements(
                   CASE WHEN field ->> 0 = 'bearers' THEN field #> '{1,1}' END) AS bearer
                 CROSS JOIN LATERAL jsonb_array_elements(bearer -> 1) AS named
                 WHERE named ->> 0 = 'personaId' AND named #>> '{1,1}' = stood.persona_id)
             ORDER BY lift.partition_sequence LIMIT 1) AS borne)
       SELECT stood.room FROM stood ORDER BY stood.sequence DESC LIMIT 1), played.space_id)
$$;

CREATE OR REPLACE FUNCTION clockgrove.deletes_brought_as(t text, w text, tl text, s text, bringer text, claimed boolean)
RETURNS text LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH asked AS MATERIALIZED (
    SELECT coalesce(clockgrove.home_of_space(t, w, s), s) AS home
  ), caller AS MATERIALIZED (
    SELECT place.partition_id, asked.home, m.membership_id, m.persona_id, m.roles
      FROM asked CROSS JOIN clockgrove.timelines AS line
      JOIN clockgrove.timeline_partitions AS place ON place.tenant_id = t AND place.world_id = w
       AND place.timeline_id = tl AND place.space_id = asked.home
      -- By their membership of the very room they ask from: one of another room lends no role here.
      JOIN clockgrove.world_memberships AS m ON m.tenant_id = t AND m.world_id = w AND m.space_id = s
       AND m.timeline_id = coalesce(line.parent_timeline_id, tl)
       AND m.principal_id = clockgrove.runtime_principal_id() AND clockgrove.membership_in_force(m)
     WHERE (line.tenant_id, line.world_id, line.timeline_id) = (t, w, tl)
  )
  SELECT CASE WHEN bringer = clockgrove.runtime_principal_id() THEN 'bringer'
              WHEN claimed OR 'owner' = ANY (caller.roles) THEN 'owner' END
    FROM caller
   WHERE clockgrove.visitor_authorized(t, w, tl, caller.partition_id, caller.home, caller.membership_id,
     caller.persona_id, NULL, NULL, 'runtime:world-observe')
   ORDER BY 1 LIMIT 1
$$;

CREATE OR REPLACE FUNCTION clockgrove.deletable_brought_media(t text, w text, tl text, s text, key text, claimed boolean)
RETURNS TABLE(item text, thing text, sender text, kind text, held boolean, here boolean, elsewhere boolean, deletes_as text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH line AS (
    SELECT l.timeline_id, l.parent_timeline_id, coalesce(clockgrove.home_of_space(t, w, s), s) AS home
      FROM clockgrove.timelines AS l
     WHERE (l.tenant_id, l.world_id, l.timeline_id) = (t, w, tl)
  ), brought AS (
    SELECT e.*, ARRAY(SELECT gone.timeline_id FROM clockgrove.journal_events AS gone
        WHERE gone.tenant_id = t AND gone.world_id = w AND gone.event_type = 'visitor.withdrawn'
          AND gone.payload ->> 'objectId' = e.payload ->> 'objectId') AS withdrawn
      FROM clockgrove.journal_events AS e
     WHERE e.tenant_id = t AND e.world_id = w AND e.event_type = 'visitor.brought'
       AND key IN (e.payload ->> 'objectId', e.payload ->> 'mediaId')
  )
  SELECT b.payload ->> 'mediaId', b.payload ->> 'objectId', b.principal_id, b.payload ->> 'mediaKind',
         clockgrove.brought_media_held(t, w, b.payload ->> 'objectId'),
         b.space_id = line.home AND NOT ARRAY[line.timeline_id, line.parent_timeline_id] && b.withdrawn
           -- A branch holds what its parent held when it was forked.
           AND (b.timeline_id = tl OR b.timeline_id = line.parent_timeline_id AND EXISTS (
             SELECT 1 FROM clockgrove.public_graph_fork_cut(t, w, tl) AS cut
              WHERE cut.partition_id = b.partition_id AND b.partition_sequence <= cut.head_sequence)),
         bool_or((b.space_id, b.timeline_id) <> (line.home, tl) AND NOT b.timeline_id = ANY (b.withdrawn)) OVER (),
         may.deletes_as
    FROM brought AS b CROSS JOIN line
   -- Once its words are erased, whoever began the deletion may still take the thing out.
   CROSS JOIN LATERAL (SELECT coalesce(clockgrove.deletes_brought_as(t, w, tl, s, b.principal_id, claimed),
     CASE WHEN NOT clockgrove.brought_media_held(t, w, b.payload ->> 'objectId')
       THEN clockgrove.begun_deletion_as(t, w, b.payload ->> 'mediaId', b.principal_id) END) AS deletes_as) AS may
   WHERE clockgrove.has_runtime_context(t) AND (may.deletes_as IS NOT NULL OR b.principal_id = clockgrove.runtime_principal_id())
   ORDER BY 6 DESC, 7 DESC LIMIT 1
$$;

CREATE OR REPLACE FUNCTION clockgrove.read_game_writings(t text,w text,tl text,s text,place text)
RETURNS SETOF text LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT input.writing->>'words' FROM clockgrove_birth.kept_worlds k
  CROSS JOIN LATERAL unnest(k.game_writings) WITH ORDINALITY AS input(writing,n)
  WHERE k.tenant_id=t AND k.world_id=w AND input.writing->>'destination'=place
    AND clockgrove.runtime_can_access(t,'public_scene') AND clockgrove.place_caller(t,w,tl,s)
  ORDER BY input.n
$$;

CREATE OR REPLACE FUNCTION clockgrove.review_visitor_speech() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  opts clockgrove.visitor_moderation_settings;
  targets text[];
  flagged boolean;
  said text := NEW.payload->>'text';
BEGIN
  SELECT * INTO opts FROM clockgrove.visitor_moderation_settings
    WHERE tenant_id=NEW.tenant_id AND world_id=NEW.world_id;
  IF NOT FOUND THEN RETURN NEW; END IF;
  -- Words written on a thing are in no event (issue 1932): whoever is there may read them.
  IF NEW.event_type='visitor.written' THEN
    SELECT words INTO said FROM clockgrove.media_writings
      WHERE (tenant_id,world_id,writing_id)=(NEW.tenant_id,NEW.world_id,NEW.payload->>'writingId');
  END IF;
  IF opts.terms IS NULL THEN
    targets := NULL;
  ELSIF NEW.payload->>'kind'='whisper' THEN
    -- A whisper to a character has no recipient principal.
    targets := CASE WHEN NEW.payload ? 'recipientPrincipalId'
      THEN ARRAY[NEW.payload->>'recipientPrincipalId'] ELSE '{}' END;
  ELSE
    -- The visitors in the speaker's room, as the place's state holds them.
    WITH cut AS (
      SELECT * FROM clockgrove.public_graph_fork_cut(NEW.tenant_id,NEW.world_id,NEW.timeline_id)
        WHERE partition_id=NEW.partition_id
    ), here AS (
      SELECT visitor->>0 AS principal_id,visitor->>1 AS membership_id,visitor->>2 AS persona_id
      FROM (SELECT body.row_key::jsonb AS visitor FROM clockgrove.partition_state_rows body
        WHERE body.tenant_id=NEW.tenant_id AND body.timeline_id=NEW.timeline_id
          AND body.partition_id=NEW.partition_id AND body.collection='visitor'
          -- By equality: containment would find a room 'string' in every canonical string.
          AND jsonb_build_array('spaceId',jsonb_build_array('string',NEW.payload->>'spaceId'))
            IN (SELECT jsonb_array_elements(body.value->1))) AS standing
      WHERE visitor->>0<>NEW.principal_id
    ), listeners AS MATERIALIZED (
      SELECT m.principal_id,m.persona_id
      FROM here l JOIN clockgrove.world_memberships m USING (principal_id,membership_id,persona_id)
      LEFT JOIN cut ON true
      LEFT JOIN clockgrove.fork_manifests f ON f.tenant_id=NEW.tenant_id AND f.world_id=NEW.world_id
        AND f.branch_timeline_id=NEW.timeline_id
      CROSS JOIN LATERAL (SELECT f.physical_members->m.space_id->m.principal_id AS facts,
        clockgrove.branch_membership_revoked(NEW.tenant_id,NEW.world_id,NEW.timeline_id,
          m.space_id,m.principal_id) AS revoked) pinned
      WHERE m.tenant_id=NEW.tenant_id AND m.world_id=NEW.world_id
        AND clockgrove.membership_reaches(m.tenant_id,m.world_id,m.space_id,NEW.space_id)
        AND m.timeline_id=coalesce(cut.parent_timeline_id,NEW.timeline_id)
        AND clockgrove.membership_in_force(m) AND m.principal_id NOT LIKE 'system:%'
        AND NOT ('actor'=ANY(m.roles)) AND m.privacy_ceiling->'allowedCategories' ? 'public_scene'
        AND m.grants && ARRAY['runtime:world-observe','runtime:world-command']
        AND (cut.parent_timeline_id IS NULL OR (
          facts->>'membership'=m.membership_id AND facts->>'persona'=m.persona_id
          AND facts->'categories' ? 'public_scene' AND NOT pinned.revoked
          AND (('runtime:world-observe'=ANY(m.grants) AND facts->'grants' ? 'runtime:world-observe')
            OR ('runtime:world-command'=ANY(m.grants) AND facts->'grants' ? 'runtime:world-command'))))
      FOR SHARE OF m
    ), named AS (
      SELECT principal_id FROM listeners
      WHERE EXISTS (
        SELECT FROM unnest(ARRAY[principal_id,persona_id]) AS name
        -- Opaque IDs can contain regular expression punctuation.
        WHERE length(name) BETWEEN 1 AND length(said)
          AND said ~ ('(?i)(^|[^[:alnum:]_])' ||
            regexp_replace(name,'([\\.^$|?*+(){}\[\]])','\\\1','g') || '($|[^[:alnum:]_])'))
    )
    SELECT ARRAY(SELECT principal_id FROM named
      UNION SELECT principal_id FROM listeners WHERE NOT EXISTS (SELECT FROM named)
      ORDER BY principal_id) INTO targets;
  END IF;

  -- Take the counter lock after recipient membership locks, in the same
  -- order as removal. A mute remains effective after recording is disabled.
  IF opts.terms IS NOT NULL THEN
    UPDATE clockgrove.visitor_moderation_settings SET last_id=last_id+1
      WHERE tenant_id=NEW.tenant_id AND world_id=NEW.world_id RETURNING last_id INTO opts.last_id;
  END IF;
  IF EXISTS (SELECT FROM clockgrove.visitor_moderator_actions
    WHERE tenant_id=NEW.tenant_id AND world_id=NEW.world_id AND speaker=NEW.principal_id AND action='mute')
  THEN RAISE EXCEPTION 'visitor speech refused' USING ERRCODE='CG151'; END IF;
  IF opts.terms IS NULL THEN RETURN NEW; END IF;
  SELECT EXISTS (SELECT FROM unnest(opts.terms) term
    -- PostgreSQL's q option quotes the entire remaining pattern, i folds case.
    WHERE said ~ ('(?iq)' || term)) INTO flagged;
  INSERT INTO clockgrove.visitor_reviews
    VALUES(NEW.tenant_id, NEW.world_id, opts.last_id, NEW.event_id, NEW.principal_id, targets, flagged);
  RETURN NEW;
END $$;

-- A name keeps the kind of thing it was first given to.
CREATE OR REPLACE FUNCTION clockgrove.write_world_graph(p_tenant_id text, p_world_id text, p_timeline_id text, p_batch jsonb) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  principal text := clockgrove.runtime_principal_id();
  node jsonb;
  op jsonb;
  source record;
  open_edge text;
  changed integer := 0;
  affected integer;
BEGIN
  FOR node IN SELECT value FROM jsonb_array_elements(coalesce(p_batch->'nodes', '[]'::jsonb)) LOOP
    INSERT INTO clockgrove.graph_nodes
      (tenant_id, world_id, timeline_id, node_id, node_kind, first_event_id, access_class, principal_id)
    SELECT p_tenant_id, p_world_id, p_timeline_id, node->>'nodeId', node->>'kind', event.event_id,
           event.privacy_class, principal
      FROM clockgrove.events AS event
     WHERE event.tenant_id = p_tenant_id AND event.event_id = node->>'eventId'
       AND event.world_id = p_world_id AND event.timeline_id = p_timeline_id
    ON CONFLICT (tenant_id, world_id, timeline_id, node_id) DO NOTHING;
    GET DIAGNOSTICS affected = ROW_COUNT;
    changed := changed + affected;
    IF affected = 0 THEN
      -- The name is another kind of thing's: nothing of this batch may be told of that one.
      -- One the writer cannot see is another kind's too: it writes and reads what is public.
      IF NOT EXISTS (
        SELECT 1 FROM clockgrove.graph_nodes AS kept
         WHERE kept.tenant_id = p_tenant_id AND kept.world_id = p_world_id
           AND kept.timeline_id = p_timeline_id AND kept.node_id = node->>'nodeId'
           AND kept.node_kind = node->>'kind'
      ) THEN
        RAISE EXCEPTION 'a graph node keeps its kind: %', node->>'nodeId' USING ERRCODE = 'CG006';
      END IF;
      UPDATE clockgrove.graph_nodes AS kept SET first_event_id = earlier.event_id
        FROM clockgrove.events AS earlier, clockgrove.events AS named
       WHERE kept.tenant_id = p_tenant_id AND kept.world_id = p_world_id
         AND kept.timeline_id = p_timeline_id AND kept.node_id = node->>'nodeId'
         AND earlier.tenant_id = p_tenant_id AND earlier.event_id = node->>'eventId'
         AND earlier.world_id = p_world_id AND earlier.timeline_id = p_timeline_id
         AND earlier.privacy_class = kept.access_class
         AND named.tenant_id = kept.tenant_id AND named.event_id = kept.first_event_id
         AND earlier.journal_position < named.journal_position;
      GET DIAGNOSTICS affected = ROW_COUNT;
      changed := changed + affected;
    END IF;
  END LOOP;

  FOR op IN SELECT value FROM jsonb_array_elements(coalesce(p_batch->'ops', '[]'::jsonb)) LOOP
    SELECT event.event_id, event.privacy_class, event.recorded_at, event.journal_position INTO source
      FROM clockgrove.events AS event
     WHERE event.tenant_id = p_tenant_id AND event.event_id = op->>'eventId'
       AND event.world_id = p_world_id AND event.timeline_id = p_timeline_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'graph op cites no event of this world: %', op->>'eventId'
        USING ERRCODE = 'CG006';
    END IF;
    IF op->>'op' = 'open' THEN
      IF NOT EXISTS (
        SELECT 1 FROM clockgrove.graph_edges
         WHERE tenant_id = p_tenant_id AND edge_id = op->>'edgeId'
      ) THEN
        INSERT INTO clockgrove.graph_edges
          (tenant_id, world_id, timeline_id, edge_id, edge_type, from_node, to_node, source_event_id,
           valid_from, recorded_from, access_class, principal_id)
        VALUES (p_tenant_id, p_world_id, p_timeline_id, op->>'edgeId', op->>'type', op->>'from',
                op->>'to', source.event_id, (op->>'validFrom')::bigint, source.recorded_at,
                source.privacy_class, principal);
        INSERT INTO clockgrove.graph_evidence
          (tenant_id, world_id, timeline_id, edge_id, event_id, role, access_class, principal_id)
        VALUES (p_tenant_id, p_world_id, p_timeline_id, op->>'edgeId', source.event_id, 'source',
                source.privacy_class, principal);
        changed := changed + 1;
      END IF;
      -- Also when the edge was there: the command path may have opened it before a rebuild opened
      -- the subject's earlier edges, which it closes now.
      IF coalesce((op->>'closes')::boolean, false) THEN
        open_edge := clockgrove.graph_open_edge(
          p_tenant_id, p_world_id, p_timeline_id, op->>'from', op->>'type', source.journal_position
        );
        IF open_edge IS NOT NULL THEN
          UPDATE clockgrove.graph_edges
             SET valid_to = (op->>'validFrom')::bigint, recorded_to = source.recorded_at,
                 ended_by_event_id = source.event_id, superseded_by = op->>'edgeId'
           WHERE tenant_id = p_tenant_id AND edge_id = open_edge;
          INSERT INTO clockgrove.graph_evidence
            (tenant_id, world_id, timeline_id, edge_id, event_id, role, access_class, principal_id)
          VALUES (p_tenant_id, p_world_id, p_timeline_id, open_edge, source.event_id, 'ended',
                  source.privacy_class, principal);
          changed := changed + 1;
        END IF;
      END IF;
    ELSIF op->>'op' = 'end' THEN
      CONTINUE WHEN EXISTS (
        SELECT 1 FROM clockgrove.graph_evidence AS evidence
          JOIN clockgrove.graph_edges AS edge USING (tenant_id, edge_id)
         WHERE evidence.tenant_id = p_tenant_id AND evidence.event_id = source.event_id
           AND evidence.role = 'ended' AND edge.from_node = op->>'from' AND edge.edge_type = op->>'type'
      );
      open_edge := clockgrove.graph_open_edge(
        p_tenant_id, p_world_id, p_timeline_id, op->>'from', op->>'type', source.journal_position
      );
      IF open_edge IS NOT NULL THEN
        UPDATE clockgrove.graph_edges
           SET valid_to = (op->>'at')::bigint, recorded_to = source.recorded_at,
               ended_by_event_id = source.event_id
         WHERE tenant_id = p_tenant_id AND edge_id = open_edge;
        INSERT INTO clockgrove.graph_evidence
          (tenant_id, world_id, timeline_id, edge_id, event_id, role, access_class, principal_id)
        VALUES (p_tenant_id, p_world_id, p_timeline_id, open_edge, source.event_id, 'ended',
                source.privacy_class, principal);
        changed := changed + 1;
      END IF;
    ELSE
      RAISE EXCEPTION 'unknown graph op %', op->>'op' USING ERRCODE = 'CG006';
    END IF;
  END LOOP;
  RETURN changed;
END;
$$;
