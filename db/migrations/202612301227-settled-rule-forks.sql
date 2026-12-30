CREATE OR REPLACE FUNCTION clockgrove.inspect_fork_point(t text,w text,tl text,s text,member text,pos bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  saved jsonb;
  point_xid xid8;
  snapshot_at_point pg_snapshot;
BEGIN
  IF clockgrove.privacy_allows('private_cognition') IS NOT TRUE
      OR clockgrove.fork_point_owner(t,w,tl,s,member) IS NOT TRUE THEN
    RAISE EXCEPTION 'owner inspection refused' USING ERRCODE='42501';
  END IF;
  -- Points saved before input tracking already hold the cut except for physical rows.
  SELECT CASE WHEN p.barrier ? 'cut' THEN
    jsonb_set(jsonb_set(p.barrier,'{cut,snapshot}',to_jsonb(point.seen::text)),'{states}',(
      SELECT jsonb_object_agg(place.key, place.value || jsonb_build_object('rows',coalesce(held.items->place.key,'[]')))
      FROM jsonb_each(p.barrier->'states') place
      CROSS JOIN (SELECT clockgrove.fork_rows_at(t,tl,p.xid,point.seen) AS items) held
    ))
    ELSE clockgrove.fork_cut_at(t,w,tl,p.xid,point.seen) END, p.xid, point.seen
    INTO saved, point_xid, snapshot_at_point
    FROM clockgrove.events e
    JOIN clockgrove.fork_points p ON (p.tenant_id,p.timeline_id,p.xid)=(e.tenant_id,e.timeline_id,e.transaction_id)
    CROSS JOIN LATERAL (SELECT btrim(coalesce(p.barrier->>'snapshot',p.barrier #>> '{cut,snapshot}'))::pg_snapshot AS seen) point
    WHERE point.seen IS NOT NULL AND (e.tenant_id,e.world_id,e.timeline_id,e.journal_position)=(t,w,tl,pos)
      AND clockgrove.privacy_allows(e.privacy_class)
      AND (e.privacy_class='public_scene' OR ((w,tl) IN (SELECT * FROM clockgrove.runtime_private_timelines()) AND EXISTS (
        SELECT FROM clockgrove.world_memberships m
         WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.membership_id)=(t,w,tl,s,member)
           AND m.privacy_ceiling->'allowedCategories' ? e.privacy_class
           AND 'runtime:world-inspect'=ANY(m.grants)
           AND clockgrove.membership_in_force(m))));
  IF jsonb_array_length(saved->'cut'->'heads') = 0 THEN saved := NULL; END IF;
  -- Rule evaluation follows commit. Only finish the carry of the original heads,
  -- never advance physical state, perceptions or controls to the time of settlement.
  IF jsonb_array_length(saved #> '{cut,ruleBaseline,incomplete}') > 0 THEN
    WITH waiting AS (
      SELECT h."partitionId" AS partition_id, h."headSequence"::bigint AS head
      FROM jsonb_to_recordset(saved #> '{cut,heads}') h("partitionId" text, "headSequence" text)
      WHERE (saved #> '{cut,ruleBaseline,incomplete}') ? h."partitionId"
    ), versions AS (
      SELECT partition_id, covered_sequence, carry, NULL::bigint AS change_id
      FROM clockgrove.rule_pass_cursors WHERE tenant_id=t AND timeline_id=tl
      UNION ALL
      SELECT was->>'partition_id', (was->>'covered_sequence')::bigint, was->'carry', change_id
      FROM clockgrove.fork_row_changes
      WHERE tenant_id=t AND timeline_id=tl AND store='rule_pass_cursors' AND was IS NOT NULL
        AND xid<>point_xid AND NOT pg_visible_in_snapshot(xid,snapshot_at_point)
    ), latest AS (
      SELECT DISTINCT ON (partition_id) partition_id, head, covered_sequence, carry
      FROM waiting JOIN versions USING (partition_id)
      WHERE covered_sequence <= head
      ORDER BY partition_id, covered_sequence DESC, change_id DESC NULLS FIRST
    ), settled AS (
      SELECT partition_id, jsonb_strip_nulls(jsonb_build_object(
        'cooldowns', carry->'cooldowns', 'depth', carry->'depth')) AS carry
      FROM latest l
      WHERE NOT (carry ? 'held')
        AND NOT EXISTS (SELECT FROM clockgrove.events e
          WHERE (e.tenant_id,e.timeline_id,e.partition_id)=(t,tl,l.partition_id)
            AND e.partition_sequence > l.covered_sequence AND e.partition_sequence <= l.head
            AND e.event_type IN (SELECT event_type FROM clockgrove.event_type_uses WHERE use='replayed'))
        AND NOT EXISTS (SELECT FROM clockgrove.rule_firings f
          WHERE (f.tenant_id,f.timeline_id,f.partition_id)=(t,tl,l.partition_id)
            AND f.disposition='pending' AND NOT EXISTS (SELECT FROM clockgrove.events e
              WHERE (e.tenant_id,e.timeline_id,e.partition_id,e.command_id)=(t,tl,l.partition_id,f.trigger_command_id)
                AND e.partition_sequence > l.head))
    )
    SELECT jsonb_set(jsonb_set(saved,'{cut,ruleBaseline,incomplete}','[]'),
      '{cut,ruleBaseline,carry}', (saved #> '{cut,ruleBaseline,carry}') || jsonb_object_agg(partition_id,carry))
    INTO saved FROM settled
    HAVING count(*) = jsonb_array_length(saved #> '{cut,ruleBaseline,incomplete}');
  END IF;
  PERFORM clockgrove.record_inspector_access(w,tl,s,NULL,'allow',
    CASE WHEN saved IS NULL THEN 'not-found' ELSE 'served' END,'journal');
  -- Membership is an access decision at opening. Never restore a departed player's access.
  RETURN jsonb_set(saved,'{cut,physicalMembershipHash}',to_jsonb(clockgrove.fork_member_hash(t,w,tl)));
END $$;
