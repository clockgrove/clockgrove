-- Owner observations survive undo, but expire with their source. No player or game text.
CREATE TABLE clockgrove_birth.owner_events (
  tenant_id text NOT NULL,
  town text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  position bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('started','won','ended','idle')),
  at_ms bigint NOT NULL,
  until_ms bigint,
  FOREIGN KEY (tenant_id,world_id) REFERENCES clockgrove_birth.kept_worlds ON DELETE CASCADE
);
ALTER TABLE clockgrove_birth.owner_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove_birth.owner_events FORCE ROW LEVEL SECURITY;
CREATE INDEX owner_events_feed ON clockgrove_birth.owner_events (tenant_id,town,kind,position);
CREATE INDEX owner_events_idle ON clockgrove_birth.owner_events (tenant_id,town,at_ms,position) WHERE kind='idle';
CREATE INDEX owner_events_child ON clockgrove_birth.owner_events (tenant_id,world_id);
CREATE UNIQUE INDEX owner_events_active ON clockgrove_birth.owner_events (tenant_id,world_id)
  WHERE kind='idle' AND until_ms IS NULL;

-- A position must never become visible behind a checkpoint. Lock before assigning
-- positions and before sampling the head, including the wall clock for idle periods.
CREATE FUNCTION clockgrove.record_owner_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  t text := NEW.tenant_id;
  w text := NEW.world_id;
  parent text;
  line text;
  observed timestamptz;
  stamp bigint;
  event_kind text := TG_ARGV[0];
BEGIN
  SELECT k.town_world_id,l.timeline_id,b.created_at INTO parent,line,observed
    FROM clockgrove_birth.kept_worlds k
    JOIN clockgrove.worlds b USING (tenant_id,world_id)
    JOIN clockgrove.timelines l USING (tenant_id,world_id)
    WHERE k.tenant_id=t AND k.world_id=w AND l.kind='live' AND l.state='active'
      AND (NOT k.surrendered OR event_kind='close');
  IF parent IS NULL THEN RETURN NULL; END IF;
  IF TG_TABLE_NAME <> 'kept_worlds' THEN
    IF NEW.timeline_id IS DISTINCT FROM line THEN RETURN NULL; END IF;
  END IF;
  IF TG_TABLE_NAME='journal_events' THEN
    observed := NEW.recorded_at;
    event_kind := CASE WHEN EXISTS (
      SELECT FROM jsonb_array_elements(NEW.payload#>'{fact,players}') p
      WHERE p->>'principalId'<>'game-character' AND p->>'result'='win'
    ) THEN 'won' ELSE 'ended' END;
  ELSIF TG_TABLE_NAME='authority_decisions' THEN
    observed := NEW.decided_at;
  ELSIF event_kind='join' THEN
    event_kind := 'idle';
    observed := NEW.committed_at;
  ELSIF TG_TABLE_NAME='member_feed_cursors' THEN
    IF NOT EXISTS (SELECT FROM clockgrove.world_memberships m
      WHERE m.tenant_id=t AND m.world_id=w AND m.timeline_id=line AND m.principal_id=NEW.principal_id
        AND 'runtime:world-command'=ANY(m.grants) AND NOT ('actor'=ANY(m.roles))
        AND clockgrove.membership_in_force(m)) THEN RETURN NULL; END IF;
    observed := NEW.guest_seen_at;
  ELSIF event_kind='close' THEN
    observed := clock_timestamp();
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array(t,parent)::text,2791));
  stamp := floor(extract(epoch FROM observed)*1000);
  IF event_kind IN ('idle','close') THEN
    UPDATE clockgrove_birth.owner_events e SET until_ms=stamp
      WHERE e.tenant_id=t AND e.world_id=w AND e.kind='idle' AND e.until_ms IS NULL
        AND (e.at_ms<stamp OR event_kind='close');
    IF NOT FOUND OR event_kind='close' THEN RETURN NULL; END IF;
  END IF;
  INSERT INTO clockgrove_birth.owner_events(tenant_id,town,world_id,timeline_id,kind,at_ms)
    VALUES(t,parent,w,line,event_kind,stamp);
  IF event_kind='started' THEN
    INSERT INTO clockgrove_birth.owner_events(tenant_id,town,world_id,timeline_id,kind,at_ms)
      VALUES(t,parent,w,line,'idle',stamp);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.record_owner_event() FROM PUBLIC;
CREATE TRIGGER owner_start AFTER UPDATE OF town_world_id ON clockgrove_birth.kept_worlds
  FOR EACH ROW WHEN (OLD.town_world_id IS NULL AND NEW.town_world_id IS NOT NULL)
  EXECUTE FUNCTION clockgrove.record_owner_event('started');
CREATE TRIGGER owner_close AFTER UPDATE OF surrendered ON clockgrove_birth.kept_worlds
  FOR EACH ROW WHEN (NEW.surrendered AND NOT OLD.surrendered)
  EXECUTE FUNCTION clockgrove.record_owner_event('close');
