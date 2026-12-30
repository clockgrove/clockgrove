// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: A living guest gets actionable advice and the owner retains the model outcome and exact refusal, even when admission throws or a mode, hook or copy stops the call.
import { AiSdkDecisionAdapter, decisionAlias, installLocalSpend } from "@clockgrove/model-gateway";
import { expect, it } from "vitest";
import { localSpend } from "../local/spend.js";
import { plain } from "../src/guest-tools/outcomes.js";
import { decisionWords } from "../src/visitor-referee.js";
import { adminSql } from "./admin-sql.js";
import { guestWorlds, journalOf, scratch, type World } from "./guest-shared-world.js";

async function player(host: World) {
  const { token } = (await host.call("shared_join")).value;
  const { read } = journalOf(host);
  return {
    attempt: async (text: string) =>
      (await host.call("shared_attempt", { token, text })).value.outcome,
    records: () =>
      read(
        "SELECT reason_code, inputs->'referee' AS evidence FROM clockgrove.authority_decisions WHERE inputs ? 'referee'",
      ),
  };
}

it("keeps switched-off words distinct from a failed call", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const off = await player(await start("off", true, undefined, { modelsOff: true }));
  expect(await off.attempt(scratch)).toMatchObject({
    status: "refused",
    code: "referee-off",
    reason:
      "Free-form words are switched off in this world. Named actions still work; try one of the actions look lists.",
  });
  expect(await off.records()).toMatchObject([
    {
      reason_code: "referee-off",
      evidence: {
        modelStatus: "off",
        refusal: { code: "referee-off", reason: "The referee is off for this game." },
      },
    },
  ]);
});

it("tells exhaustion from broken admission and records what became of each answer", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const host = await start("enabled", true);
  const { attempt, records } = await player(host);
  const sql = (query: string) => adminSql(host.fixture!.environment, query);
  await sql("UPDATE clockgrove.referee_budgets SET limit_microusd=spent_microusd");
  expect(await attempt(scratch)).toMatchObject({
    status: "refused",
    code: "referee-budget",
    reason:
      "This world has spent what it allows for free-form words for now. Named actions still work; try one of the actions look lists.",
  });
  await sql(`UPDATE clockgrove.referee_budgets SET limit_microusd=1000000;
    CREATE FUNCTION fail_admission() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'admission failed'; END $$;
    CREATE TRIGGER broken BEFORE UPDATE ON clockgrove.referee_budgets FOR EACH ROW EXECUTE FUNCTION fail_admission()`);
  const retry =
    "That couldn't be worked out just now. Try again, or try one of the actions look lists.";
  expect(await attempt(scratch)).toMatchObject({
    status: "refused",
    code: "unavailable",
    reason: retry,
  });
  await sql("DROP TRIGGER broken ON clockgrove.referee_budgets");
  expect(await attempt("Mark the moon.")).toMatchObject({
    status: "refused",
    code: "invalid_output",
    reason: retry,
  });
  expect(await attempt(scratch)).toMatchObject({ status: "committed" });
  const kept = await records();
  expect(kept).toHaveLength(4);
  expect(kept.find((row) => row.reason_code === "referee-budget")?.evidence).toMatchObject({
    modelStatus: "budget",
    refusal: { code: "referee-budget", reason: "The referee has no budget left for this action." },
  });
  expect(kept.find((row) => row.reason_code === "unavailable")?.evidence).toMatchObject({
    modelStatus: "unavailable",
    refusal: { code: "unavailable", reason: "The referee is unavailable for this action." },
  });
  expect(kept.find((row) => row.evidence.modelStatus === "invalid")?.evidence.refusal).toEqual({
    code: "invalid_output",
    reason: "The referee could not decide this action.",
  });
  expect(kept.find((row) => row.evidence.modelStatus === "picked")?.evidence.receipt.outcome).toBe(
    "completed",
  );
});

it("says when a mode or hook stops free-form words", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const host = await start("stopped", true);
  const { attempt, records } = await player(host);
  const sql = (query: string) => adminSql(host.fixture!.environment, query);
  const paused = {
    status: "refused",
    code: "referee-paused",
    reason:
      "This world isn't taking free-form words right now. Named actions still work; try one of the actions look lists.",
  };
  const everywhere = "SELECT DISTINCT tenant_id,world_id,timeline_id,space_id";
  await sql(`INSERT INTO clockgrove.world_modes (tenant_id,world_id,timeline_id,space_id,mode,principal_id)
    ${everywhere},'restricted','owner' FROM clockgrove.world_memberships`);
  expect(await attempt(scratch)).toMatchObject(paused);
  await sql(`UPDATE clockgrove.world_modes SET mode = 'active';
    INSERT INTO clockgrove.usage_admission_hooks (tenant_id,world_id,timeline_id,space_id,principal_id,hook_id,url)
    ${everywhere},'owner','hook-'||space_id,'https://hooks.example.com/admit' FROM clockgrove.world_memberships`);
  expect(await attempt(scratch)).toMatchObject(paused);
  const kept = await records();
  const refusal = {
    code: "referee-paused",
    path: "payload",
    reason: "The referee may not be asked right now.",
  };
  expect(kept.map(({ evidence }) => [evidence.modelStatus, evidence.cause ?? null])).toEqual(
    expect.arrayContaining([
      ["unavailable", "world_mode_restricted"],
      ["unavailable", "usage_admission_unavailable"],
    ]),
  );
  expect(kept.filter((row) => row.evidence.cause).map((row) => row.evidence.refusal)).toEqual([
    refusal,
    refusal,
  ]);
});

it("distinguishes a local cap from a lost permission request before sending words", async ({
  onTestFinished,
}) => {
  onTestFinished(() => installLocalSpend(undefined));
  const words = decisionWords(
    decisionAlias({ alias: "words", model: "fixture" }),
    () => new AiSdkDecisionAdapter(() => "unused"),
  );
  const ask = async () => {
    const call = words.plan({
      action: "Wait",
      callId: "attempt",
      attribution: {
        tenantId: "t",
        worldId: "w",
        actorId: null,
        audience: { kind: "world", id: "w" },
      },
      state: "Wait",
      questions: { q: { type: "choice", options: { wait: null, leave: null } } },
    });
    if (!call || "code" in call) throw new Error("Expected a priced question");
    const answer = await call.send();
    if (answer.status !== "failed") throw new Error("Unexpected answer");
    return [answer.code, plain(answer.code, "The referee could not decide this action.")];
  };
  installLocalSpend({ fetch: localSpend("unused", 0, "owner", "http://127.0.0.1:1") });
  expect(await ask()).toEqual([
    "spend-cap-reached",
    "This world has spent what it allows for free-form words for now. Named actions still work; try one of the actions look lists.",
  ]);
  // This model has no tariff on the normal host. Neither denial may reach a provider.
  installLocalSpend({ fetch: localSpend("unused", 0, "owner") });
  expect((await ask())[0]).toBe("unavailable");
  installLocalSpend({
    fetch: async () => {
      throw new Error("lost admission");
    },
  });
  expect(await ask()).toEqual([
    "unavailable",
    "That couldn't be worked out just now. Try again, or try one of the actions look lists.",
  ]);
});
