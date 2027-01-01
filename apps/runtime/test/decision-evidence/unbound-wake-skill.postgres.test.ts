// test-tier: 2
// test-seconds: 15
// test-claim: A single eligible unbound skill can receive a typed native vote and a disagreeing
//   vote removes the actor from consolidation admission.
// test-reason: Owner decision, 2026-12-23: proven every night, not before each merge.

import { openConsolidation } from "@clockgrove/application";
import {
  type DeclaredWakeRoutine,
  decodeBrowserScope,
  decodeOpaqueId,
} from "@clockgrove/contracts";
import {
  consolidationSlot,
  DEFAULT_BELIEF_POLICY,
  DEFAULT_CONSOLIDATION_POLICY,
  sha256Hex,
} from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { consolidationStoreFor } from "../../src/consolidation.js";
import { currentWakeCapabilities } from "../../src/mcp-actor-capabilities.js";
import {
  ACTOR,
  configurePolicyWake,
  governedWakeSkill,
  runTriageFixture,
  staySkillTemplate,
  triageAnswer,
} from "../policy-wake-fixture.js";
import { isNativeWorldOwnerChild, withNativeWorldOwner } from "../world-owner/native-harness.js";

const file = "apps/runtime/test/decision-evidence/unbound-wake-skill.postgres.test.ts";
it("observes a sole governed rule on public policy wakes, including nonagreeing answers, without dispatching it", async () => {
  if (!isNativeWorldOwnerChild()) {
    await runTriageFixture(file, [
      triageAnswer("cant_tell"),
      triageAnswer("compiled_routine"),
      triageAnswer("compiled_routine"),
      triageAnswer("compiled_routine"),
      triageAnswer("full_turn"),
      triageAnswer("cant_tell"),
      triageAnswer("cant_tell"),
      triageAnswer("compiled_routine"),
    ]);
    return;
  }
  await withNativeWorldOwner(async (owner) => {
    const { wake, post, configuration } = await configurePolicyWake(owner);
    const governed = governedWakeSkill(owner, ACTOR);
    const skill = (await staySkillTemplate())(["0", "1", "2", "3"]);
    const run = (id: string) => wake(id, "Inspect the declared situation");
    await run("empty-menu");
    const path = "skills/first/SKILL.md";
    const first = await governed.create(path, skill, "first-source");
    await run("single-vote");
    await run("repeat-one");
    await run("repeat-two");
    const policy = {
      ...DEFAULT_CONSOLIDATION_POLICY,
      distillationWindow: 3,
      distillationMinimumChoices: 2,
    };
    const time = Number(owner.world.birth.state.simulationTime);
    const due = (options = policy) =>
      owner.withSqlClient((client) =>
        // Probe real admission repeatedly without consuming the votes or budget.
        consolidationStoreFor(
          {
            query: (sql, values) => client.query(sql === "COMMIT" ? "ROLLBACK" : sql, values),
          },
          "local",
        ).openDue(
          owner.scope,
          [ACTOR],
          consolidationSlot(time, options),
          time,
          1,
          options,
          new AbortController().signal,
        ),
      );
    expect(await due()).toEqual([
      { job: expect.objectContaining({ actorId: ACTOR }), recover: false },
    ]);
    const revoked = (capabilities: string[]) =>
      post("configure", {
        configuration,
        policy: { allowModel: true, modelBudget: 20, revokedCapabilities: capabilities },
      });
    const opening = (options = policy) =>
      owner.withSqlClient((client) =>
        openConsolidation(
          {
            store: consolidationStoreFor(client, "local"),
            policy: options,
            beliefPolicy: DEFAULT_BELIEF_POLICY,
            decider: undefined,
          },
          { scope: { ...owner.scope, actorId: ACTOR }, simulationTime: time },
        ),
      );
    await revoked(["perception.list"]);
    expect(await due()).toEqual([]);
    expect(await opening()).toEqual({ status: "not-due" });
    await revoked([]);
    expect(await due()).toEqual([
      { job: expect.objectContaining({ actorId: ACTOR }), recover: false },
    ]);
    await run("disagreeing-vote");
    expect(await due()).toEqual([]);
    const scope = decodeBrowserScope(owner.scope);
    const principalId = decodeOpaqueId(
      await owner.sql(
        "SELECT principal_id FROM clockgrove.actor_activations ORDER BY causal_root LIMIT 1",
      ),
      "PrincipalId",
    );
    const grants = (actorId: string) =>
      owner.withSqlClient((client) =>
        currentWakeCapabilities(
          client,
          "local",
          scope,
          actorId,
          configuration.sessionId,
          principalId,
        ),
      );
    expect(await grants(ACTOR)).toContain("perception.list");
    expect(await grants("fixture.keeper")).toBeUndefined();
    await post("configure", {
      configuration,
      policy: { allowModel: true, modelBudget: 20, revokedCapabilities: ["perception.list"] },
    });
    expect(await grants(ACTOR)).not.toContain("perception.list");
    await run("revoked-vote");
    await post("configure", {
      configuration,
      policy: { allowModel: true, modelBudget: 20, revokedCapabilities: [] },
    });
    await governed.create("skills/second/SKILL.md", skill, "second-source");
    await run("ambiguous-menu");
    const records = await owner.withSqlClient(
      async (c) =>
        (
          await c.query(
            "SELECT payload->>'choice' AS choice,payload->'inputSnapshot'->'declaredRoutine' AS routine FROM clockgrove.events WHERE event_type='WakeTriageRecorded' ORDER BY transaction_id,journal_position",
          )
        ).rows as { choice: string; routine: DeclaredWakeRoutine | null }[],
    );
    expect(records.map((row) => row.choice)).toEqual([
      "cant_tell",
      "compiled_routine",
      "compiled_routine",
      "compiled_routine",
      "full_turn",
      "cant_tell",
      "cant_tell",
    ]);
    expect(records.map((row) => Boolean(row.routine))).toEqual([
      false,
      true,
      true,
      true,
      true,
      false,
      false,
    ]);
    const declared = records[1]!.routine!;
    expect(declared.source).toEqual({
      documentId: first,
      path,
      version: 1,
      sourceHash: sha256Hex(new TextEncoder().encode(skill)),
    });
    expect(declared.proposal).toEqual({ kind: "stay" });
    expect(declared.inputs.map((f) => f.name)).toEqual(["appetite"]);
    expect(records[4]!.routine).toEqual(declared);
    const requests = (
      await owner.request("/actor-agent", {
        op: "triage-requests",
        scope: owner.scope,
        actorId: ACTOR,
      })
    ).body as { state: string; options: Record<string, string> }[];
    const menus = requests.map((q) =>
      JSON.parse(q.state.split("exists):\n")[1]!.split("\nWake input")[0]!),
    );
    expect(menus.map((menu) => menu.length)).toEqual([0, 1, 1, 1, 1, 0, 0]);
    expect(menus[1]).toMatchObject([
      {
        id: first,
        version: 1,
        ruleIndex: declared.ruleIndex,
        proposal: declared.proposal,
        observed: [
          { value: declared.inputManifest.values.appetite, band: String(declared.ruleIndex) },
        ],
      },
    ]);
    expect(await owner.sql("SELECT count(*) FROM clockgrove.actor_policy_bindings")).toBe("0");
    expect(
      await owner.sql(
        "SELECT count(*) FROM clockgrove.run_steps WHERE kind='model_attempt' AND status='succeeded'",
      ),
    ).toBe("7");
    const archive = async (skillPath: string, changeSetId: string) => {
      const result = await owner.request("/v1/runtime/actor-documents/change", {
        version: 1,
        ...owner.scope,
        actorId: ACTOR,
        changeSetId,
        operations: [{ op: "archive", path: skillPath, expectedVersion: 1 }],
      });
      expect(result.status).toBe(200);
    };
    await archive("skills/second/SKILL.md", "remove-ambiguous-source");
    await run("current-head");
    const single = { ...policy, distillationWindow: 1, distillationMinimumChoices: 1 };
    expect(await due(single)).toEqual([
      { job: expect.objectContaining({ actorId: ACTOR }), recover: false },
    ]);
    await archive(path, "archive-trained-source");
    expect(await due(single)).toEqual([]);
    expect(await opening(single)).toEqual({ status: "not-due" });
    expect(await owner.sql("SELECT count(*) FROM clockgrove.consolidation_jobs")).toBe("0");
  });
}, 120000);
