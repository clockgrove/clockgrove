-- Rooms kept through a restart follow the player to their public id in the new world.
CREATE OR REPLACE FUNCTION clockgrove.receive_earlier_places() RETURNS trigger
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
