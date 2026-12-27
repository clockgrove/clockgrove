-- One point per live transaction, including a transaction spanning more than one place.
-- The queue row and its contents commit together. No journal payloads, participants' sessions,
-- provider requests or deliveries are copied into it.
CREATE TABLE clockgrove.fork_points (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  xid xid8 NOT NULL,
  barrier jsonb,
  PRIMARY KEY (tenant_id, timeline_id, xid),
  FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines (tenant_id,world_id,timeline_id) ON DELETE CASCADE
);
ALTER TABLE clockgrove.fork_points ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.fork_points FORCE ROW LEVEL SECURITY;

CREATE FUNCTION clockgrove.queue_fork_point() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO clockgrove.fork_points(tenant_id, world_id, timeline_id, xid)
    SELECT tenant_id, world_id, timeline_id, transaction_id
      FROM appended JOIN clockgrove.timelines USING (tenant_id, world_id, timeline_id)
     WHERE kind = 'live'
     GROUP BY tenant_id, world_id, timeline_id, transaction_id
    ON CONFLICT (tenant_id, timeline_id, xid) DO NOTHING;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.queue_fork_point() FROM PUBLIC;
CREATE TRIGGER queue_fork_point AFTER INSERT ON clockgrove.journal_events
  REFERENCING NEW TABLE AS appended FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.queue_fork_point();

-- A single MVCC snapshot covers every place. Include this transaction's changes, even those
-- following its first event. The rule baseline is the last committed carry at this boundary:
-- later rule commands, like later perceptions, belong only to later points.
CREATE FUNCTION clockgrove.save_fork_point() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  UPDATE clockgrove.fork_points SET barrier =
    -- The snapshot includes active transactions even in unrelated databases. Reserve
    -- 256 characters for two bounds and ten full-width xid8s with separators so normal
    -- concurrency doesn't vary the write size. format's minimum width never truncates.
    jsonb_set(clockgrove.read_fork_cut(NEW.tenant_id, NEW.world_id, NEW.timeline_id,
      ARRAY(SELECT event_type FROM clockgrove.event_type_uses WHERE use = 'replayed')),
      '{cut,snapshot}', to_jsonb(format('%-256s', pg_current_snapshot())))
    || jsonb_build_object('states', (
      SELECT jsonb_object_agg(saved.partition_id, to_jsonb(saved)) FROM (
        SELECT s.tenant_id, s.world_id, s.timeline_id, s.partition_id, s.space_id, stream.stream_id,
          s.covered_head_sequence::text AS covered_partition_sequence,
          coalesce((SELECT e.stream_sequence FROM clockgrove.events e
            WHERE (e.tenant_id,e.timeline_id,e.partition_id,e.stream_id) =
              (s.tenant_id,s.timeline_id,s.partition_id,stream.stream_id)
              AND e.partition_sequence <= s.covered_head_sequence
            ORDER BY e.partition_sequence DESC LIMIT 1),0)::text AS covered_sequence,
          installation.content_hash, s.revision::text AS revision, s.simulation_time::text AS simulation_time,
          s.document_version, s.document,
          s.document_hash, s.state_hash, s.continuation IS NOT NULL AS continuation_open
        FROM clockgrove.partition_states s
        JOIN clockgrove.streams stream USING (tenant_id,world_id,timeline_id,partition_id,space_id)
        JOIN clockgrove_birth.pack_installations installation USING (tenant_id,world_id)
        WHERE (s.tenant_id,s.timeline_id) = (NEW.tenant_id,NEW.timeline_id)
      ) saved))
    WHERE (tenant_id,timeline_id,xid) = (NEW.tenant_id,NEW.timeline_id,NEW.xid);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.save_fork_point() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER save_fork_point AFTER INSERT ON clockgrove.fork_points
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION clockgrove.save_fork_point();

-- Physical collections dwarf the rest of a cut. Keep only the value before each write,
-- as for undo. An insertion masks everything that follows it with an absent value.
CREATE TABLE clockgrove.fork_row_changes (
  tenant_id text NOT NULL,
  timeline_id text NOT NULL,
  partition_id text NOT NULL,
  change_id bigint GENERATED ALWAYS AS IDENTITY,
  xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  collection text NOT NULL COLLATE pg_catalog."C",
  row_key text NOT NULL COLLATE pg_catalog."C",
  was jsonb,
  PRIMARY KEY (tenant_id,timeline_id,xid,change_id),
  FOREIGN KEY (tenant_id,timeline_id) REFERENCES clockgrove.timelines ON DELETE CASCADE
);
ALTER TABLE clockgrove.fork_row_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.fork_row_changes FORCE ROW LEVEL SECURITY;

CREATE FUNCTION clockgrove.keep_fork_row() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  r clockgrove.partition_state_rows := coalesce(OLD,NEW);
BEGIN
  IF TG_OP='DELETE' AND clockgrove.expiring_worlds(r.tenant_id) THEN RETURN NULL; END IF;
  IF EXISTS (SELECT FROM clockgrove.timelines l WHERE (l.tenant_id,l.timeline_id)=(r.tenant_id,r.timeline_id)
        AND l.kind='live') THEN
    INSERT INTO clockgrove.fork_row_changes(tenant_id,timeline_id,partition_id,collection,row_key,was)
      VALUES (r.tenant_id,r.timeline_id,r.partition_id,r.collection,r.row_key,OLD.value);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.keep_fork_row() FROM PUBLIC;
