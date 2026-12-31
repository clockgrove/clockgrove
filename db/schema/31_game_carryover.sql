-- One publication per ending. Receiving worlds own their copies independently.
CREATE TABLE clockgrove.game_writings (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  event_id text NOT NULL,
  principal_id text NOT NULL,
  town text NOT NULL,
  pack_hash text NOT NULL,
  game text NOT NULL,
  ending text NOT NULL,
  destination text NOT NULL,
  words text NOT NULL CHECK (char_length(words) BETWEEN 1 AND 280),
  ordinal bigint GENERATED ALWAYS AS IDENTITY,
  recent boolean NOT NULL DEFAULT true,
  operation_id text CHECK (char_length(operation_id) = 64),
  PRIMARY KEY (tenant_id, event_id),
  FOREIGN KEY (tenant_id, event_id) REFERENCES clockgrove.journal_events
);
ALTER TABLE clockgrove.game_writings ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.game_writings FORCE ROW LEVEL SECURITY;
CREATE INDEX game_writings_recent ON clockgrove.game_writings
  (tenant_id, town, pack_hash, game, ending, ordinal DESC) WHERE recent;
CREATE INDEX game_writings_source ON clockgrove.game_writings (tenant_id, world_id);
CREATE UNIQUE INDEX game_writings_operation ON clockgrove.game_writings
  (tenant_id, world_id, principal_id, operation_id) WHERE operation_id IS NOT NULL;
