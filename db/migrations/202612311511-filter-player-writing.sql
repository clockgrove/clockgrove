CREATE OR REPLACE FUNCTION clockgrove.played_media_words(t text, w text, played_event text, listener text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT coalesce((
      SELECT string_agg('Written on it: “' || mark.words || E'”\n', '' ORDER BY wrote.partition_sequence)
        FROM clockgrove.journal_events AS wrote
        JOIN clockgrove.media_writings AS mark
          ON (mark.tenant_id, mark.world_id, mark.writing_id) = (t, w, wrote.payload ->> 'writingId')
       WHERE wrote.tenant_id = t AND wrote.world_id = w AND wrote.event_type = 'visitor.written'
         AND NOT EXISTS (SELECT FROM clockgrove.player_mutes AS mute
           WHERE (mute.tenant_id, mute.world_id, mute.principal_id, mute.muted_id) = (t, w, listener, mark.principal_id))
         AND wrote.payload ->> 'objectId' = played.payload ->> 'objectId'
         AND wrote.partition_id = played.partition_id AND wrote.partition_sequence < played.partition_sequence
         AND (wrote.timeline_id = played.timeline_id OR EXISTS (
           SELECT 1 FROM clockgrove.public_graph_fork_cut(t, w, played.timeline_id) AS cut
            WHERE cut.partition_id = wrote.partition_id AND cut.parent_timeline_id = wrote.timeline_id
              AND wrote.partition_sequence <= cut.head_sequence))), '') ||
      CASE WHEN kept.words IS NOT NULL AND EXISTS (SELECT FROM clockgrove.player_mutes AS mute
        WHERE (mute.tenant_id, mute.world_id, mute.principal_id, mute.muted_id) = (t, w, listener, kept.principal_id))
      THEN '' ELSE kept.words END
    FROM clockgrove.journal_events AS played
    JOIN clockgrove.media_items AS kept
      ON (kept.tenant_id, kept.world_id, kept.item_id) = (t, w, played.payload ->> 'mediaId')
   WHERE played.tenant_id = t AND played.world_id = w AND played.event_id = played_event
     AND NOT EXISTS (SELECT 1 FROM clockgrove.media_gone AS gone
       WHERE (gone.tenant_id, gone.world_id, gone.item_id) = (t, w, kept.item_id))
$$;
REVOKE ALL ON FUNCTION clockgrove.played_media_words(text,text,text,text) FROM PUBLIC;

-- A resident's recollection is independent of the visitor who asked them.
CREATE OR REPLACE FUNCTION clockgrove.played_media_words(t text, w text, played_event text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT clockgrove.played_media_words(t, w, played_event, NULL)
$$;

CREATE OR REPLACE FUNCTION clockgrove.brought_media_words(t text, w text, tl text, played_event text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT clockgrove.played_media_words(t, w, played.event_id, clockgrove.runtime_principal_id())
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

CREATE OR REPLACE FUNCTION clockgrove.freeze_game_writings() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  NEW.game_writings := ARRAY(
    SELECT jsonb_build_object('destination',g.destination,'words',g.words,'writer',g.principal_id)
    FROM clockgrove.game_writings g
    JOIN clockgrove_birth.world_birth_states b ON b.tenant_id=g.tenant_id AND b.content_hash=g.pack_hash
    WHERE g.tenant_id=NEW.tenant_id AND g.town=NEW.town_world_id AND b.world_id=NEW.world_id AND g.recent
    ORDER BY g.ordinal
  );
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION clockgrove.read_game_writings(t text,w text,tl text,s text,place text)
RETURNS SETOF text LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT input.writing->>'words' FROM clockgrove_birth.kept_worlds k
  CROSS JOIN LATERAL unnest(k.game_writings) WITH ORDINALITY AS input(writing,n)
  WHERE k.tenant_id=t AND k.world_id=w AND input.writing->>'destination'=place
    AND clockgrove.runtime_can_access(t,'public_scene') AND clockgrove.place_caller(t,w,tl,s)
    AND NOT EXISTS (SELECT FROM clockgrove.my_player_mutes(t,w) WHERE muted_id=input.writing->>'writer')
  ORDER BY input.n
$$;

CREATE OR REPLACE FUNCTION clockgrove.media_file_opens(t text, w text, item text, current_notice text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT EXISTS (
    SELECT FROM clockgrove.media_items AS kept
     WHERE (kept.tenant_id, kept.world_id, kept.item_id, kept.state) = (t, w, item, 'kept')
       AND NOT EXISTS (SELECT FROM clockgrove.player_mutes AS mute
         WHERE (mute.tenant_id, mute.world_id, mute.principal_id, mute.muted_id) =
           (t, w, clockgrove.runtime_principal_id(), kept.principal_id))
       AND (kept.principal_id = clockgrove.runtime_principal_id() OR EXISTS (
         SELECT FROM clockgrove.media_consents AS yes
          WHERE (yes.tenant_id, yes.world_id, yes.principal_id) = (t, w, kept.principal_id)
            AND yes.finders_open AND yes.notice = current_notice))
       AND NOT EXISTS (SELECT FROM clockgrove.media_gone AS gone
         WHERE (gone.tenant_id, gone.world_id, gone.item_id) = (t, w, item)))
  WHERE clockgrove.has_runtime_context(t)
$$;
