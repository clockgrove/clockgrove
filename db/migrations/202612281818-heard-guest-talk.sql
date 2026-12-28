CREATE OR REPLACE FUNCTION clockgrove.guard_conversation_session() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  member text;
  placed_space text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- Serialize admission with canonical physical commits, before reading death history.
    -- The row's foreign key then key-shares the head, which this lock order already holds.
    PERFORM 1 FROM clockgrove.lock_partition_states(NEW.tenant_id, NEW.world_id, NEW.timeline_id, ARRAY(
      SELECT physical.partition_id FROM clockgrove.partition_states AS physical
      WHERE physical.tenant_id=NEW.tenant_id AND physical.world_id=NEW.world_id
        AND physical.timeline_id=NEW.timeline_id AND (physical.partition_id=NEW.partition_id OR EXISTS (SELECT 1 FROM clockgrove.partition_state_rows AS held
          WHERE (held.tenant_id,held.timeline_id,held.partition_id)=(physical.tenant_id,physical.timeline_id,physical.partition_id)
            AND held.collection='thing' AND held.row_key=NEW.actor_id))));
    IF clockgrove.actor_death_recorded(NEW.tenant_id,NEW.world_id,NEW.timeline_id,NEW.actor_id) THEN
      RAISE EXCEPTION 'a dead actor cannot start a session' USING ERRCODE = 'CG023';
    END IF;
    IF NEW.state <> 'active' OR NEW.message_count <> 0 OR NEW.title_artifact_id IS NOT NULL THEN
      RAISE EXCEPTION 'a session starts active, empty and untitled' USING ERRCODE = 'CG020';
    END IF;
    -- A session addresses an actor the timeline places in its own space, and is opened by a caller
    -- who may act there (issue 1236): runtime_space_caller, against the actor's space, so an actor
    -- placed nowhere is addressed only by the world's system principal or a caller world-wide on the
    -- timeline, as its private rows are. The participant paths re-check it against the session's space.
    -- With a tenant but no principal the check refuses; a role that bypasses row security, with no
    -- tenant context, is outside it.
    SELECT placed.space_id INTO placed_space
      FROM clockgrove.space_placements(NEW.tenant_id, NEW.world_id, NEW.timeline_id) AS placed
     WHERE placed.actor_id = NEW.actor_id;
    -- A guest addresses a resident through a line it heard in the physical place.
    -- The event id selects evidence only. It grants nothing without the guest's own
    -- membership, participant row and the journal's witness list.
    IF NEW.wake_of IS NULL AND NULLIF(current_setting('app.heard_guest_event', true), '') IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM clockgrove.events e
           JOIN clockgrove.conversation_participants cp ON cp.tenant_id=e.tenant_id
            AND cp.session_id=NEW.session_id AND cp.principal_id=e.principal_id
            AND cp.persona_id=e.attribution->>'personaId'
           JOIN clockgrove.world_memberships m ON m.tenant_id=e.tenant_id AND m.world_id=e.world_id
            AND m.timeline_id=e.timeline_id AND m.space_id=NEW.space_id AND m.principal_id=cp.principal_id
            AND m.membership_id=e.attribution->>'worldMembershipId' AND m.persona_id=cp.persona_id
          WHERE (e.tenant_id,e.world_id,e.timeline_id,e.partition_id)=
                (NEW.tenant_id,NEW.world_id,NEW.timeline_id,NEW.partition_id)
            AND e.event_id=current_setting('app.heard_guest_event', true)
            AND e.principal_id=clockgrove.runtime_principal_id()
            AND NOT EXISTS (
              SELECT 1 FROM clockgrove.conversation_participants other
               WHERE other.tenant_id=cp.tenant_id AND other.session_id=cp.session_id
                 AND other.principal_id<>cp.principal_id)
            AND e.command_id LIKE 'guest-talk:%:said'
            AND e.event_type IN ('VisitorSpeech','visitor.sound') AND e.payload->'witnesses' ? NEW.actor_id
            AND 'world-guest'=ANY(m.roles) AND clockgrove.membership_in_force(m)
       ) THEN
      placed_space := NEW.space_id;
    END IF;
    IF placed_space IS DISTINCT FROM NEW.space_id AND placed_space IS NOT NULL THEN
      RAISE EXCEPTION 'conversation not found: a session addresses an actor in its own space'
        USING ERRCODE = 'P0002';
    END IF;
    IF clockgrove.runtime_tenant_id() IS NOT NULL AND NOT clockgrove.runtime_space_caller(
         NEW.tenant_id, NEW.world_id, NEW.timeline_id, placed_space) THEN
      RAISE EXCEPTION 'conversation not found: the caller is no member of the session''s space'
        USING ERRCODE = 'P0002';
    END IF;
    IF NEW.wake_of IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM clockgrove.conversation_sessions AS configured
       WHERE configured.tenant_id = NEW.tenant_id AND configured.session_id = NEW.wake_of
         AND configured.world_id = NEW.world_id AND configured.timeline_id = NEW.timeline_id
         AND configured.space_id = NEW.space_id AND configured.actor_id = NEW.actor_id
         AND configured.channel = NEW.channel AND configured.voice_mode = NEW.voice_mode
    ) THEN
      RAISE EXCEPTION 'a wake session belongs to a session of the same actor and space'
        USING ERRCODE = 'CG020';
    END IF;
    IF NEW.wake_of IS NULL THEN
      FOR member IN
        SELECT participant.principal_id FROM clockgrove.conversation_participants AS participant
         WHERE participant.tenant_id = NEW.tenant_id AND participant.session_id = NEW.session_id
         ORDER BY participant.principal_id
      LOOP
        PERFORM pg_advisory_xact_lock(hashtext(
          'conversation:' || NEW.tenant_id || ':' || member || ':' || NEW.world_id || ':'
          || NEW.timeline_id
        ));
        IF (SELECT count(*) FROM clockgrove.conversation_sessions AS open
              JOIN clockgrove.conversation_participants AS participant
                ON participant.tenant_id = open.tenant_id
               AND participant.session_id = open.session_id
             WHERE open.tenant_id = NEW.tenant_id AND participant.principal_id = member
               AND open.world_id = NEW.world_id AND open.timeline_id = NEW.timeline_id
               AND open.wake_of IS NULL
               AND open.state <> 'deleted') >= 100 THEN
          RAISE EXCEPTION 'conversation session limit reached' USING ERRCODE = 'CG021';
        END IF;
      END LOOP;
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.state = 'deleted' THEN
    RAISE EXCEPTION 'a deleted session never changes' USING ERRCODE = 'CG020';
  END IF;
  IF NEW.state IN ('locked', 'deleted') THEN
    -- Before the session changes, its pending receipts still have a valid target. Delivery
    -- admission holds a share lock on this row, so none can miss this terminal disposition.
    UPDATE clockgrove.deliveries
       SET status = 'rejected', receipt = receipt || jsonb_build_object(
         'status', 'rejected', 'reason', CASE
           WHEN NEW.state = 'locked' OR OLD.state = 'locked'
             OR clockgrove.actor_death_recorded(
               NEW.tenant_id, NEW.world_id, NEW.timeline_id, NEW.actor_id)
           THEN 'actor_dead' ELSE 'policy_changed' END, 'sink', NULL,
         'effectiveUrgency', request->>'urgency',
         'evaluatedAt', to_char(statement_timestamp() AT TIME ZONE 'UTC',
                                'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
     WHERE tenant_id = NEW.tenant_id AND session_id = NEW.session_id AND status = 'delayed';
  END IF;
  IF NEW.message_count < OLD.message_count
     OR (NEW.message_count > OLD.message_count AND OLD.state <> 'active') THEN
    RAISE EXCEPTION 'messages only grow, and only in an active session' USING ERRCODE = 'CG020';
  END IF;
  RETURN NEW;
END;
$$;