CREATE TRIGGER owner_ending AFTER INSERT ON clockgrove.journal_events
  FOR EACH ROW WHEN (NEW.event_type='visitor.commons' AND NEW.payload#>>'{fact,action}'='game-ended')
  EXECUTE FUNCTION clockgrove.record_owner_event('ending');
CREATE TRIGGER owner_join AFTER INSERT OR UPDATE OF committed_at ON clockgrove.world_memberships
  FOR EACH ROW WHEN ('runtime:world-command'=ANY(NEW.grants) AND NOT ('actor'=ANY(NEW.roles))
    AND NEW.revoked_at IS NULL AND NEW.banned_at IS NULL AND NEW.committed_at<=statement_timestamp())
  EXECUTE FUNCTION clockgrove.record_owner_event('join');
CREATE TRIGGER owner_visit AFTER INSERT OR UPDATE OF guest_seen_at ON clockgrove.member_feed_cursors
  FOR EACH ROW WHEN (NEW.guest_seen_at IS NOT NULL)
  EXECUTE FUNCTION clockgrove.record_owner_event('idle');
CREATE TRIGGER owner_act AFTER INSERT ON clockgrove.authority_decisions
  FOR EACH ROW WHEN (NEW.outcome='allow' AND NEW.inputs->>'principalId' NOT LIKE 'system:%'
    AND NOT (NEW.inputs->'roles' ? 'actor'))
  EXECUTE FUNCTION clockgrove.record_owner_event('idle');

CREATE FUNCTION clockgrove.owner_event_page(t text, parent text, tl text, place text,
  requested text, delay_ms bigint, after_ms bigint, after_position bigint, page_size integer)
RETURNS TABLE(child text, line text, happened bigint, seq bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  cutoff bigint;
BEGIN
  IF clockgrove.runtime_can_access(t,'operator_evidence') IS NOT TRUE OR NOT EXISTS (
    SELECT FROM clockgrove.world_memberships m
    JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
    WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id)=(t,parent,tl,place)
      AND l.kind='live' AND l.state='active'
      AND m.principal_id=clockgrove.runtime_principal_id() AND clockgrove.membership_in_force(m)
      AND 'owner'=ANY(m.roles) AND NOT ('actor'=ANY(m.roles))
      AND 'runtime:world-inspect'=ANY(m.grants) AND m.privacy_ceiling->'allowedCategories' ? 'operator_evidence'
  ) THEN RAISE EXCEPTION 'town owner required'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array(t,parent)::text,2791));
  cutoff := floor(extract(epoch FROM clock_timestamp())*1000);
  IF after_position IS NULL THEN
    RETURN QUERY SELECT NULL::text,NULL::text,cutoff,coalesce(max(e.position),0)
      FROM clockgrove_birth.owner_events e WHERE e.tenant_id=t AND e.town=parent AND e.kind=requested;
  ELSIF requested='idle' AND delay_ms>0 THEN
    RETURN QUERY SELECT e.world_id,e.timeline_id,e.at_ms+delay_ms,e.position
      FROM clockgrove_birth.owner_events e
      WHERE e.tenant_id=t AND e.town=parent AND e.kind='idle'
        AND (e.at_ms,e.position)>(after_ms-delay_ms,after_position)
        AND e.at_ms<=cutoff-delay_ms AND (e.until_ms IS NULL OR e.until_ms-e.at_ms>=delay_ms)
      ORDER BY e.at_ms,e.position LIMIT least(greatest(page_size,0),101);
  ELSIF requested IN ('won','ended','started') THEN
    RETURN QUERY SELECT e.world_id,e.timeline_id,e.at_ms,e.position
      FROM clockgrove_birth.owner_events e
      WHERE e.tenant_id=t AND e.town=parent AND e.kind=requested AND e.position>after_position
      ORDER BY e.position LIMIT least(greatest(page_size,0),101);
  END IF;
END $$;
REVOKE ALL ON FUNCTION clockgrove.owner_event_page(text,text,text,text,text,bigint,bigint,bigint,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.owner_event_page(text,text,text,text,text,bigint,bigint,bigint,integer) TO clockgrove_runtime;

-- Subscriptions start live, including idle deadlines still ahead for existing worlds.
INSERT INTO clockgrove_birth.owner_events(tenant_id,town,world_id,timeline_id,kind,at_ms)
  SELECT k.tenant_id,k.town_world_id,k.world_id,l.timeline_id,'idle',
      floor(extract(epoch FROM greatest(w.created_at, (
        SELECT max(greatest(m.committed_at,c.guest_seen_at))
          FROM clockgrove.world_memberships m
          LEFT JOIN clockgrove.member_feed_cursors c USING (tenant_id,world_id,timeline_id,principal_id)
         WHERE m.tenant_id=k.tenant_id AND m.world_id=k.world_id AND m.timeline_id=l.timeline_id
           AND clockgrove.membership_in_force(m) AND 'runtime:world-command'=ANY(m.grants) AND NOT ('actor'=ANY(m.roles))
      ), (
        SELECT max(d.decided_at) FROM clockgrove.authority_decisions d
         WHERE d.tenant_id=k.tenant_id AND d.world_id=k.world_id AND d.timeline_id=l.timeline_id
           AND d.outcome='allow' AND d.inputs->>'principalId' NOT LIKE 'system:%'
           AND NOT (d.inputs->'roles' ? 'actor')
      )))*1000)::bigint
    FROM clockgrove_birth.kept_worlds k
    JOIN clockgrove.worlds w USING (tenant_id,world_id)
    JOIN clockgrove.timelines l USING (tenant_id,world_id)
    WHERE k.town_world_id IS NOT NULL AND NOT k.surrendered AND w.lifecycle_status='ready'
      AND l.kind='live' AND l.state='active';
