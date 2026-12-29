
-- A recap can quote only its author's surviving writing, never the whole attempt or another mark.
CREATE FUNCTION clockgrove.own_writing(t text, w text, written_event text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT mark.words
    FROM clockgrove.events e JOIN clockgrove.media_writings mark
      ON (mark.tenant_id, mark.world_id, mark.writing_id, mark.object_id) =
         (t, w, e.payload->>'writingId', e.payload->>'objectId')
   WHERE clockgrove.has_runtime_context(t) AND (e.tenant_id,e.world_id,e.event_id) = (t,w,written_event)
     AND e.event_type = 'visitor.written' AND mark.principal_id = clockgrove.runtime_principal_id()
     AND e.principal_id = mark.principal_id
     AND NOT clockgrove.media_desk_closed(t,w,e.payload->>'mediaId')
$$;
REVOKE ALL ON FUNCTION clockgrove.own_writing(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.own_writing(text,text,text) TO clockgrove_runtime;

ALTER TABLE clockgrove.undo_lines ADD COLUMN out_of_play timestamptz[] DEFAULT '{}' NOT NULL;

CREATE OR REPLACE FUNCTION clockgrove.renew_firings(t text, tl text, since timestamptz, went bigint) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  firing clockgrove.rule_firings;
  was jsonb;
  anew text;
  bounds timestamptz[];
  n integer;
  rewind_from timestamptz := since;
BEGIN
  -- Eventless decisions follow waiting acts. A deeper rewind subsumes any later intervals.
  SELECT l.out_of_play INTO bounds FROM clockgrove.undo_lines l
    WHERE (l.tenant_id, l.timeline_id) = (t, tl);
  n := cardinality(bounds);
  WHILE n > 0 AND bounds[n] >= rewind_from LOOP
    rewind_from := least(rewind_from, bounds[n - 1]);
    n := n - 2;
  END LOOP;
  UPDATE clockgrove.undo_lines l
    SET out_of_play = ARRAY(SELECT bounds[i] FROM generate_series(1, n) AS kept(i) ORDER BY i)
                      || ARRAY[rewind_from, statement_timestamp()]
    WHERE (l.tenant_id, l.timeline_id) = (t, tl);

  FOR firing IN SELECT f.* FROM clockgrove.rule_firings f JOIN clockgrove.command_receipts r ON (r.tenant_id, r.command_id) = (f.tenant_id, f.command_id)
     WHERE (f.tenant_id, f.timeline_id, f.disposition) = (t, tl, 'pending')
       AND CASE WHEN r.status = 'committed' AND r.canonical_event_ids <> '{}' THEN EXISTS (
           SELECT FROM clockgrove.journal_events e JOIN clockgrove.taken_back gone USING (tenant_id, timeline_id, partition_id)
            WHERE (e.tenant_id, e.timeline_id, e.command_id) = (t, tl, f.command_id)
              AND e.partition_sequence > gone.after_sequence AND e.partition_sequence <= gone.through_sequence)
         -- One that changed nothing left no event to go by.
         ELSE r.status IN ('committed', 'rejected') AND r.committed_at >= since END LOOP
    was := to_jsonb(firing);
    anew := encode(sha256(convert_to(firing.firing_id || '/line/' || went, 'UTF8')), 'hex');
    DELETE FROM clockgrove.rule_firings f WHERE (f.tenant_id, f.firing_id) = (t, firing.firing_id);
    INSERT INTO clockgrove.taken_back_rows (tenant_id, world_id, timeline_id, store, held, line)
      VALUES (t, firing.world_id, tl, 'rule_firings', was, went - 1);
    -- An undo to an earlier point finds the firing as it was.
    INSERT INTO clockgrove.undo_images (tenant_id, timeline_id, store, row_key, was)
      VALUES (t, tl, 'rule_firings', jsonb_build_object('tenant_id', t, 'firing_id', firing.firing_id), was),
             (t, tl, 'rule_firings', jsonb_build_object('tenant_id', t, 'firing_id', 'rule-firing:' || anew), NULL);
    -- Restoration skips fork triggers, but renewal creates a key absent at earlier points.
    INSERT INTO clockgrove.fork_row_changes (tenant_id, timeline_id, partition_id, collection, store, row_key, was)
      VALUES (t, tl, '', '', 'rule_firings', jsonb_build_array(firing.firing_id)::text,
                jsonb_build_object('firing_id', firing.firing_id, 'partition_id', firing.partition_id,
                                   'disposition', firing.disposition)),
             (t, tl, '', '', 'rule_firings', jsonb_build_array('rule-firing:' || anew)::text, NULL);
    firing.firing_id := 'rule-firing:' || anew;
    firing.command_id := 'trusted:rule:' || anew;
    INSERT INTO clockgrove.rule_firings SELECT firing.*;
  END LOOP;
END $$;
