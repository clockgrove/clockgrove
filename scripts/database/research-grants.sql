-- Fixture staging only, after migration. Queue consumers have no participant context
-- when they locate a turn, recheck membership or sweep lost attempts.
-- Rebuild direct privileges on every deploy, including grants left by earlier
-- revisions. Revoking table privileges also clears their column grants.
REVOKE ALL ON SCHEMA clockgrove, clockgrove_mcp, clockgrove_management, clockgrove_birth
  FROM clockgrove_research_executor;
REVOKE ALL ON ALL TABLES IN SCHEMA clockgrove, clockgrove_mcp, clockgrove_management, clockgrove_birth
  FROM clockgrove_research_executor;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA clockgrove, clockgrove_mcp, clockgrove_management, clockgrove_birth
  FROM clockgrove_research_executor;
REVOKE ALL ON ALL ROUTINES IN SCHEMA clockgrove, clockgrove_mcp, clockgrove_management, clockgrove_birth
  FROM clockgrove_research_executor;

GRANT USAGE ON SCHEMA clockgrove TO clockgrove_research_executor;
GRANT EXECUTE ON FUNCTION
  clockgrove.admit_preview_activity(text,text,text),
  clockgrove.effect_muted(text,text,text,text),
  clockgrove.runtime_activation_authorized(text,text,text,text,text),
  clockgrove.runtime_conversation_participant(text,text),
  clockgrove.mcp_install_authorized(text,text,text,text),
  clockgrove.runtime_tenant_id(), clockgrove.runtime_principal_id(),
  clockgrove.has_runtime_context(text), clockgrove.privacy_allows(text),
  clockgrove.runtime_can_access(text,text)
TO clockgrove_research_executor;

GRANT SELECT(tenant_id,world_id,timeline_id,actor_id,allow_model,configurations)
  ON clockgrove.actor_activation_policies TO clockgrove_research_executor;
GRANT SELECT(tenant_id,world_id,timeline_id,space_id,actor_id,principal_id,session_id,message_id,
             leader,status,has_reservation,configuration_id)
  ON clockgrove.actor_activations TO clockgrove_research_executor;
GRANT SELECT(tenant_id,world_id,timeline_id,space_id,run_id,actor_id,principal_id,session_id,input_message_id)
  ON clockgrove.agent_runs TO clockgrove_research_executor;
GRANT SELECT(tenant_id,session_id,principal_id,persona_id)
  ON clockgrove.conversation_participants TO clockgrove_research_executor;
GRANT SELECT(tenant_id,world_id,timeline_id,space_id,partition_id,session_id,actor_id,state,voice_mode)
  ON clockgrove.conversation_sessions TO clockgrove_research_executor;
GRANT SELECT(tenant_id,world_id,timeline_id,session_id,message_id,run_id,actor_id,principal_id,persona_id,
             phase,updated_at,research_reserved_microusd,research_released_microusd,research_max_cost_microusd)
  ON clockgrove.conversation_turn_fibers TO clockgrove_research_executor;
GRANT SELECT(tenant_id,world_id,timeline_id,installation_id,binding)
  ON clockgrove.mcp_bindings TO clockgrove_research_executor;
GRANT SELECT(tenant_id,world_id,timeline_id,space_id,installation_id,owner_principal_id,url,status,snapshot,reviews,drifted)
  ON clockgrove.mcp_installations TO clockgrove_research_executor;
GRANT SELECT(tenant_id,world_id,timeline_id,installation_id,scope,disabled)
  ON clockgrove.mcp_read_switches TO clockgrove_research_executor;
GRANT SELECT(tenant_id,world_id,timeline_id,partition_id,space_id,stream_id)
  ON clockgrove.streams TO clockgrove_research_executor;
GRANT SELECT(tenant_id,world_id,timeline_id,partition_id,space_id)
  ON clockgrove.timeline_partitions TO clockgrove_research_executor;
GRANT SELECT(tenant_id,world_id,timeline_id,kind)
  ON clockgrove.timelines TO clockgrove_research_executor;
GRANT SELECT(tenant_id,world_id,timeline_id,space_id,membership_id,principal_id,persona_id,roles,grants,
             privacy_ceiling,committed_at,revoked_at)
  ON clockgrove.world_memberships TO clockgrove_research_executor;
GRANT SELECT(tenant_id,world_id,lifecycle_status)
  ON clockgrove.worlds TO clockgrove_research_executor;

