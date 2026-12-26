-- What the world keeps of a media desk item (issue 1926): the desk's random id, its kind and its
-- checked words, for the sender only. Never the file: the desk keeps that in the owner's bucket.
-- `state` is `kept` (the desk keeps the file), `words` (the desk erased the file, the words stay) or
-- `erased` (a marker with no words, so the item's receipt is never accepted again).
CREATE TABLE clockgrove.media_desk_items (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  item_id text NOT NULL
    CHECK (item_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  principal_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('photo', 'sound')),
  state text NOT NULL CHECK (state IN ('kept', 'words', 'erased')),
  words text CHECK (char_length(words) BETWEEN 1 AND 65536),
  recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  CHECK ((state = 'erased') = (words IS NULL)),
  PRIMARY KEY (tenant_id, world_id, item_id),
  FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove.worlds(tenant_id, world_id) ON DELETE CASCADE
);
ALTER TABLE clockgrove.media_desk_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.media_desk_items FORCE ROW LEVEL SECURITY;
CREATE POLICY media_desk_item_sender ON clockgrove.media_desk_items
  USING (clockgrove.has_runtime_context(tenant_id) AND principal_id = clockgrove.runtime_principal_id())
  WITH CHECK (clockgrove.has_runtime_context(tenant_id) AND principal_id = clockgrove.runtime_principal_id());
GRANT SELECT, INSERT, DELETE ON clockgrove.media_desk_items TO clockgrove_runtime;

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

-- The words of the brought photo or recording a visitor.media event showed (issue 1930), for a caller
-- in that event's space who may read public scenes and stood in the room where it was played: the
-- room of the caller's own latest transition, or where what they bore with others took them since, before the play (a branch inherits its parent's up to
-- the fork), else the space's own room, as the feed places a caller who never joined, or who left. The table's
-- policy shows a row only to its sender, but everyone who perceives the thing learns its words.
-- What players wrote on it by then comes first (issue 1932). NULL once they were erased.
CREATE FUNCTION clockgrove.brought_media_words(t text, w text, tl text, played_event text) RETURNS text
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
REVOKE ALL ON FUNCTION clockgrove.brought_media_words(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.brought_media_words(text,text,text,text) TO clockgrove_runtime;