CREATE TRIGGER keep_fork_row AFTER INSERT OR UPDATE OR DELETE ON clockgrove.partition_state_rows
  FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.keep_fork_row();

-- For each key changed after the point its first before-image wins. All other keys still
-- hold their original value. The point transaction sees itself, unlike pg_visible_in_snapshot.
CREATE FUNCTION clockgrove.fork_rows_at(t text,tl text,point xid8,seen pg_snapshot) RETURNS jsonb
LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
  WITH changed AS (
    SELECT DISTINCT ON (partition_id,collection,row_key) partition_id,collection,row_key,was
      FROM clockgrove.fork_row_changes
      WHERE tenant_id=t AND timeline_id=tl
        AND xid<>point AND NOT pg_visible_in_snapshot(xid,seen)
      ORDER BY partition_id,collection,row_key,change_id
  ), held AS (
    SELECT partition_id,collection,row_key,was AS value FROM changed WHERE was IS NOT NULL
    UNION ALL
    SELECT r.partition_id,r.collection,r.row_key,r.value FROM clockgrove.partition_state_rows r
      LEFT JOIN changed c USING (partition_id,collection,row_key)
      WHERE r.tenant_id=t AND r.timeline_id=tl AND c.partition_id IS NULL
  )
  SELECT jsonb_object_agg(partition_id,items) FROM (
    SELECT partition_id,jsonb_agg(jsonb_build_array(collection,row_key,value) ORDER BY collection,row_key) items
      FROM held GROUP BY partition_id
  ) places
$$;
REVOKE ALL ON FUNCTION clockgrove.fork_rows_at(text,text,xid8,pg_snapshot) FROM PUBLIC;

-- Lock the exact membership through publication. Author alone can fork the present only.
CREATE FUNCTION clockgrove.fork_point_owner(t text,w text,tl text,s text,member text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT clockgrove.has_runtime_context(t) AND clockgrove.privacy_allows('private_cognition')
    AND clockgrove.privacy_allows('public_scene')
    AND (w,tl) IN (SELECT * FROM clockgrove.runtime_private_timelines())
    AND EXISTS (SELECT FROM clockgrove.world_memberships m
      WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.membership_id) = (t,w,tl,s,member)
        AND m.principal_id = clockgrove.runtime_principal_id() AND m.principal_id NOT LIKE 'system:%'
        AND 'owner'=ANY(m.roles) AND NOT ('actor'=ANY(m.roles)) AND clockgrove.membership_in_force(m)
        AND m.grants @> ARRAY['runtime:world-author','runtime:world-inspect']
        AND m.privacy_ceiling->'allowedCategories' ?& ARRAY['private_cognition','public_scene']
      FOR SHARE)
$$;
REVOKE ALL ON FUNCTION clockgrove.fork_point_owner(text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.fork_point_owner(text,text,text,text,text) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.inspect_fork_point(t text,w text,tl text,s text,member text,pos bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  saved jsonb;
BEGIN
  IF clockgrove.fork_point_owner(t,w,tl,s,member) IS NOT TRUE THEN
    RAISE EXCEPTION 'owner inspection refused' USING ERRCODE='42501';
  END IF;
  SELECT jsonb_set(jsonb_set(p.barrier,'{cut,snapshot}',to_jsonb(point.seen::text)),'{states}',(
      SELECT jsonb_object_agg(place.key, place.value || jsonb_build_object('rows',coalesce(held.items->place.key,'[]')))
      FROM jsonb_each(p.barrier->'states') place
      CROSS JOIN (SELECT clockgrove.fork_rows_at(t,tl,p.xid,point.seen) AS items) held
    )) INTO saved FROM clockgrove.events e
    JOIN clockgrove.fork_points p ON (p.tenant_id,p.timeline_id,p.xid)=(e.tenant_id,e.timeline_id,e.transaction_id)
    CROSS JOIN LATERAL (SELECT btrim(p.barrier #>> '{cut,snapshot}')::pg_snapshot AS seen) point
    WHERE (e.tenant_id,e.world_id,e.timeline_id,e.journal_position)=(t,w,tl,pos)
      AND clockgrove.privacy_allows(e.privacy_class)
      AND jsonb_array_length(p.barrier->'cut'->'heads') > 0;
  PERFORM clockgrove.record_inspector_access(w,tl,s,NULL,'allow',
    CASE WHEN saved IS NULL THEN 'not-found' ELSE 'served' END,'journal');
  -- Membership is an access decision at opening. Never restore a departed player's access.
  RETURN jsonb_set(saved,'{cut,physicalMembershipHash}',to_jsonb(clockgrove.fork_member_hash(t,w,tl)));
END $$;
REVOKE ALL ON FUNCTION clockgrove.inspect_fork_point(text,text,text,text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.inspect_fork_point(text,text,text,text,text,bigint) TO clockgrove_runtime;
