-- A preview needs placement roles and, for crossings, the party's memberships.
-- Keep the owner scope local, as in the journal's readPartyMemberships.
CREATE FUNCTION clockgrove.look_company(t text,w text,tl text,p text,s text,m text,v text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE
SET search_path TO pg_catalog
AS $$
DECLARE
  members jsonb;
  roles jsonb;
  previous_world text := current_setting('app.world_step',true);
  previous_timeline text := current_setting('app.world_step_timeline',true);
BEGIN
  IF clockgrove.visitor_authorized(t,w,tl,p,s,m,v) IS NOT TRUE
    THEN RETURN '{}'; END IF;
  PERFORM set_config('app.world_step',w,true), set_config('app.world_step_timeline',tl,true);
  SELECT jsonb_object_agg(field#>>'{1,1}',clockgrove.placed_visitor_roles(t,w,tl,p,s,field#>>'{1,1}'))
    INTO roles
    FROM clockgrove.partition_state_rows body CROSS JOIN LATERAL jsonb_array_elements(body.value->1) field
    WHERE body.tenant_id=t AND body.timeline_id=tl AND body.partition_id=p
      AND body.collection='visitor' AND field->>0='placedBy';
  IF EXISTS (SELECT FROM clockgrove.timeline_partitions other
    WHERE other.tenant_id=t AND other.world_id=w AND other.timeline_id=tl AND other.partition_id<>p) THEN
    SELECT coalesce(jsonb_agg(member),'[]') INTO members FROM (
      SELECT person, space_id, membership_id, persona_id FROM (
        SELECT DISTINCT field#>>'{1,1}' AS person
          FROM clockgrove.partition_state_rows body
          CROSS JOIN LATERAL jsonb_array_elements(body.value->1) field
          WHERE body.tenant_id=t AND body.timeline_id=tl AND body.partition_id=p
            AND body.collection='visitor' AND field->>0='principalId'
      ) persons CROSS JOIN LATERAL clockgrove.player_memberships(t,w,tl,person)
      ORDER BY person COLLATE "C", space_id COLLATE "C"
    ) member;
  END IF;
  PERFORM set_config('app.world_step',coalesce(previous_world,''),true),
          set_config('app.world_step_timeline',coalesce(previous_timeline,''),true);
  RETURN jsonb_build_object('roles',roles,'members',members);
END
$$;
REVOKE ALL ON FUNCTION clockgrove.look_company(text,text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.look_company(text,text,text,text,text,text,text) TO clockgrove_runtime;
