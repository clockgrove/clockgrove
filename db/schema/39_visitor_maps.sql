-- Earlier observations are private projection data. They never restore a visitor
-- body or give a new line of play the old line's movement knowledge.
CREATE TABLE clockgrove.earlier_places (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  space_id text NOT NULL,
  principal_id text NOT NULL,
  persona_id text NOT NULL,
  membership_id text,
  room text NOT NULL,
  position bigint GENERATED ALWAYS AS IDENTITY,
  observation jsonb NOT NULL,
  taken jsonb NOT NULL,
  restart_case text,
  PRIMARY KEY (tenant_id,world_id,space_id,principal_id,persona_id,room),
  FOREIGN KEY (tenant_id,world_id) REFERENCES clockgrove.worlds ON DELETE CASCADE
);
ALTER TABLE clockgrove.earlier_places ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.earlier_places FORCE ROW LEVEL SECURITY;
CREATE INDEX earlier_places_restart ON clockgrove.earlier_places (tenant_id,restart_case)
  WHERE restart_case IS NOT NULL;

-- Preserve canonical place nodes in first-entry order, along with only the
-- crossings from that room. The live body may already lack some earlier rooms.
CREATE FUNCTION clockgrove.keep_places(t text,w text,tl text,p text) RETURNS void
LANGUAGE sql SET search_path TO pg_catalog AS $$
  INSERT INTO clockgrove.earlier_places
    (tenant_id,world_id,space_id,principal_id,membership_id,persona_id,room,observation,taken)
  WITH bodies AS (
    SELECT h.space_id,b.row_key,
      (SELECT jsonb_object_agg(field->>0,field->1->1) FROM jsonb_array_elements(b.value->1) field
        WHERE field->>0 IN ('places','crossings')) AS views
    FROM clockgrove.timeline_partitions h
    JOIN clockgrove.partition_state_rows b USING (tenant_id,timeline_id,partition_id)
    WHERE (h.tenant_id,h.world_id,h.timeline_id,h.partition_id)=(t,w,tl,p) AND b.collection='visitor'
  )
  SELECT t,w,b.space_id,b.row_key::jsonb->>0,b.row_key::jsonb->>1,b.row_key::jsonb->>2,
    id.room,place.node,coalesce(routes.taken,'[]')
  FROM bodies b
  CROSS JOIN LATERAL jsonb_array_elements(b.views->'places') WITH ORDINALITY AS place(node,n)
  CROSS JOIN LATERAL (
    SELECT field->1->>1 AS room FROM jsonb_array_elements(place.node->1) field
    WHERE field->>0='spaceId'
  ) id
  LEFT JOIN LATERAL (
    SELECT field->1->>1 AS origin,jsonb_agg(crossing.value) AS taken
    FROM jsonb_array_elements(b.views->'crossings') crossing
    CROSS JOIN LATERAL jsonb_array_elements(crossing.value->1) field
    WHERE field->>0='fromSpaceId' GROUP BY field->1->>1
  ) routes ON routes.origin=id.room
  ORDER BY b.row_key,place.n
  ON CONFLICT (tenant_id,world_id,space_id,principal_id,persona_id,room) DO UPDATE
    SET observation=excluded.observation,taken=excluded.taken,membership_id=excluded.membership_id
$$;

-- take_back records each affected stretch while its live rows are still locked.
CREATE FUNCTION clockgrove.keep_undone_places() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  -- Earlier places belong to the live world only.
  IF EXISTS (SELECT FROM clockgrove.undo_lines u WHERE (u.tenant_id,u.timeline_id) =
      (NEW.tenant_id,NEW.timeline_id) AND NOT u.branch) THEN
    PERFORM clockgrove.keep_places(NEW.tenant_id,NEW.world_id,NEW.timeline_id,NEW.partition_id);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER keep_undone_places AFTER INSERT ON clockgrove.taken_back
  FOR EACH ROW EXECUTE FUNCTION clockgrove.keep_undone_places();

-- Only the confirmed restart ballot and its matching birth receipt (34_world_lifecycle)
-- can transfer the map. A give-up or a separate start has neither pair.
CREATE FUNCTION clockgrove.keep_restarted_places() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  ticket text := OLD.proposal #>> ARRAY['tickets',OLD.person_id];
BEGIN
  PERFORM clockgrove.keep_places(h.tenant_id,h.world_id,h.timeline_id,h.partition_id)
    FROM clockgrove.timeline_partitions h JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
    WHERE (h.tenant_id,h.world_id)=(OLD.tenant_id,OLD.world_id) AND l.kind='live' AND l.state='active';
  UPDATE clockgrove.earlier_places SET restart_case='world-restart:' ||
    encode(sha256(convert_to(jsonb_build_array(OLD.world_id,ticket)::text,'UTF8')), 'hex')
    WHERE (tenant_id,world_id)=(OLD.tenant_id,OLD.world_id);
  RETURN NEW;
END $$;
CREATE TRIGGER keep_restarted_places AFTER UPDATE OF surrendered ON clockgrove_birth.kept_worlds
  FOR EACH ROW WHEN (NEW.surrendered AND NOT OLD.surrendered AND OLD.proposal->>'action'='restart')
  EXECUTE FUNCTION clockgrove.keep_restarted_places();

CREATE FUNCTION clockgrove.receive_earlier_places() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  -- Admission derives both the membership and the public id from the new world, so give the
  -- rooms the public id their player gets there. Of two ids one player had, the latest view stays.
  UPDATE clockgrove.earlier_places e SET world_id=NEW.world_id,membership_id=NULL,restart_case=NULL,
    persona_id=clockgrove.world_player_persona(e.tenant_id,NEW.world_id,e.principal_id,e.principal_id LIKE 'guest:%')
    WHERE (e.tenant_id,e.restart_case)=(NEW.tenant_id,NEW.case_id)
      AND NOT EXISTS (SELECT FROM clockgrove.earlier_places later
        WHERE (later.tenant_id,later.restart_case,later.space_id,later.principal_id,later.room)=
          (e.tenant_id,e.restart_case,e.space_id,e.principal_id,e.room) AND later.position>e.position);
  RETURN NEW;
END $$;
CREATE TRIGGER receive_earlier_places AFTER INSERT ON clockgrove_birth.provisioning_cases
  FOR EACH ROW WHEN (NEW.case_id LIKE 'world-restart:%' AND NEW.world_id IS NOT NULL)
  EXECUTE FUNCTION clockgrove.receive_earlier_places();

CREATE FUNCTION clockgrove.earlier_map(t text,w text,tl text,p text,s text,m text,v text)
RETURNS TABLE(observation jsonb,taken jsonb)
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT e.observation,e.taken FROM clockgrove.earlier_places e
  WHERE (e.tenant_id,e.world_id,e.space_id,e.principal_id,e.persona_id)=
    (t,w,s,clockgrove.runtime_principal_id(),v)
    AND (e.membership_id IS NULL OR e.membership_id=m)
    AND EXISTS (SELECT FROM clockgrove.undo_lines u WHERE (u.tenant_id,u.world_id,u.timeline_id)=(t,w,tl) AND NOT u.branch)
    AND clockgrove.runtime_can_access(t,'public_scene')
    AND clockgrove.visitor_authorized(t,w,tl,p,s,m,v)
  ORDER BY e.position
$$;
REVOKE ALL ON FUNCTION clockgrove.keep_places(text,text,text,text),clockgrove.keep_undone_places(),
  clockgrove.keep_restarted_places(),clockgrove.receive_earlier_places(),
  clockgrove.earlier_map(text,text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.earlier_map(text,text,text,text,text,text,text) TO clockgrove_runtime;
