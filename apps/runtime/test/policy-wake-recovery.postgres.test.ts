// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 20
// test-claim: A reconfigured policy wake replays a committed command or falls back to cognition
//   when only its evaluation was sealed.
import { encodeCanonicalNode, worldStateHash } from "@clockgrove/application";
import { expect, it } from "vitest";
import {
  ACTOR,
  adoptStayPolicy,
  configurePolicyWake,
  grantPolicyAccess,
  MEMBER,
} from "./policy-wake-fixture.js";
import { decodeStored, storedState } from "./stored-state.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/policy-wake-recovery.postgres.test.ts";

it("recovers a reconfigured wake according to whether its policy command committed", async () => {
  if (!isNativeWorldOwnerChild()) {
    process.env.NATIVE_POLICY_SHADOW_SCRIPT = JSON.stringify([
      { kind: "answer", answer: { type: "choice", label: "stay:", confidence: 1 } },
    ]);
    await runNativeWorldOwnerProcess(FILE, "policy-shadow", { prepare: grantPolicyAccess });
    return;
  }
  await withNativeWorldOwner(async (owner) => {
    const { configuration, post } = await configurePolicyWake(owner);
    const policy = { allowModel: true, modelBudget: 20 };
    await adoptStayPolicy(owner);
    const script = async (enabled: boolean) =>
      owner.withSqlClient(async (client) => {
        const { rows } = await client.query(
          `SELECT partition_id,${storedState()} AS stored FROM clockgrove.partition_states`,
        );
        for (const row of rows as { partition_id: string; stored: unknown }[]) {
          const document = decodeStored(row.stored);
          const state = {
            ...document.state,
            entities: document.state.entities.map((entity) => {
              if (entity.objectId !== ACTOR) return entity;
              const { scriptedConversationLines: _lines, ...ordinary } = entity;
              return enabled
                ? { ...ordinary, scriptedConversationLines: ["Authored fallback"] }
                : ordinary;
            }),
          };
          const actor = state.entities.find((entity) => entity.objectId === ACTOR);
          await client.query(
            "UPDATE clockgrove.partition_state_rows SET value=$1 WHERE partition_id=$2 AND collection='thing' AND row_key=$3",
            [JSON.stringify(encodeCanonicalNode(actor)), row.partition_id, ACTOR],
          );
          await client.query(
            "UPDATE clockgrove.partition_states SET state_hash=$1 WHERE partition_id=$2",
            [worldStateHash(state), row.partition_id],
          );
        }
      });
    // A sequence increment survives the transaction rolled back by the injected failure.
    await owner.sql(`CREATE SEQUENCE clockgrove.policy_fault_hits;
      CREATE FUNCTION clockgrove.fail_policy_wake() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
      BEGIN PERFORM nextval('clockgrove.policy_fault_hits'); RAISE EXCEPTION 'injected policy wake interruption'; END $$`);
    for (const committed of [false, true]) {
      const root = committed ? "reconfigured-after-commit" : "reconfigured-before-commit";
      if (committed) await post("configure", { configuration, policy });
      const delivery = {
        wake: {
          configurationId: configuration.id,
          causalRoot: root,
          reason: { kind: "heartbeat", heartbeatId: configuration.id },
          evidence: root,
        },
      };
      const wake = () =>
        owner.request(
          "/v1/runtime/activations/wake",
          {
            version: 1,
            scope: owner.scope,
            actorId: ACTOR,
            ...delivery,
          },
          MEMBER,
        );
      const table = committed ? "conversation_turn_fibers" : "command_receipts";
      const trigger = committed
        ? "BEFORE UPDATE ON clockgrove.conversation_turn_fibers FOR EACH ROW WHEN (OLD.phase='model_running' AND NEW.phase='proposal_validating')"
        : "BEFORE INSERT ON clockgrove.command_receipts FOR EACH ROW WHEN (NEW.command_id LIKE 'policy-command:%')";
      await owner.sql(`ALTER SEQUENCE clockgrove.policy_fault_hits RESTART;
        CREATE TRIGGER fail_policy_wake ${trigger} EXECUTE FUNCTION clockgrove.fail_policy_wake()`);
      const snapshot = async () =>
        JSON.parse(
          await owner.sql(`WITH wake AS (
          SELECT * FROM clockgrove.actor_activations WHERE causal_root='${root}'
        ), steps AS (
          SELECT s.kind,s.status,s.evaluation_id FROM wake a JOIN clockgrove.agent_runs r
            ON (r.tenant_id,r.session_id,r.input_message_id)=(a.tenant_id,a.session_id,a.message_id)
          JOIN clockgrove.run_steps s ON (s.tenant_id,s.run_id)=(r.tenant_id,r.run_id)
          WHERE s.kind IN ('commit','model_attempt','policy_evaluation','policy_shadow')
        ), command AS (
          SELECT replace(evaluation_id,'policy-evaluation:','policy-command:') AS command_id
          FROM steps WHERE kind='policy_evaluation'
        )
        SELECT json_build_object(
          'fault', (SELECT is_called FROM clockgrove.policy_fault_hits),
          'status', a.status, 'phase', f.phase, 'attempt', f.attempt,
          'steps', (SELECT json_agg(kind || ':' || status ORDER BY kind,status) FROM steps),
          'receipts', (SELECT count(*) FROM clockgrove.command_receipts JOIN command USING(command_id) WHERE status='committed'),
          'events', (SELECT count(*) FROM clockgrove.events JOIN command USING(command_id) WHERE event_type='routine.selected'),
          'reads', (SELECT count(*) FROM clockgrove.decision_cognition_reads JOIN command USING(command_id)))
        FROM wake a JOIN clockgrove.conversation_turn_fibers f USING (tenant_id,session_id,message_id)`),
        );
      const effects = committed ? 1 : 0;
      const evidence = ["policy_evaluation:succeeded", "policy_shadow:succeeded"];
      const physical = { fault: true, receipts: effects, events: effects, reads: effects };
      await script(true);
      await wake();
      await expect.poll(snapshot).toEqual({
        ...physical,
        status: "pending",
        phase: "model_running",
        attempt: 1,
        steps: evidence,
      });
      await script(committed);
      await owner.replace(true);
      await post("configure", {
        configuration: { ...configuration, compiledRoutine: "escalate" },
        policy,
      });
      await owner.sql(`DROP TRIGGER fail_policy_wake ON clockgrove.${table}`);
      await owner.clock.advance(60_001);
      expect((await wake()).status).toBe(200);
      await expect.poll(snapshot).toEqual({
        ...physical,
        status: "completed",
        phase: "completed",
        attempt: 2,
        steps: ["commit:succeeded", ...(committed ? [] : ["model_attempt:succeeded"]), ...evidence],
      });
    }
  });
}, 120_000);
