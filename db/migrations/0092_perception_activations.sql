-- Issue 484 part 3: a perception wakes its actor. The actor's owner scans the actor's perceptions
-- after a cursor kept on its activation policy, as it scans the journal for subscriptions, and
-- admits one activation per matching perception (causal root the perception ID).

-- The actor sequence of its cognitive journal through which the scan has read perceptions. A new
-- policy starts at the actor's head, so a perception recorded before the policy existed never wakes
-- it; every existing policy starts at its actor's head too. It only moves forward.
ALTER TABLE clockgrove.actor_activation_policies
  ADD COLUMN perception_cursor bigint NOT NULL DEFAULT 0 CHECK (perception_cursor >= 0);
GRANT UPDATE (perception_cursor) ON clockgrove.actor_activation_policies TO clockgrove_runtime;

CREATE FUNCTION clockgrove.actor_cognition_head(t text, w text, tl text, a text) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, clockgrove AS $$
  SELECT coalesce(max(c.actor_sequence), 0) FROM clockgrove.cognitive_events c
   WHERE c.tenant_id=t AND c.world_id=w AND c.timeline_id=tl AND c.actor_id=a
$$;
REVOKE ALL ON FUNCTION clockgrove.actor_cognition_head(text,text,text,text) FROM PUBLIC;

UPDATE clockgrove.actor_activation_policies
   SET perception_cursor = clockgrove.actor_cognition_head(tenant_id, world_id, timeline_id, actor_id);

CREATE FUNCTION clockgrove.guard_perception_activation_cursor() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, clockgrove AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.perception_cursor := clockgrove.actor_cognition_head(
      NEW.tenant_id, NEW.world_id, NEW.timeline_id, NEW.actor_id);
  ELSIF NEW.perception_cursor < OLD.perception_cursor THEN
    RAISE EXCEPTION 'perception activation cursor does not move backward' USING ERRCODE = 'CG006';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.guard_perception_activation_cursor() FROM PUBLIC;
CREATE TRIGGER actor_activation_policies_perception_cursor
  BEFORE INSERT OR UPDATE OF perception_cursor ON clockgrove.actor_activation_policies
  FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_perception_activation_cursor();

-- One page of the actor's perceptions after `after`, for the principal whose activation policy it
-- is: the sequence, the perception's ID, the perceived event's type and the detail level, which is
-- all a configuration matches on. The perception's body stays behind the `private_cognition`
-- ceiling (0088); the ID is what the activation's reason shows.
CREATE FUNCTION clockgrove.activation_perceptions(t text, w text, tl text, a text, after bigint, page integer)
RETURNS TABLE (actor_sequence bigint, perception_id text, event_type text, detail_level text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, clockgrove AS $$
  SELECT c.actor_sequence, c.event_id, c.payload->>'sourceEventType', c.payload->>'detailLevel'
    FROM clockgrove.cognitive_events c
   WHERE clockgrove.has_runtime_context(t)
     AND EXISTS (SELECT 1 FROM clockgrove.actor_activation_policies p
       WHERE p.tenant_id=t AND p.world_id=w AND p.timeline_id=tl AND p.actor_id=a
         AND p.principal_id = clockgrove.runtime_principal_id()
         AND clockgrove.runtime_activation_authorized(t, w, tl, p.space_id, p.principal_id))
     AND c.tenant_id=t AND c.world_id=w AND c.timeline_id=tl AND c.actor_id=a
     AND c.actor_sequence > after AND c.event_type = 'PerceptionRecorded'
   ORDER BY c.actor_sequence LIMIT least(greatest(page, 0), 256)
$$;
REVOKE ALL ON FUNCTION clockgrove.activation_perceptions(text,text,text,text,bigint,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.activation_perceptions(text,text,text,text,bigint,integer)
  TO clockgrove_runtime;

-- The routes of the actors with an enabled perception configuration, for the world's system
-- principal after it records perceptions: it asks their owners for a prompt scan, never reading a
-- policy (as 0042 does for subscriptions).
CREATE FUNCTION clockgrove.activation_perception_subscribers(t text, w text, tl text)
RETURNS TABLE (actor_id text, space_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, clockgrove AS $$
  SELECT p.actor_id, p.space_id FROM clockgrove.actor_activation_policies p
  WHERE clockgrove.has_runtime_context(t) AND clockgrove.runtime_principal_id() = 'system:world:' || w
    AND p.tenant_id=t AND p.world_id=w AND p.timeline_id=tl
    AND EXISTS (SELECT 1 FROM jsonb_array_elements(p.configurations) c
      WHERE c->>'enabled'='true' AND c->>'kind' = 'perception')
  ORDER BY p.actor_id
$$;
REVOKE ALL ON FUNCTION clockgrove.activation_perception_subscribers(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.activation_perception_subscribers(text,text,text)
  TO clockgrove_runtime;