CREATE INDEX game_offers ON clockgrove.journal_events (tenant_id, world_id, timeline_id, (payload #>> '{fact,gameId}'))
  WHERE event_type='visitor.commons' AND payload #>> '{fact,action}'='game-ended'
    AND payload #>> '{fact,carryover,kind}'='writing';

CREATE FUNCTION clockgrove.leave_game_writing(t text,w text,tl text,s text,instance text,said text,op text DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  person text := clockgrove.runtime_principal_id();
  source text;
  build text;
  ending_event text;
  fact jsonb;
  membership text;
  persona text;
  opts clockgrove.visitor_moderation_settings;
BEGIN
  IF clockgrove.runtime_can_access(t,'public_scene') IS NOT TRUE OR btrim(said)='' OR said IS NULL
    OR EXISTS (SELECT FROM clockgrove.world_mode(t,w,tl,s) WHERE mode IN ('read_only','paused'))
    THEN RETURN false; END IF;
  SELECT k.town_world_id,b.content_hash,e.event_id,e.payload->'fact',m.membership_id,m.persona_id
    INTO source,build,ending_event,fact,membership,persona
    FROM clockgrove.events e
    JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
    JOIN clockgrove_birth.world_birth_states b USING (tenant_id,world_id,timeline_id)
    JOIN clockgrove_birth.kept_worlds k USING (tenant_id,world_id)
    JOIN clockgrove.world_memberships m USING (tenant_id,world_id,timeline_id)
    WHERE (e.tenant_id,e.world_id,e.timeline_id)=(t,w,tl) AND l.kind='live' AND l.state='active'
      AND k.town_world_id IS NOT NULL AND NOT k.expiring
      AND m.principal_id=person AND m.space_id=s AND clockgrove.membership_in_force(m)
      AND 'runtime:world-command'=ANY(m.grants)
      AND NOT (m.roles && ARRAY['actor','world-watcher','world-overseer'])
      AND e.event_type='visitor.commons' AND e.payload #>> '{fact,action}'='game-ended'
      AND e.payload #>> '{fact,gameId}'=instance AND e.payload #>> '{fact,carryover,kind}'='writing'
    FOR SHARE OF m,k;
  IF NOT FOUND OR char_length(said) > (fact #>> '{carryover,maxLength}')::integer
    OR (fact->'players' @> jsonb_build_array(jsonb_build_object(
      'principalId',person,'worldMembershipId',membership,'personaId',persona))) IS NOT TRUE
    THEN RETURN false; END IF;

  -- As in review_visitor_speech, serialize the review cursor and honour a mute even when
  -- recording is off. Nobody in the source room is a recipient.
  SELECT * INTO opts FROM clockgrove.visitor_moderation_settings
    WHERE tenant_id=t AND world_id=w FOR UPDATE;
  IF EXISTS (SELECT FROM clockgrove.visitor_moderator_actions
    WHERE tenant_id=t AND world_id=w AND speaker=person AND action='mute')
    THEN RETURN false; END IF;

  -- Assign publication order under the collection lock so concurrent games cannot exceed keep.
  PERFORM pg_advisory_xact_lock(hashtextextended(
    jsonb_build_array(t,source,build,fact->>'game',fact->>'ending')::text,2209));
  INSERT INTO clockgrove.game_writings
    (tenant_id,world_id,event_id,principal_id,town,pack_hash,game,ending,destination,words,operation_id)
    VALUES (t,w,ending_event,person,source,build,fact->>'game',fact->>'ending',fact #>> '{carryover,space}',said,op)
    ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN
    -- A lost answer may be recovered only by the original publication. Never review it twice.
    RETURN op IS NOT NULL AND EXISTS (SELECT FROM clockgrove.game_writings g
      WHERE (g.tenant_id,g.world_id,g.event_id,g.principal_id,g.operation_id,g.words)
        = (t,w,ending_event,person,op,said));
  END IF;
  -- A writing of an ending since taken back stays until the world is ended again: then it gives its place to this one.
  UPDATE clockgrove.game_writings g SET recent=false WHERE (g.tenant_id,g.world_id)=(t,w) AND g.recent
    AND NOT EXISTS (SELECT FROM clockgrove.events e WHERE (e.tenant_id,e.event_id)=(t,g.event_id));
  UPDATE clockgrove.game_writings SET recent=false WHERE tenant_id=t AND event_id IN (
    SELECT event_id FROM clockgrove.game_writings
      WHERE recent AND (tenant_id,town,pack_hash,game,ending)=(t,source,build,fact->>'game',fact->>'ending')
      ORDER BY ordinal DESC OFFSET (fact #>> '{carryover,keep}')::integer
  );
  IF opts.terms IS NOT NULL THEN
    UPDATE clockgrove.visitor_moderation_settings SET last_id=last_id+1
      WHERE tenant_id=t AND world_id=w RETURNING last_id INTO opts.last_id;
    INSERT INTO clockgrove.visitor_reviews VALUES (t,w,opts.last_id,ending_event,person,'{}',
      EXISTS (SELECT FROM unnest(opts.terms) term WHERE said ~ ('(?iq)' || term)));
  END IF;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION clockgrove.leave_game_writing(text,text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.leave_game_writing(text,text,text,text,text,text,text) TO clockgrove_runtime;

-- open_world sets the town once, in the birth transaction. A retry never selects again.
ALTER TABLE clockgrove_birth.kept_worlds ADD COLUMN game_writings jsonb[] NOT NULL DEFAULT '{}';
CREATE FUNCTION clockgrove.freeze_game_writings() RETURNS trigger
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
REVOKE ALL ON FUNCTION clockgrove.freeze_game_writings() FROM PUBLIC;
CREATE TRIGGER game_writings_at_birth BEFORE UPDATE OF town_world_id ON clockgrove_birth.kept_worlds
  FOR EACH ROW WHEN (OLD.town_world_id IS NULL AND NEW.town_world_id IS NOT NULL)
  EXECUTE FUNCTION clockgrove.freeze_game_writings();

CREATE FUNCTION clockgrove.read_game_writings(t text,w text,tl text,s text,place text)
RETURNS SETOF text LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT input.writing->>'words' FROM clockgrove_birth.kept_worlds k
  CROSS JOIN LATERAL unnest(k.game_writings) WITH ORDINALITY AS input(writing,n)
  WHERE k.tenant_id=t AND k.world_id=w AND input.writing->>'destination'=place
    AND clockgrove.runtime_can_access(t,'public_scene') AND clockgrove.place_caller(t,w,tl,s)
    AND NOT EXISTS (SELECT FROM clockgrove.my_player_mutes(t,w) WHERE muted_id=input.writing->>'writer')
  ORDER BY input.n
$$;
REVOKE ALL ON FUNCTION clockgrove.read_game_writings(text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.read_game_writings(text,text,text,text,text) TO clockgrove_runtime;

-- Only the ending player's unspent offers. Never return another writer or the writing.
CREATE FUNCTION clockgrove.game_writing_offers(t text,w text,tl text,s text)
RETURNS SETOF text LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT e.payload #>> '{fact,gameId}'
  FROM clockgrove.events e
  JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
  JOIN clockgrove_birth.kept_worlds k USING (tenant_id,world_id)
  CROSS JOIN (
    SELECT m.principal_id,m.membership_id,m.persona_id
    FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id)=(t,w,tl,s)
      AND m.principal_id=clockgrove.runtime_principal_id() AND clockgrove.membership_in_force(m)
      AND 'runtime:world-command'=ANY(m.grants)
      AND NOT (m.roles && ARRAY['actor','world-watcher','world-overseer'])
  ) player
  WHERE (e.tenant_id,e.world_id,e.timeline_id)=(t,w,tl) AND l.kind='live' AND l.state='active'
    AND k.town_world_id IS NOT NULL AND NOT k.expiring
    AND clockgrove.runtime_can_access(t,'public_scene')
    AND e.event_type='visitor.commons' AND e.payload #>> '{fact,action}'='game-ended'
    AND e.payload #>> '{fact,carryover,kind}'='writing'
    AND e.payload #> '{fact,players}' @> jsonb_build_array(jsonb_build_object(
      'principalId',player.principal_id,'worldMembershipId',player.membership_id,'personaId',player.persona_id))
    AND NOT EXISTS (SELECT FROM clockgrove.game_writings g WHERE g.tenant_id=t AND g.event_id=e.event_id)
    AND NOT EXISTS (SELECT FROM clockgrove.world_mode(t,w,tl,s) WHERE mode IN ('read_only','paused'))
    AND NOT EXISTS (SELECT FROM clockgrove.visitor_moderator_actions a
      WHERE a.tenant_id=t AND a.world_id=w AND a.speaker=player.principal_id AND a.action='mute')
  ORDER BY e.partition_sequence
$$;
REVOKE ALL ON FUNCTION clockgrove.game_writing_offers(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.game_writing_offers(text,text,text,text) TO clockgrove_runtime;
