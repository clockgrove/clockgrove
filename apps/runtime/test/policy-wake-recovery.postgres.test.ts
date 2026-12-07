import { readFile } from "node:fs/promises";
import { decodeCanonicalNode } from "@clockgrove/application";
import {
  type DocumentChangeReceipt,
  decodeBrowserScope,
  decodeConversationSession,
  decodeOpaqueId,
  type SimTimeMs,
} from "@clockgrove/contracts";
import { PostgreSqlPolicyBindings } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/policy-wake-recovery.postgres.test.ts";
const ACTOR = "fixture.keeper";
const MEMBER = "local-reader-session";

it("recovers the sealed policy answer after owner loss and activation reconfiguration", async () => {
  if (!isNativeWorldOwnerChild()) {
    process.env.NATIVE_POLICY_SHADOW_SCRIPT = JSON.stringify([
      { kind: "answer", answer: { type: "choice", label: "stay:", confidence: 1 } },
    ]);
    await runNativeWorldOwnerProcess(FILE, "policy-shadow", {
      prepare: async (fixture) => {
        const { truthOf } = await import("./world-fixture.js");
        await truthOf(fixture)(
          `UPDATE clockgrove.world_memberships SET grants = ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-observe','runtime:world-inspect','runtime:actor-govern','runtime:world-command'])), privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation","private_cognition","operator_evidence"]}'`,
        );
      },
    });
    return;
  }
  await withNativeWorldOwner(async (owner) => {
    const created = await owner.request(
      "/v1/runtime/conversations/create",
      { version: 1, ...owner.scope, actorId: ACTOR },
      MEMBER,
    );
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const sessionId = decodeConversationSession(created.body).sessionId;
    const configuration = {
      id: "policy",
      sessionId,
      kind: "heartbeat",
      nextWakeAt: null,
      intervalMs: null,
      input: "Consider the changed world",
      priority: 1,
      enabled: true,
      compiledRoutine: "policy",
    };
    const post = async (op: string, fields: object) => {
      const response = await owner.request(
        `/v1/runtime/activations/${op}`,
        { version: 1, scope: owner.scope, actorId: ACTOR, ...fields },
        MEMBER,
      );
      expect(response.status, JSON.stringify({ body: response.body, logs: owner.logs() })).toBe(
        200,
      );
      return response.body;
    };
    await post("configure", { configuration, policy: { allowModel: true, modelBudget: 20 } });
    const source = await readFile(
      new URL(
        "../../../packages/kernel/test/fixtures/compiled-policy/skills/snack-dish/SKILL.md",
        import.meta.url,
      ),
      "utf8",
    );
    const table = {
      schemaVersion: 1,
      inputs: [{ kind: "need", name: "appetite", feature: "hunger", bands: ["0", "1", "2", "3"] }],
      rules: [
        { when: [{ field: "appetite", band: "0" }], proposal: { kind: "stay" } },
        { when: [{ field: "appetite", band: "1" }], proposal: { kind: "stay" } },
        { when: [{ field: "appetite", band: "2" }], proposal: { kind: "stay" } },
        { when: [{ field: "appetite", band: "3" }], proposal: { kind: "stay" } },
      ],
      fallback: "return-to-cognition",
    };
    const content =
      source.slice(0, source.indexOf("```json")) + "```json\n" + JSON.stringify(table) + "\n```\n";
    const changed = await owner.request("/v1/runtime/actor-documents/change", {
      version: 1,
      ...owner.scope,
      actorId: ACTOR,
      changeSetId: "wake-source",
      operations: [{ op: "create", path: "skills/policy/SKILL.md", content }],
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    const documentId = (changed.body as DocumentChangeReceipt).documents[0]!.documentId;
    const scope = decodeBrowserScope(owner.scope);
    const now = BigInt(
      await owner.sql("SELECT simulation_time FROM clockgrove.partition_states LIMIT 1"),
    );
    const adopted = await owner.withSqlClient((client) =>
      new PostgreSqlPolicyBindings(client).adopt({
        scope: { ...scope, actorId: decodeOpaqueId(ACTOR, "ObjectId") },
        bindingId: "wake-binding",
        sourceDocumentId: documentId,
        sourceVersion: 1,
        adoptedAt: now as SimTimeMs,
        grantedCapabilities: ["perception.list"],
      }),
    );
    expect(adopted.status).toBe("adopted");
    // Reconfiguration takes effect between the settled physical command and the actor's reply.
    const actor = (op: string, fields: object = {}) =>
      owner.request("/actor-agent", {
        version: 1,
        scope: owner.scope,
        actorId: ACTOR,
        op,
        ...fields,
      });
    expect((await actor("fault", { phase: "break:policy_command_settled" })).status).toBe(200);
    const delivery = {
      wake: {
        configurationId: "policy",
        causalRoot: "reconfigured-after-commit",
        reason: { kind: "heartbeat", heartbeatId: "policy" },
        evidence: "reconfigured-after-commit",
      },
    };
    const interrupted = owner.request(
      "/v1/runtime/activations/wake",
      { version: 1, scope: owner.scope, actorId: ACTOR, ...delivery },
      MEMBER,
    );
    await expect.poll(async () => (await actor("arming")).body).toMatchObject({ held: true });
    await post("configure", {
      configuration: { ...configuration, compiledRoutine: "escalate" },
      policy: { allowModel: true, modelBudget: 20 },
    });
    const results = await Promise.allSettled([actor("release"), interrupted]);
    // Aborting the owner can close either in-flight HTTP request before its response is flushed.
    for (const result of results) {
      if (result.status === "rejected")
        expect(String(result.reason)).toContain("injected turn fault");
    }
    await post("wake", delivery);
    await expect
      .poll(() =>
        owner.sql(
          "SELECT status FROM clockgrove.actor_activations WHERE causal_root='reconfigured-after-commit'",
        ),
      )
      .toBe("completed");
    const physical = await owner.sql(
      `SELECT f.attempt, count(receipt.command_id)
       FROM clockgrove.actor_activations a JOIN clockgrove.conversation_turn_fibers f USING(tenant_id,session_id,message_id)
       JOIN clockgrove.agent_runs r ON (r.tenant_id,r.session_id,r.input_message_id)=(a.tenant_id,a.session_id,a.message_id)
       JOIN clockgrove.run_steps s ON (s.tenant_id,s.run_id)=(r.tenant_id,r.run_id) AND s.kind='policy_evaluation'
       JOIN clockgrove.command_receipts receipt ON receipt.tenant_id=a.tenant_id
         AND receipt.command_id=replace(s.evaluation_id,'policy-evaluation:','policy-command:') AND receipt.status='committed'
       WHERE a.causal_root='reconfigured-after-commit' GROUP BY f.attempt`,
    );
    const [attempts, commands] = physical.split("|").map(Number);
    expect(attempts).toBeGreaterThan(1);
    expect(commands).toBe(1);
    const recovered = await owner.sql(
      `SELECT s.kind,count(*) FROM clockgrove.actor_activations a
       JOIN clockgrove.agent_runs r ON (r.tenant_id,r.session_id,r.input_message_id)=(a.tenant_id,a.session_id,a.message_id)
       JOIN clockgrove.run_steps s ON (s.tenant_id,s.run_id)=(r.tenant_id,r.run_id)
       WHERE a.causal_root='reconfigured-after-commit' AND s.kind IN ('model_attempt','policy_evaluation','policy_shadow')
       GROUP BY s.kind ORDER BY s.kind`,
    );
    expect(recovered.split("\n")).toEqual(["policy_evaluation|1", "policy_shadow|1"]);
  });
}, 60_000);
