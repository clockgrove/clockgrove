// test-tier: 1
// test-seconds: 3.8
// test-claim: A storyteller reports a living act and misunderstood words beside engine calls without charging the engine or exposing conversation.
// test-reason: Requires guest MCP, Worker authorization and the real PostgreSQL inspector and cost queries.
import { expect, it } from "vitest";
import { LivingWorldClient } from "../../../packages/client/src/index.js";
import { guestWorlds, poster } from "./guest-shared-world.js";
import { truthOf } from "./world-fixture.js";

it("separates storyteller receipts and protects misunderstood words", async ({
  onTestFinished,
}) => {
  const { client, fixture, world } = await (await guestWorlds(onTestFinished))("receipts", true);
  const sql = truthOf(fixture as never);
  const play = new LivingWorldClient(client);
  const joined = await play.join({ allowSkip: true });
  if (!joined.ok) throw new Error(joined.reason);
  const { token, personaId } = joined.value;
  const scope = { version: 1, ...world.scope };
  const post = poster(world.origin);
  const search = (clientReports: object, credential = world.owner.credential) =>
    post("/v1/runtime/model-calls/search", { ...scope, clientReports, limit: 1 }, credential);
  await sql(`INSERT INTO clockgrove.feature_model_calls
 (tenant_id,world_id,timeline_id,space_id,call_id,trace_id,evidence)
 VALUES ('${scope.tenantId}','${scope.worldId}','${scope.timelineId}','${scope.spaceId}','engine',repeat('a',32),
 jsonb_build_object('feature','consolidation','costMicrousd',17,'requestSha256',repeat('b',64),'attempts','[]'::jsonb))`);
  const call = {
    feature: "parse",
    requestedModel: "small",
    servedModel: "small-v2",
    inputTokens: 21,
    outputTokens: 4,
    costUsd: 0.00000039,
    latencyMs: 55,
    firstTextMs: 31,
  };
  const report = {
    reportId: crypto.randomUUID(),
    app: "storyteller",
    version: "1.2",
    tool: "walk",
    words: "Go north",
    modelCalls: [call, { ...call, feature: "describe", costUsd: 0.0000095 }],
  };
  expect(await play.act(token, { action: { kind: "go", exit: "north" }, report })).toMatchObject({
    ok: true,
    value: { outcome: { status: "committed" } },
  });
  const state = () =>
    sql(
      "SELECT model_calls_admitted,(SELECT count(*) FROM clockgrove.journal_events) FROM clockgrove.timelines",
    );
  const before = await state();
  const missed = {
    ...report,
    reportId: crypto.randomUUID(),
    words: "  fly  sideways? ",
    modelCalls: [{ ...call, costUsd: null, firstTextMs: null }],
  };
  expect(await play.notUnderstood(token, missed)).toEqual({
    ok: true,
    value: { reportId: missed.reportId },
  });
  expect(await play.notUnderstood(token, missed)).toEqual({
    ok: true,
    value: { reportId: missed.reportId },
  });
  expect(
    await play.notUnderstood(token, {
      ...missed,
      reportId: crypto.randomUUID(),
      modelCalls: [{ ...call, costUsd: -1 }],
    }),
  ).toMatchObject({ ok: false });
  expect(await state()).toBe(before);
  expect((await search({}, token)).status).toBe(403);
  const page = async (filters: object) => {
    const response = await search(filters);
    expect(response.status).toBe(200);
    return (await response.json()) as {
      calls: unknown[];
      clientReports: { reports: unknown[]; nextBefore: string | null };
    };
  };
  const latest = await page({});
  expect(latest.calls).toMatchObject([{ callId: "engine", costMicrousd: 17 }]);
  expect(latest.clientReports.reports).toMatchObject([
    { ...missed, personaId, operation: "not-understood", reportedBy: "client" },
  ]);
  expect(latest.clientReports.nextBefore).toEqual(expect.any(String));
  const older = await page({ before: latest.clientReports.nextBefore });
  expect(older.clientReports).toMatchObject({
    reports: [{ ...report, personaId, operation: "play_act", reportedBy: "client" }],
    nextBefore: null,
  });
  const costs = async (groupBy: string) =>
    (
      await post(
        "/v1/runtime/model-costs/query",
        { ...scope, fromMs: 0, toMs: Date.now() + 1000, groupBy },
        world.owner.credential,
      )
    ).json();
  const reported = {
    total: {
      calls: 3,
      knownCostMicrousd: 10,
      unknownCalls: 1,
      lowerBound: true,
      inputTokens: 63,
      outputTokens: 12,
    },
    byFeature: [
      { feature: "describe", calls: 1, knownCostMicrousd: 10 },
      { feature: "parse", calls: 2, knownCostMicrousd: 0, unknownCalls: 1 },
    ],
  };
  expect(await costs("world")).toMatchObject({
    total: { calls: 1, knownCostMicrousd: 17, unknownCalls: 0 },
    clientReports: reported,
  });
  await sql(
    "UPDATE clockgrove.living_reports SET recorded_at=CASE WHEN operation='play_act' THEN timestamptz '2020-01-01 23:59:59+00' ELSE timestamptz '2020-01-02 00:00:00+00' END",
  );
  expect(await costs("day")).toMatchObject({
    clientReports: {
      days: [
        {
          day: "2020-01-01",
          total: { calls: 2, knownCostMicrousd: 10 },
          byFeature: reported.byFeature.map(({ feature }) => ({ feature })),
        },
        {
          day: "2020-01-02",
          total: { calls: 1, unknownCalls: 1 },
          byFeature: [{ feature: "parse" }],
        },
      ],
    },
  });
  await sql(
    `UPDATE clockgrove.world_memberships SET privacy_ceiling='{"version":1,"allowedCategories":["public_scene","operator_evidence"]}' WHERE principal_id='${world.owner.principalId}'`,
  );
  const hidden = await page({});
  expect(hidden.clientReports.reports).toMatchObject([
    { words: "redacted", reportedBy: "client", modelCalls: missed.modelCalls },
  ]);
  expect(JSON.stringify(hidden)).not.toContain("sideways");
});