DO $$
DECLARE
  relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY[
    'actor_activation_policies','actor_activations','agent_runs','conversation_participants',
    'conversation_sessions','conversation_turn_fibers','mcp_bindings','mcp_installations',
    'mcp_read_switches','streams','timeline_partitions','timelines','world_memberships','worlds'
  ] LOOP
    EXECUTE format('DROP POLICY IF EXISTS research_read ON clockgrove.%I', relation);
    EXECUTE format('CREATE POLICY research_read ON clockgrove.%I FOR SELECT TO clockgrove_research_executor USING (true)', relation);
  END LOOP;
  FOREACH relation IN ARRAY ARRAY[
    'effect_intents','effect_attempts','mcp_read_turn_budgets','mcp_read_admissions','mcp_read_retry_refusals'
  ] LOOP
    EXECUTE format('DROP POLICY IF EXISTS research_ledger ON clockgrove.%I', relation);
    EXECUTE format('CREATE POLICY research_ledger ON clockgrove.%I TO clockgrove_research_executor USING (true)', relation);
  END LOOP;
END $$;

-- FOR UPDATE requires UPDATE on at least one column. The lock must never mutate a turn.
GRANT UPDATE(research_reserved_microusd) ON clockgrove.conversation_turn_fibers TO clockgrove_research_executor;
DROP POLICY IF EXISTS research_lock ON clockgrove.conversation_turn_fibers;
CREATE POLICY research_lock ON clockgrove.conversation_turn_fibers FOR UPDATE TO clockgrove_research_executor USING (true);
DROP POLICY IF EXISTS research_no_mutation ON clockgrove.conversation_turn_fibers;
CREATE POLICY research_no_mutation ON clockgrove.conversation_turn_fibers AS RESTRICTIVE FOR UPDATE TO clockgrove_research_executor WITH CHECK (false);

GRANT SELECT, INSERT ON clockgrove.effect_intents, clockgrove.effect_attempts,
  clockgrove.mcp_read_turn_budgets, clockgrove.mcp_read_admissions, clockgrove.effect_approvals,
  clockgrove.event_dispatches, clockgrove.artifact_data_keys, clockgrove.artifact_references
  TO clockgrove_research_executor;
GRANT INSERT ON clockgrove.mcp_read_retry_refusals TO clockgrove_research_executor;
GRANT UPDATE(disposition,outcome_code,ended_at) ON clockgrove.effect_intents TO clockgrove_research_executor;
GRANT UPDATE(disposition,outcome_code,ended_at,result_artifact_id,cost_microusd,heartbeat_at)
  ON clockgrove.effect_attempts TO clockgrove_research_executor;
GRANT UPDATE(calls,reserved_microusd,reserved_time_ms,reserved_output_bytes)
  ON clockgrove.mcp_read_turn_budgets TO clockgrove_research_executor;
GRANT UPDATE(state,consumed_by) ON clockgrove.effect_approvals TO clockgrove_research_executor;
DROP POLICY IF EXISTS research_approval ON clockgrove.effect_approvals;
CREATE POLICY research_approval ON clockgrove.effect_approvals TO clockgrove_research_executor
  USING (true) WITH CHECK (state IN ('pending','expired','consumed'));

GRANT UPDATE(dead_letter_class,dead_lettered_at) ON clockgrove.event_dispatches TO clockgrove_research_executor;
DROP POLICY IF EXISTS research_dispatch ON clockgrove.event_dispatches;
CREATE POLICY research_dispatch ON clockgrove.event_dispatches TO clockgrove_research_executor
  USING (channel='external-effects' AND privacy_class='conversation');
DROP POLICY IF EXISTS research_channel ON clockgrove.event_dispatches;
CREATE POLICY research_channel ON clockgrove.event_dispatches AS RESTRICTIVE TO clockgrove_research_executor
  USING (channel='external-effects' AND privacy_class='conversation');

-- The effect guards validate artifact scope and encryption outside the participant transaction.
GRANT SELECT ON clockgrove.artifact_tombstones TO clockgrove_research_executor;
DROP POLICY IF EXISTS research_artifact ON clockgrove.artifact_references;
CREATE POLICY research_artifact ON clockgrove.artifact_references FOR SELECT TO clockgrove_research_executor
  USING (privacy_class='conversation' AND encryption='aes-256-gcm-v1');

-- Participant context may admit unrelated privacy classes through the shared
-- permissive policies. Bound both reads and writes independently of context.
DROP POLICY IF EXISTS research_artifact_only ON clockgrove.artifact_references;
CREATE POLICY research_artifact_only ON clockgrove.artifact_references AS RESTRICTIVE TO clockgrove_research_executor
  USING (privacy_class='conversation' AND encryption='aes-256-gcm-v1');
DROP POLICY IF EXISTS research_keys_only ON clockgrove.artifact_data_keys;
CREATE POLICY research_keys_only ON clockgrove.artifact_data_keys AS RESTRICTIVE TO clockgrove_research_executor
  USING (privacy_class='conversation');
