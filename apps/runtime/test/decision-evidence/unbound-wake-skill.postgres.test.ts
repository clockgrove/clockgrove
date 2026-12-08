import type { DeclaredWakeRoutine } from "@clockgrove/contracts";
import { sha256Hex } from "@clockgrove/kernel";
import { expect, it } from "vitest";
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
      triageAnswer("full_turn"),
      triageAnswer("cant_tell"),
    ]);
    return;
  }
  await withNativeWorldOwner(async (owner) => {
    const { wake } = await configurePolicyWake(owner);
    const governed = governedWakeSkill(owner, ACTOR);
    const skill = (await staySkillTemplate())(["0", "1", "2", "3"]);
    const run = (id: string) => wake(id, "Inspect the declared situation");
    await run("empty-menu");
    const path = "skills/first/SKILL.md";
    const first = await governed.create(path, skill, "first-source");
    await run("single-vote");
    await run("disagreeing-vote");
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
      "full_turn",
      "cant_tell",
    ]);
    expect(records.map((row) => Boolean(row.routine))).toEqual([false, true, true, false]);
    const declared = records[1]!.routine!;
    expect(declared.source).toEqual({
      documentId: first,
      path,
      version: 1,
      sourceHash: sha256Hex(new TextEncoder().encode(skill)),
    });
    expect(declared.proposal).toEqual({ kind: "stay" });
    expect(declared.inputs.map((f) => f.name)).toEqual(["appetite"]);
    expect(records[2]!.routine).toEqual(declared);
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
    expect(menus.map((menu) => menu.length)).toEqual([0, 1, 1, 0]);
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
    ).toBe("4");
  });
}, 120000);
