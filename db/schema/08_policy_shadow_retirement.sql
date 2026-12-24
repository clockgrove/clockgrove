ALTER TABLE clockgrove.run_steps ADD COLUMN policy_binding_id text;
CREATE INDEX run_steps_policy_binding ON clockgrove.run_steps (tenant_id,policy_binding_id) WHERE policy_binding_id IS NOT NULL;
ALTER TABLE clockgrove.run_steps ADD CONSTRAINT run_steps_policy_binding_kind
  CHECK (policy_binding_id IS NULL OR kind = 'policy_evaluation');

-- The scope guard validates the reference; immutable binding records cannot disappear.
CREATE FUNCTION clockgrove.guard_policy_evaluation_binding() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog', 'clockgrove' AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.policy_binding_id IS DISTINCT FROM OLD.policy_binding_id THEN
    RAISE EXCEPTION 'policy evaluation binding is immutable' USING ERRCODE='42501';
  END IF;
  IF NEW.policy_binding_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM clockgrove.actor_policy_bindings b JOIN clockgrove.agent_runs r
      ON (r.tenant_id,r.world_id,r.timeline_id,r.actor_id)=(b.tenant_id,b.world_id,b.timeline_id,b.actor_id)
    WHERE b.tenant_id=NEW.tenant_id AND b.binding_id=NEW.policy_binding_id AND r.run_id=NEW.run_id
      AND r.session_id=NEW.session_id AND r.principal_id=clockgrove.runtime_principal_id()
      AND clockgrove.runtime_can_access(b.tenant_id,'private_cognition')
  ) THEN RAISE EXCEPTION 'policy binding evaluation scope refused' USING ERRCODE='42501'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER policy_evaluation_binding_guard BEFORE INSERT OR UPDATE OF policy_binding_id ON clockgrove.run_steps
  FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_policy_evaluation_binding();
REVOKE ALL ON FUNCTION clockgrove.guard_policy_evaluation_binding() FROM PUBLIC;

CREATE FUNCTION clockgrove.retire_disagreeing_policy_binding(w text, tl text, s text, a text, b text,
  ceiling_bp integer) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog', 'clockgrove' AS $$
DECLARE
  t text := clockgrove.runtime_tenant_id();
  principal text := clockgrove.runtime_principal_id();
  comparisons bigint;
  disagreements bigint;
  simulation bigint;
BEGIN
  IF t IS NULL OR principal IS DISTINCT FROM 'system:world:'||w
    OR NOT clockgrove.runtime_can_access(t,'private_cognition')
    OR ceiling_bp IS NULL OR ceiling_bp<0 OR ceiling_bp>10000
    OR NOT clockgrove.world_is_ready(t,w) THEN
    RAISE EXCEPTION 'automatic policy retirement refused' USING ERRCODE='42501';
  END IF;
  -- The binding lock serializes sample aggregation and idempotent retirement across sessions.
  PERFORM 1 FROM clockgrove.actor_policy_bindings binding
    WHERE (tenant_id,world_id,timeline_id,actor_id,binding_id)=(t,w,tl,a,b) FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'policy binding not found' USING ERRCODE='P0002'; END IF;
  SELECT count(DISTINCT (shadow.run_id,shadow.step)),
    count(DISTINCT (shadow.run_id,shadow.step)) FILTER (WHERE shadow.outcome_code='disagreeing')
    INTO comparisons,disagreements
    FROM clockgrove.run_steps evaluation
    JOIN clockgrove.agent_runs run USING (tenant_id,run_id,session_id)
    JOIN clockgrove.run_steps shadow ON shadow.tenant_id=evaluation.tenant_id
      AND shadow.session_id=evaluation.session_id
      AND shadow.input_artifact_id=evaluation.input_artifact_id AND shadow.kind='policy_shadow'
    JOIN clockgrove.agent_runs shadow_run
      ON (shadow_run.tenant_id,shadow_run.run_id,shadow_run.session_id)
       = (shadow.tenant_id,shadow.run_id,shadow.session_id)
    WHERE (run.tenant_id,run.world_id,run.timeline_id,run.actor_id)=(t,w,tl,a)
      AND (shadow_run.world_id,shadow_run.timeline_id,shadow_run.actor_id)=(w,tl,a)
      AND evaluation.kind='policy_evaluation' AND evaluation.policy_binding_id=b
      AND evaluation.outcome_code='evaluated' AND shadow.status='succeeded'
      AND shadow.outcome_code IN ('agreeing','disagreeing') AND shadow.output_artifact_id IS NOT NULL;
  IF comparisons=0 OR disagreements*10000<=comparisons*ceiling_bp THEN RETURN false; END IF;
  PERFORM clockgrove.ensure_world_graph(t, w);
  SELECT simulation_time INTO simulation FROM clockgrove.partition_states
    WHERE (tenant_id,world_id,timeline_id,space_id)=(t,w,tl,s) FOR SHARE;
  IF NOT FOUND OR NOT EXISTS (
    SELECT 1 FROM clockgrove.graph_edges e WHERE (e.tenant_id,e.world_id,e.timeline_id,e.from_node,e.to_node)=(t,w,tl,a,s)
      AND e.edge_type='located-in' AND e.valid_to IS NULL
    UNION ALL
    SELECT 1 FROM clockgrove.conversation_sessions c WHERE (c.tenant_id,c.world_id,c.timeline_id,c.actor_id,c.space_id)=(t,w,tl,a,s)
      AND c.state<>'deleted' AND NOT EXISTS (SELECT 1 FROM clockgrove.graph_edges e
        WHERE (e.tenant_id,e.world_id,e.timeline_id,e.from_node)=(t,w,tl,a)
          AND e.edge_type='located-in' AND e.valid_to IS NULL)
  ) THEN RAISE EXCEPTION 'policy binding not found' USING ERRCODE='P0002'; END IF;
  INSERT INTO clockgrove.actor_policy_retirements
    (tenant_id,binding_id,world_id,timeline_id,actor_id,space_id,principal_id,retired_at)
    VALUES (t,b,w,tl,a,s,principal,simulation) ON CONFLICT (tenant_id,binding_id) DO NOTHING;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.retire_disagreeing_policy_binding(text,text,text,text,text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.retire_disagreeing_policy_binding(text,text,text,text,text,integer) TO clockgrove_runtime;