DROP POLICY IF EXISTS research_tombstones_only ON clockgrove.artifact_tombstones;
CREATE POLICY research_tombstones_only ON clockgrove.artifact_tombstones AS RESTRICTIVE TO clockgrove_research_executor
  USING (privacy_class='conversation');

-- The journal timestamp needs every privacy class, but only the research event's
-- payload is read. The migration owner's view projects just the partition clock.
CREATE OR REPLACE VIEW clockgrove.research_partition_clock AS
  SELECT tenant_id, world_id, timeline_id, partition_id, max(simulation_time) AS simulation_time
  FROM clockgrove.journal_events GROUP BY tenant_id, world_id, timeline_id, partition_id;
GRANT SELECT ON clockgrove.research_partition_clock TO clockgrove_research_executor;
GRANT SELECT(tenant_id,world_id,timeline_id,partition_id,space_id,event_id,payload_hash,payload,privacy_class,correlation_id)
  ON clockgrove.journal_events TO clockgrove_research_executor;
DROP POLICY IF EXISTS research_events ON clockgrove.journal_events;
CREATE POLICY research_events ON clockgrove.journal_events FOR SELECT TO clockgrove_research_executor
  USING (event_type='McpReadRequested' AND privacy_class='conversation' AND event_id LIKE 'trusted:research:%');
DROP POLICY IF EXISTS research_events_only ON clockgrove.journal_events;
CREATE POLICY research_events_only ON clockgrove.journal_events AS RESTRICTIVE FOR SELECT TO clockgrove_research_executor
  USING (event_type='McpReadRequested' AND privacy_class='conversation' AND event_id LIKE 'trusted:research:%');

-- Human recovery locks only the installed operator's membership, without giving
-- the runtime direct access to any column, including on previously deployed worlds.
REVOKE ALL ON clockgrove.world_memberships FROM clockgrove_runtime;
DROP POLICY IF EXISTS recovery_operator ON clockgrove.world_memberships;
CREATE OR REPLACE FUNCTION clockgrove.recovery_operator(t text,w text,tl text,s text)
RETURNS TABLE (tenant_id text,world_id text,timeline_id text,space_id text,membership_id text,
               principal_id text,persona_id text,roles text[],grants text[],privacy_ceiling jsonb)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.membership_id,
         m.principal_id,m.persona_id,m.roles,m.grants,m.privacy_ceiling
    FROM clockgrove.world_memberships m
   WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id)=(t,w,tl,s)
     AND clockgrove.runtime_can_access(t,'conversation')
     AND m.principal_id=clockgrove.runtime_principal_id()
     AND w=current_setting('app.world_id',true)
     AND tl=current_setting('app.timeline_id',true)
     AND s=current_setting('app.space_id',true)
     AND clockgrove.membership_in_force(m)
     AND m.principal_id NOT LIKE 'system:%' AND NOT ('actor'=ANY(m.roles))
     AND 'runtime:world-operate'=ANY(m.grants)
     AND m.privacy_ceiling->'allowedCategories' ? 'conversation'
   FOR SHARE OF m
$$;
REVOKE ALL ON FUNCTION clockgrove.recovery_operator(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.recovery_operator(text,text,text,text) TO clockgrove_runtime;

-- The existing attempt policy follows visible intents. The resolution trigger locks
-- the uncertain intent and verifies that the supplied attempt is also uncertain.
GRANT UPDATE(effect_id) ON clockgrove.effect_intents TO clockgrove_runtime;
DROP POLICY IF EXISTS recovery_operator ON clockgrove.effect_intents;
CREATE POLICY recovery_operator ON clockgrove.effect_intents TO clockgrove_runtime
  USING (disposition='uncertain' AND EXISTS (
    SELECT 1 FROM clockgrove.recovery_operator(effect_intents.tenant_id,effect_intents.world_id,
      effect_intents.timeline_id,effect_intents.space_id)))
  WITH CHECK (false);

GRANT INSERT(tenant_id,world_id,timeline_id,effect_id,space_id,attempt_id,resolved_by,disposition)
  ON clockgrove.effect_resolutions TO clockgrove_runtime;
DROP POLICY IF EXISTS recovery_operator ON clockgrove.effect_resolutions;
CREATE POLICY recovery_operator ON clockgrove.effect_resolutions TO clockgrove_runtime
  USING (EXISTS (
    SELECT 1 FROM clockgrove.recovery_operator(effect_resolutions.tenant_id,effect_resolutions.world_id,
      effect_resolutions.timeline_id,effect_resolutions.space_id)))
  WITH CHECK (resolved_by=clockgrove.runtime_principal_id() AND EXISTS (
    SELECT 1 FROM clockgrove.recovery_operator(effect_resolutions.tenant_id,effect_resolutions.world_id,
      effect_resolutions.timeline_id,effect_resolutions.space_id)));
