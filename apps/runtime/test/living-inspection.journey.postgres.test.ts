// test-tier: 1
// test-seconds: 12
// test-claim: The owner of a private world reads its app's calls, the rule behind a refusal and each point scored,
//   keeps the inspector limit for their own reads, and leaves a record of every read after the world is gone.
// test-reason: Private play, owner reads, subscriptions and expiry cross the Worker, the owner's MCP and PostgreSQL.
import { decodeCanonicalNode } from "@clockgrove/application";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { LivingWorldClient } from "../../../packages/client/src/index.js";
import { eventClient, guestWorlds, poster } from "./guest-shared-world.js";
import { truthOf } from "./world-fixture.js";

it("explains a private world to its owner within one limit and one lasting record", async ({
  onTestFinished,
}) => {
  const gallery = { is: "player-in", space: "beacon.gallery" };
  const { world, call, client, fixture } = await (await guestWorlds(onTestFinished))(
    "town",
    true,
    undefined,
    {
      time: "play",
      policy: {
        games: [
          {
            id: "climb",
            name: "Climb",
            about: "Find the gallery and stay.",
            players: { min: 1, max: 1 },
            start: { on: "world" },
            turns: {
              acts: ["take"],
              pieces: ["beacon.hammer"],
              leaveOnExit: false,
              phases: [{ rule: "ordered", id: "choose", end: { count: 1 } }],
            },
            actRules: [{ id: "climb-first", act: "take", when: gallery }],
            score: { name: "Steps", points: [{ id: "arrived", worth: 3, when: gallery }] },
            endings: [
              {
                id: "late",
                name: "Late",
                how: "An hour passes.",
                says: "Too late.",
                when: { is: "elapsed", ms: 3_600_000 },
                result: "loss",
                world: "stops",
              },
            ],
          },
        ],
      },
    },
  );
  const sql = truthOf(fixture as never);
  const { credential, principalId } = world.owner;
  const { token, world: scope } = (await call("start_world", { entry: "one" })).value;
  const post = (route: string, body: object, as = credential) =>
    poster(world.origin)(`/v1/runtime/${route}`, { ...scope, ...body }, as);
  const read = async (route: string, body: object) => {
    const reply = await post(route, body);
    const value = (await reply.json()) as Record<string, any>;
    expect(reply.status, JSON.stringify(value)).toBe(200);
    return value;
  };

  const text = "Choose a direction from these exits.";
  const report = {
    reportId: crypto.randomUUID(),
    app: "storyteller",
    version: "1",
    tool: "walk",
    words: "Up we go",
    elapsedMs: 9,
    answerBytes: 9,
    modelCalls: [
      {
        feature: "parse",
        requestedModel: "small",
        servedModel: "small",
        inputTokens: 2,
        outputTokens: 1,
        costUsd: 0,
        latencyMs: 5,
        firstTextMs: null,
        input: { privacyClass: "conversation" as const, text },
      },
    ],
  };
  const play = new LivingWorldClient(client);
  const refused = await call("play_act", {
    token,
    action: { kind: "carry", act: "pickup", thingId: "beacon.hammer" },
  });
  expect(refused.value.outcome, refused.text).toMatchObject({
    status: "refused",
    code: "game-rule",
  });
  const scored = await play.act(token, { action: { kind: "go", exit: "north" }, report });
  expect(scored).toMatchObject({ ok: true, value: { outcome: { status: "committed" } } });
  const chain = async (commandId: string) =>
    decodeCanonicalNode(
      (await read("causal-chain", { schemaVersion: 1, commandId })) as never,
    ) as any;
  expect((await chain(refused.value.refusalId)).receipt.result.projectionDelta).toEqual({
    ruleId: "climb-first",
    refusal: { act: "pickup", code: "game-rule", rule: "Conditions for a game move" },
  });
  const [move, eventId] = (
    await sql(
      "SELECT command_id,event_id FROM clockgrove.journal_events WHERE payload#>>'{fact,action}'='game-points'",
    )
  ).split("|") as [string, string];
  expect((await chain(move)).events).toContainEqual(
    expect.objectContaining({
      eventId,
      payload: expect.objectContaining({
        fact: expect.objectContaining({ points: "arrived", worth: 3, when: gallery }),
      }),
    }),
  );
  for (const inner of ["climb-first", "Conditions for a game move"])
    expect(refused.text).not.toContain(inner);
  expect(JSON.stringify(scored)).not.toMatch(/arrived|player-in/u);

  const calls = async () =>
    (await read("model-calls/search", { version: 1, clientReports: {} })).clientReports.reports[0]
      .modelCalls[0].input;
  expect(await calls()).toEqual(report.modelCalls[0]!.input);
  await sql(`UPDATE clockgrove.world_memberships SET privacy_ceiling=
    '{"version":1,"allowedCategories":["public_scene","operator_evidence"]}'
    WHERE principal_id='${principalId}' AND world_id='${scope.worldId}'`);
  expect(await calls()).toEqual({
    privacyClass: "conversation",
    text: "redacted",
    withheldReason: "conversation_required",
  });

  const id = "sought-by-the-owner";
  const actor = { version: 1, actorId: "beacon.master" };
  const reads: [string, object][] = [
    ["why", { version: 1, commandId: move }],
    ["flashback", { version: 1, commandId: move }],
    ["runtime-state", { schemaVersion: 1 }],
    ["residents/history", actor],
    ["residents/beliefs", actor],
    ["actors/household", actor],
    ["policy-bindings", actor],
    ["view-trace", { version: 1, interest: {} }],
    ["why/counterfactual", { version: 1, runId: id, evaluationId: id }],
    ["decision-cognition", { version: 1, eventId: id }],
    ["context/inspect", { version: 1, runId: id }],
    ["actor-documents/read", { ...actor, path: id }],
    ["graph/traverse", { schemaVersion: 1, startNodeId: id, edgeTypes: [id] }],
    ["rule-firings/read", { version: 1, ruleFiringId: id }],
    ["model-calls/rerun-budget", { version: 1, limitMicrousd: 0 }],
  ];
  const answered: string[] = [];
  for (const [route, body] of reads) answered.push(`${route}|${(await post(route, body)).status}`);
  expect(answered.slice(0, 3)).toEqual(["why|200", "flashback|200", "runtime-state|200"]);
  answered.push(
    `runtime-state|${(await post("runtime-state", { schemaVersion: 1 }, world.player.credential)).status}`,
  );
  expect(answered.at(-1)).toBe("runtime-state|403");

  await sql(`INSERT INTO clockgrove.inspector_accesses
    (tenant_id,principal_id,world_id,timeline_id,space_id,decision,reason_code,subject)
    SELECT '${scope.tenantId}','${principalId}','${scope.worldId}','${scope.timelineId}','${scope.spaceId}',
      'allow','served','journal' FROM generate_series(1,300)`);
  const limited = { version: 1, runId: id };
  for (const [route, body] of [
    ["runs/inspect", limited],
    ["model-calls/search", { version: 1 }],
  ] as const) {
    const reply = await post(route, body);
    expect([reply.status, await reply.json()]).toEqual([429, { error: "inspection_rate_limited" }]);
  }
  const { client: owner, feed } = eventClient("owner");
  onTestFinished(() => owner.close());
  await owner.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", world.origin), {
      authProvider: { token: async () => credential },
    }),
  );
  expect(
    JSON.stringify(
      await owner.callTool({ name: "run_receipt", arguments: { ...scope, ...limited } }),
    ),
  ).toContain("inspection_rate_limited");
  const charged = () =>
    sql(`SELECT count(*) FILTER (WHERE NOT event_check), count(*) FILTER (WHERE event_check) >= 2
      FROM clockgrove.inspector_accesses WHERE principal_id='${principalId}'`);
  const spent = (await charged()).split("|")[0];
  for (const name of ["private.started", "private.won"])
    await (
      await feed.subscribe({ name, arguments: world.scope, delivery: "poll", cursor: null })
    ).cancel();
  expect(await charged()).toBe(`${spent}|t`);

  await sql(
    `UPDATE clockgrove_birth.kept_worlds SET surrendered=true WHERE world_id='${scope.worldId}'`,
  );
  expect(await sql("SELECT clockgrove.expire_idle_worlds(20)")).toBe("1");
  const kept = await sql(`SELECT operation,status FROM clockgrove.inspection_outcomes
    WHERE world_id='${scope.worldId}' AND operation = ANY ('{${reads.map(([route]) => route).join()}}')
    ORDER BY outcome_id`);
  expect(kept.split("\n")).toEqual(answered);
  const stored = await sql("SELECT json_agg(o)::text FROM clockgrove.inspection_outcomes o");
  for (const secret of [id, text, report.words, move, "beacon.master"])
    expect(stored).not.toContain(secret);
});
