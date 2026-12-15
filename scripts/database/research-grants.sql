-- Fixture staging only, after migration. Queue consumers have no participant context
-- when they locate a turn, recheck membership or sweep lost attempts.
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

DO $$
DECLARE
  relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY[
    'actor_activation_policies','actor_activations','agent_runs','conversation_participants',
    'conversation_sessions','conversation_turn_fibers','mcp_bindings','mcp_installations',
    'mcp_read_switches','streams','timeline_partitions','timelines','world_memberships','worlds'
  ] LOOP
    EXECUTE format('GRANT SELECT ON clockgrove.%I TO clockgrove_research_executor', relation);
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

-- The journal timestamp needs every privacy class, but only the research event's
-- payload is read. The migration owner's view projects just the partition clock.
CREATE OR REPLACE VIEW clockgrove.research_partition_clock AS
  SELECT tenant_id, world_id, timeline_id, partition_id, max(simulation_time) AS simulation_time
  FROM clockgrove.events GROUP BY tenant_id, world_id, timeline_id, partition_id;
GRANT SELECT ON clockgrove.research_partition_clock TO clockgrove_research_executor;
GRANT SELECT(tenant_id,world_id,timeline_id,partition_id,space_id,event_id,payload_hash,payload,privacy_class,correlation_id)
  ON clockgrove.events TO clockgrove_research_executor;
DROP POLICY IF EXISTS research_events ON clockgrove.events;
CREATE POLICY research_events ON clockgrove.events FOR SELECT TO clockgrove_research_executor
  USING (event_type='McpReadRequested' AND privacy_class='conversation' AND event_id LIKE 'trusted:research:%');
DROP POLICY IF EXISTS research_events_only ON clockgrove.events;
CREATE POLICY research_events_only ON clockgrove.events AS RESTRICTIVE FOR SELECT TO clockgrove_research_executor
  USING (event_type='McpReadRequested' AND privacy_class='conversation' AND event_id LIKE 'trusted:research:%');
