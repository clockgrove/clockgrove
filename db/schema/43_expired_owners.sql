-- Route inputs, never player state. Measurements are optional, so owner_placements alone
-- cannot tell us which original objects might hold a clock, inbox or schedule.
CREATE TABLE clockgrove_birth.expired_owners (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id text NOT NULL,
  digest text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('world','space','actor-agent')),
  route_ids text[] NOT NULL,
  seat uuid,
  ready boolean NOT NULL DEFAULT true
);
ALTER TABLE clockgrove_birth.expired_owners ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove_birth.expired_owners FORCE ROW LEVEL SECURITY;
CREATE INDEX expired_owners_ready ON clockgrove_birth.expired_owners (id) WHERE ready;
CREATE INDEX expired_owners_moved ON clockgrove_birth.expired_owners (digest) WHERE NOT ready;

-- The first object and every replacement can retain a copy after a move.
CREATE FUNCTION clockgrove.remember_owner_seat() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF OLD.kind <> 'private-game' AND OLD.seat IS NOT NULL AND
      OLD.seat IS DISTINCT FROM NEW.seat AND EXISTS (
        SELECT FROM clockgrove_birth.kept_worlds WHERE (tenant_id, world_id) = (OLD.tenant_id, OLD.world_id)) THEN
    INSERT INTO clockgrove_birth.expired_owners (tenant_id,digest,kind,route_ids,seat,ready)
      VALUES (OLD.tenant_id, clockgrove.media_world_digest(OLD.tenant_id, OLD.world_id), OLD.kind,
        array_remove(ARRAY[OLD.world_id, OLD.timeline_id, OLD.subject_id], NULL), OLD.seat, false);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.remember_owner_seat() FROM PUBLIC;
CREATE TRIGGER remember_owner_seat AFTER UPDATE OF seat ON clockgrove.owner_placements
  FOR EACH ROW EXECUTE FUNCTION clockgrove.remember_owner_seat();

CREATE FUNCTION clockgrove.queue_expired_owners(t text, doomed text[]) RETURNS void
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  UPDATE clockgrove_birth.expired_owners SET ready = true WHERE NOT ready
    AND digest IN (SELECT clockgrove.media_world_digest(t, w) FROM unnest(doomed) w);
  -- Current seats can predate the move trigger. Always include the original route too.
  INSERT INTO clockgrove_birth.expired_owners (tenant_id,digest,kind,route_ids,seat)
    SELECT t, clockgrove.media_world_digest(t, world_id), kind, array_remove(ARRAY[world_id,timeline_id,subject], NULL), seat
    FROM (
      SELECT world_id,timeline_id,'world' AS kind,NULL::text AS subject,NULL::uuid AS seat FROM clockgrove.timelines
        WHERE tenant_id = t AND world_id = ANY (doomed)
      UNION SELECT world_id,timeline_id,'space',space_id,NULL FROM clockgrove.timeline_partitions
        WHERE tenant_id = t AND world_id = ANY (doomed)
      UNION SELECT world_id,timeline_id,'actor-agent',actor_id,NULL FROM clockgrove.actor_activation_policies
        WHERE tenant_id = t AND world_id = ANY (doomed)
      UNION SELECT world_id,timeline_id,'actor-agent',actor_id,NULL FROM clockgrove.conversation_sessions
        WHERE tenant_id = t AND world_id = ANY (doomed)
      UNION SELECT world_id,timeline_id,'actor-agent',actor_id,NULL FROM clockgrove.actor_policy_bindings
        WHERE tenant_id = t AND world_id = ANY (doomed)
      UNION SELECT world_id,timeline_id,kind,subject_id,destination.seat FROM clockgrove.owner_placements p
        CROSS JOIN LATERAL (VALUES (NULL::uuid), (p.seat)) AS destination(seat)
        WHERE tenant_id = t AND world_id = ANY (doomed) AND kind <> 'private-game'
    ) routes;
END $$;
REVOKE ALL ON FUNCTION clockgrove.queue_expired_owners(text,text[]) FROM PUBLIC;

CREATE FUNCTION clockgrove.take_expired_owners(p_limit integer)
RETURNS TABLE(kind text, ids text[], seat uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE retired record;
BEGIN
  FOR retired IN SELECT o.* FROM clockgrove_birth.expired_owners o WHERE ready
    ORDER BY id LIMIT greatest(p_limit,0) FOR UPDATE SKIP LOCKED
  LOOP
    DELETE FROM clockgrove_birth.expired_owners WHERE id = retired.id;
    RETURN QUERY SELECT retired.kind, ARRAY[retired.tenant_id] || retired.route_ids, retired.seat;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION clockgrove.take_expired_owners(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.take_expired_owners(integer) TO clockgrove_runtime;
