// test-tier: 1
// test-seconds: 16
// test-claim: Owners see usage once for admitted private guest entries and listings, even with oversized words or cross-world retries, and none for rate refusals.
// test-reason: Exercises MCP admission, guest grants, PostgreSQL uniqueness and the owner HTTP reader together.
import { expect, it } from "vitest";
import { LivingWorldClient } from "../../../packages/client/src/index.js";
import { guestWorlds, poster } from "./guest-shared-world.js";
import { truthOf } from "./world-fixture.js";

it("counts admitted private guest reports once across entry retries", async ({
  onTestFinished,
}) => {
  const { client, world, fixture } = await (await guestWorlds(onTestFinished))(
    "reports",
    true,
    undefined,
    {
      policy: { sharedGuests: false, privateGuests: true, livingOnly: true },
    },
  );
  const play = new LivingWorldClient(client);
  const sql = truthOf(fixture as never);
  const report = () => ({
    reportId: crypto.randomUUID(),
    app: "reader",
    version: "1",
    tool: "choose",
    modelCalls: [
      {
        feature: "parse",
        requestedModel: "small",
        servedModel: null,
        inputTokens: 13,
        outputTokens: 7,
        costUsd: 0.000012,
        latencyMs: 50,
        firstTextMs: null,
      },
    ],
  });
  const closed = report();
  expect(await play.join({ report: closed })).toMatchObject({
    ok: false,
    code: "guests-not-shared",
  });
  const first = report();
  const start = await play.start({ key: "mine", report: first });
  expect(start).toMatchObject({ ok: false, code: "token-needed" });
  if (start.ok || !start.refusal.token) throw new Error("missing town token");
  const token = start.refusal.token;
  const refused = report();
  expect(await play.join({ token, invitation: "missing", report: refused })).toMatchObject({
    ok: false,
    code: "not-invited",
  });
  const list = report();
  const words = "a".repeat(70 * 1024);
  expect(await play.list(token, { report: { ...list, words } })).toMatchObject({ ok: true });
  const retry = await play.start({ token, key: "mine", report: first });
  if (!retry.ok) throw new Error(retry.reason);
  expect(retry.value.world.worldId).not.toBe(world.scope.worldId);

  const later = first.modelCalls.map((call) => ({ ...call, feature: "answer" }));
  const batch = { reportId: first.reportId, batchId: crypto.randomUUID(), modelCalls: later };
  for (const attempt of [batch, batch]) {
    expect(await play.appendCalls(retry.value.token, attempt)).toEqual({
      ok: true,
      value: { reportId: first.reportId },
    });
  }

  const response = await poster(world.origin)(
    "/v1/runtime/model-calls/search",
    { version: 1, ...world.scope, clientReports: {}, limit: 10 },
    world.owner.credential,
  );
  expect(await response.json()).toMatchObject({
    clientReports: {
      reports: [
        {
          ...list,
          operation: "play_worlds",
          words: "redacted",
          wordsWithheldReason: "too_long",
          wordLength: words.length,
        },
        { ...refused, operation: "play_join", outcome: "refused" },
        {
          ...first,
          modelCalls: [...first.modelCalls, ...later],
          operation: "play_start",
          outcome: "refused",
        },
        { ...closed, operation: "play_join", outcome: "refused", code: "guests-not-shared" },
      ],
    },
  });
  expect(
    (
      await sql(
        `SELECT count(*) FROM clockgrove.living_reports WHERE report_id='${first.reportId}'`,
      )
    ).trim(),
  ).toBe("1");

  // Hold the exchange limit from 12_mcp.sql across a minute boundary.
  await sql(
    "UPDATE clockgrove.world_mcp_budgets SET calls=60,window_start=clock_timestamp()+interval '1 hour'",
  );
  const over = report();
  expect(await play.list(retry.value.token, { report: over })).toMatchObject({
    ok: false,
    code: "mcp_rate_limited",
  });
  expect(
    (
      await sql(`SELECT count(*) FROM clockgrove.living_reports WHERE report_id='${over.reportId}'`)
    ).trim(),
  ).toBe("0");
});
