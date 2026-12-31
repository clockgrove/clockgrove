// test-tier: 1
// test-seconds: 31
// test-claim: Living reports trace acts, protect and erase prompts, count app costs and export text-free metrics once.
// test-reason: Requires guest MCP, Worker authorization and the real PostgreSQL inspector and cost queries.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import { LivingWorldClient } from "../../../packages/client/src/index.js";
import { guestScope, guestWorlds, poster } from "./guest-shared-world.js";
import { truthOf } from "./world-fixture.js";

it("separates storyteller receipts and protects misunderstood words", async ({
  onTestFinished,
}) => {
  const bodies: string[] = [];
  const receiver = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request.setEncoding("utf8")) body += chunk;
    bodies.push(body);
    response.end("{}");
  });
  await new Promise<void>((done) => receiver.listen(0, "127.0.0.1", done));
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await receiver[Symbol.asyncDispose]();
  });
  vi.stubEnv(
    "TELEMETRY_OTLP_ENDPOINT",
    `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`,
  );
  const { client, fixture, world } = await (await guestWorlds(onTestFinished))(
    "receipts",
    true,
    undefined,
    {
      policy: {
        games: [
          {
            id: "race",
            name: "Race",
            about: "Find the gallery.",
            players: { min: 1, max: 1 },
            start: { on: "world" },
            score: {
              name: "Steps",
              points: [
                { id: "first", worth: 3, when: { is: "player-in", space: "beacon.gallery" } },
              ],
            },
            endings: [
              {
                id: "home",
                name: "Home",
                how: "Reach the gallery.",
                says: "Home again.",
                when: { is: "player-in", space: "beacon.gallery" },
                result: "win",
              },
            ],
          },
        ],
      },
    },
  );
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
    input: { privacyClass: "conversation" as const, text: "Choose a direction from these exits." },
  };
  const report = {
    reportId: crypto.randomUUID(),
    app: "storyteller",
    version: "1.2",
    tool: "walk",
    words: "Go north",
    elapsedMs: 129,
    answerBytes: 321,
    modelCalls: [call, { ...call, feature: "describe", costUsd: 0.0000095 }],
  };
  const traceId = "fedcba98765432100123456789abcdef";
  const traceparent = `00-${traceId}-1234567890abcdef-01`;
  const act = await play.act(token, { action: { kind: "go", exit: "north" }, report, traceparent });
  expect(act.traceId).toBe(traceId);
  expect(act).toMatchObject({
    ok: true,
    value: { outcome: { status: "committed" } },
  });
  const spans = () =>
    bodies
      .flatMap((body) => JSON.parse(body).resourceSpans?.[0].scopeSpans[0].spans ?? [])
      .filter((span) => span.traceId === traceId);
  await expect
    .poll(() => spans().map((span) => span.name))
    .toEqual(expect.arrayContaining(["clockgrove.request", "clockgrove.command"]));
  const request = spans().find((span) => span.name === "clockgrove.request");
  expect(request.parentSpanId).toBe("1234567890abcdef");
  expect(spans().find((span) => span.name === "clockgrove.command").parentSpanId).toBe(
    request.spanId,
  );
  const invalid = await play.look("invalid", { traceparent: "bad" });
  expect(invalid.ok).toBe(false);
  expect(invalid.traceId).toMatch(/^[0-9a-f]{32}$/u);
  expect(invalid.traceId).not.toBe(traceId);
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
  const lastRead = async () =>
    JSON.parse(
      await sql(`SELECT row_to_json(o) FROM clockgrove.inspection_outcomes o
    WHERE operation='model-calls/search' AND principal_id='${world.owner.principalId}' ORDER BY outcome_id DESC LIMIT 1`),
    );
  expect(await lastRead()).toMatchObject({
    page: { reports: { before: latest.clientReports.nextBefore }, limit: 1 },
    conversation_shown: true,
    calls: expect.arrayContaining([{ callId: report.reportId + ":0", shown: true }]),
  });
  expect(older.clientReports).toMatchObject({
    reports: [{ ...report, personaId, operation: "play_act", reportedBy: "client" }],
    nextBefore: null,
  });
  const [command, position] = (
    await sql(
      "SELECT command_id,min(journal_position) FROM clockgrove.journal_events GROUP BY command_id HAVING bool_or(payload#>>'{fact,points}'='first')",
    )
  )
    .trim()
    .split("|");
  expect(position).toBeDefined();
  expect(older.clientReports.reports).toMatchObject([
    {
      act: "go",
      commandId: command,
      journalPosition: position,
      outcome: "won",
      rule: "win",
      points: [{ id: "first", worth: 3 }],
    },
  ]);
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
    total: { calls: 4, knownCostMicrousd: 27, unknownCalls: 1, lowerBound: true },
    byFeature: [{ feature: "consolidation", knownCostMicrousd: 17 }, ...reported.byFeature],
    clientReports: reported,
  });
  await sql(
    "UPDATE clockgrove.living_reports SET recorded_at=CASE WHEN operation='play_act' THEN timestamptz '2020-01-01 23:59:59+00' ELSE timestamptz '2020-01-02 00:00:00+00' END",
  );
  expect(await costs("day")).toMatchObject({
    days: [
      { day: "2020-01-01", total: { calls: 2, knownCostMicrousd: 10 } },
      { day: "2020-01-02", total: { calls: 1, unknownCalls: 1 } },
      { total: { calls: 1, knownCostMicrousd: 17 } },
    ],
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
  const points = (name: string) =>
    bodies
      .flatMap((body) => JSON.parse(body).resourceMetrics?.[0].scopeMetrics[0].metrics ?? [])
      .filter((metric) => metric.name === name)
      .flatMap((metric) => metric.sum.dataPoints);
  const label = { key: "clockgrove.world.id", value: { stringValue: scope.worldId } };
  await expect.poll(() => points("clockgrove.model.calls")).toHaveLength(2);
  expect(points("clockgrove.model.cost_microusd")).toMatchObject([
    { asInt: "10", attributes: [label] },
  ]);
  expect(points("clockgrove.model.calls")).toEqual(
    expect.arrayContaining(
      ["2", "1"].map((asInt) =>
        expect.objectContaining({
          asInt,
          attributes: [
            label,
            { key: "clockgrove.cost.unknown", value: { stringValue: String(asInt === "1") } },
          ],
        }),
      ),
    ),
  );
  for (const secret of [call.input.text, report.words, missed.words, call.servedModel])
    expect(bodies.join("")).not.toContain(secret);
  expect(
    await sql(
      "SELECT count(*) FROM clockgrove.living_reports WHERE receipt::text LIKE '%Choose a direction%'",
    ).then((v) => v.trim()),
  ).toBe("0");
  await sql(
    `UPDATE clockgrove.world_memberships SET privacy_ceiling='{"version":1,"allowedCategories":["public_scene","operator_evidence"]}' WHERE principal_id='${world.owner.principalId}'`,
  );
  const hidden = await page({});
  expect(await lastRead()).toMatchObject({
    page: { reports: { before: null } },
    conversation_shown: false,
    calls: [{ callId: missed.reportId + ":0", shown: false, reason: "conversation_required" }],
  });
  expect(hidden.clientReports.reports).toMatchObject([
    {
      wordsWithheldReason: "conversation_required",
      modelCalls: [{ input: { withheldReason: "conversation_required" } }],
    },
  ]);
  for (const secret of [call.input.text, report.words, missed.words])
    expect(
      await sql("SELECT json_agg(o)::text FROM clockgrove.inspection_outcomes o"),
    ).not.toContain(secret);
  expect(hidden.clientReports.reports).toMatchObject([
    {
      words: "redacted",
      wordLength: 17,
      reportedBy: "client",
      modelCalls: [
        { ...missed.modelCalls[0], input: { privacyClass: "conversation", text: "redacted" } },
      ],
    },
  ]);
  expect(JSON.stringify(hidden)).not.toContain(call.input.text);
  expect(JSON.stringify(hidden)).not.toContain("sideways");
  await sql(
    `UPDATE clockgrove.world_memberships SET roles=ARRAY['member'], privacy_ceiling='{"version":1,"allowedCategories":["public_scene","operator_evidence","conversation"]}' WHERE principal_id='${world.owner.principalId}'`,
  );
  const nonOwner = await page({});
  expect(nonOwner.clientReports.reports).toMatchObject([
    { wordLength: 17, words: "redacted", modelCalls: [{ input: { text: "redacted" } }] },
  ]);
});

it("reports entry, play and shared tools, appends once, and isolates watcher and player refusals", async ({
  onTestFinished,
}) => {
  const { client, fixture, world } = await (await guestWorlds(onTestFinished))(
    "batches",
    true,
    undefined,
    {
      behavior: {
        places: [
          { placeId: "beacon.below", spaces: ["beacon.gallery", "beacon.hall", "beacon.store"] },
          { placeId: "beacon.above", spaces: ["beacon.tower"] },
        ],
      },
    },
  );
  const play = new LivingWorldClient(client);
  const sql = truthOf(fixture as never);
  const report = () => ({
    reportId: crypto.randomUUID(),
    app: "reader",
    version: "1",
    tool: "read",
    modelCalls: [],
  });
  const entry = report();
  const joined = await play.join({ allowSkip: true, report: entry });
  if (!joined.ok) throw new Error(joined.reason);
  const { token } = joined.value;
  const call = {
    feature: "describe",
    requestedModel: "small",
    servedModel: null,
    inputTokens: 13,
    outputTokens: 7,
    costUsd: 0.000012,
    latencyMs: 50,
    firstTextMs: null,
    input: { privacyClass: "conversation" as const, text: "Describe the visible room." },
  };
  const initial = {
    ...call,
    feature: "parse",
    input: { privacyClass: "private_cognition" as const, text: "Choose from remembered paths." },
  };
  const games = { ...report(), modelCalls: [initial] };
  expect(await play.games(token, { report: games })).toMatchObject({ ok: true });
  const shared = report();
  expect(await play.callTool("play_look", { token }, shared)).toHaveProperty("structuredContent");
  const batch = { reportId: games.reportId, batchId: crypto.randomUUID(), modelCalls: [call] };
  for (const attempt of [
    { ...batch, elapsedMs: 300 },
    { ...batch, elapsedMs: 900 },
    { ...batch, batchId: crypto.randomUUID(), modelCalls: [], answerBytes: 128, elapsedMs: 600 },
    { ...batch, batchId: crypto.randomUUID(), modelCalls: [{ ...call, feature: "translate" }] },
  ])
    expect(await play.appendCalls(token, attempt)).toEqual({
      ok: true,
      value: { reportId: games.reportId },
    });
  const other = await play.join({ allowSkip: true });
  if (!other.ok) throw new Error(other.reason);
  expect(
    await play.appendCalls(other.value.token, { ...batch, batchId: crypto.randomUUID() }),
  ).toMatchObject({ ok: false });
  const post = poster(world.origin);
  const scope = { version: 1, ...world.scope };
  const inspect = () =>
    post(
      "/v1/runtime/model-calls/search",
      { ...scope, clientReports: {}, limit: 10 },
      world.owner.credential,
    );
  const limited = await (await inspect()).json();
  expect(limited).toMatchObject({
    clientReports: {
      reports: [
        { operation: "play_look" },
        {
          modelCalls: [
            { input: { privacyClass: "private_cognition", text: "redacted" } },
            call,
            { ...call, feature: "translate" },
          ],
        },
        { operation: "play_join" },
      ],
    },
  });
  expect(JSON.stringify(limited)).not.toContain(initial.input.text);
  await sql(
    `UPDATE clockgrove.world_memberships SET privacy_ceiling='{"version":1,"allowedCategories":["public_scene","operator_evidence","conversation","private_cognition"]}' WHERE principal_id='${world.owner.principalId}'`,
  );
  expect(await (await inspect()).json()).toMatchObject({
    clientReports: {
      reports: [
        { ...shared, operation: "play_look" },
        {
          ...games,
          operation: "play_games",
          elapsedMs: 300,
          answerBytes: 128,
          modelCalls: [initial, call, { ...call, feature: "translate" }],
        },
        { ...entry, operation: "play_join" },
      ],
    },
  });
  const costs = await post(
    "/v1/runtime/model-costs/query",
    { ...scope, fromMs: 0, toMs: Date.now() + 1000, groupBy: "world" },
    world.owner.credential,
  );
  expect(await costs.json()).toMatchObject({
    clientReports: {
      total: { calls: 3, knownCostMicrousd: 36, inputTokens: 39, outputTokens: 21 },
    },
  });
  const denial = { ...report(), modelCalls: [call] };
  expect(
    await play.act(token, { action: { kind: "go", exit: "missing" }, report: denial }),
  ).toMatchObject({ value: { outcome: { status: "refused", code: "no-exit" } } });
  const denied = await post(
    "/v1/runtime/model-calls/search",
    { ...scope, clientReports: {}, limit: 1 },
    world.owner.credential,
  );
  expect(await denied.json()).toMatchObject({
    clientReports: {
      reports: [
        {
          ...denial,
          act: "go",
          commandId: expect.any(String),
          outcome: "refused",
          code: "no-exit",
          rule: "Exit from the current room",
        },
      ],
    },
  });
  const refused = { ...report(), modelCalls: [{ ...call, costUsd: -1 }] };
  expect(
    await play.act(token, { key: "north", action: { kind: "go", exit: "north" }, report: refused }),
  ).toMatchObject({ ok: true, value: { outcome: { status: "committed" } } });
  const replay = { ...report(), modelCalls: [call] };
  expect(
    await play.act(token, { key: "north", action: { kind: "go", exit: "north" }, report: replay }),
  ).toMatchObject({ value: { outcome: { status: "committed" } } });
  expect(await (await inspect()).json()).toMatchObject({
    clientReports: {
      reports: expect.arrayContaining([
        expect.objectContaining({
          reportId: replay.reportId,
          act: "go",
          outcome: "done",
          commandId: expect.any(String),
          journalPosition: expect.any(String),
        }),
      ]),
    },
  });
  const passage = report();
  const moved = await play.act(token, { action: { kind: "go", exit: "up" }, report: passage });
  if (!moved.ok || !moved.value.token) throw new Error("Expected a passage token");
  const destination = moved.value.token;
  expect(await guestScope(world.origin, destination)).toMatchObject({ spaceId: "beacon.tower" });
  expect(await play.appendCalls(destination, { ...batch, reportId: passage.reportId })).toEqual({
    ok: true,
    value: { reportId: passage.reportId },
  });
  const departure = await post(
    "/v1/runtime/model-calls/search",
    { ...scope, clientReports: {}, limit: 1 },
    world.owner.credential,
  );
  expect(await departure.json()).toMatchObject({
    clientReports: {
      reports: [
        {
          ...passage,
          operation: "play_act",
          outcome: "done",
          commandId: expect.any(String),
          modelCalls: [call],
        },
      ],
    },
  });
  const start = report();
  const home = await play.start({ token, report: start });
  if (!home.ok) throw new Error(home.reason);
  const invite = await play.invite(home.value.token, "watch");
  if (!invite.ok) throw new Error(invite.reason);
  const watcher = await play.join({ invitation: invite.value.invitation });
  if (!watcher.ok) throw new Error(watcher.reason);
  expect(watcher.value.as).toBe("watch");
  const seen = { ...report(), words: "Watch here." };
  expect(await play.look(watcher.value.token, { report: seen })).toMatchObject({ ok: true });
  const late = { ...batch, reportId: seen.reportId };
  for (const batchId of [late.batchId, crypto.randomUUID(), crypto.randomUUID(), late.batchId])
    expect(await play.appendCalls(watcher.value.token, { ...late, batchId })).toMatchObject({
      ok: true,
    });
  expect(
    await play.appendCalls(watcher.value.token, { ...late, batchId: crypto.randomUUID() }),
  ).toMatchObject({ ok: false });
  expect(await play.look(watcher.value.token, { report: refused })).toMatchObject({ ok: true });
  expect(
    (
      await sql(
        `SELECT operation FROM clockgrove.living_reports WHERE report_id='${start.reportId}' AND world_id='${home.value.world.worldId}'`,
      )
    ).trim(),
  ).toBe("play_start");
  expect(
    (
      await sql(
        `SELECT operation FROM clockgrove.living_reports WHERE report_id='${seen.reportId}' AND world_id='${home.value.world.worldId}' AND jsonb_array_length(receipt->'modelCalls')=3 AND receipt->'modelCalls'->0->>'feature'='describe'`,
      )
    ).trim(),
  ).toBe("play_look");
  expect(
    (
      await sql(
        `SELECT count(*) FROM clockgrove.living_reports WHERE report_id='${refused.reportId}'`,
      )
    ).trim(),
  ).toBe("0");

  const privateId = home.value.world.worldId;
  const exit = { ...report(), modelCalls: [call] };
  const invited = await play.invite(home.value.token);
  if (!invited.ok) throw new Error(invited.reason);
  const friend = await play.join({ invitation: invited.value.invitation });
  if (!friend.ok) throw new Error(friend.reason);
  // The first request stops after staging, before submitting the leave command.
  const staged = await post(
    "/v1/runtime/guests/model-reports",
    {
      scope: await guestScope(world.origin, friend.value.token),
      operation: "play_leave",
      act: "leave",
      status: "departing",
      report: exit,
    },
    friend.value.token,
  );
  expect(staged.status).toBe(200);
  expect(await play.leave(friend.value.token, { permanent: true, report: exit })).toMatchObject({
    value: { outcome: { status: "committed" } },
  });
  expect(
    (
      await sql(`SELECT c.status FROM clockgrove.living_reports r
    JOIN clockgrove.command_receipts c ON c.command_id=r.receipt->>'commandId'
    JOIN clockgrove.journal_events e ON e.command_id=c.command_id
    WHERE r.report_id='${exit.reportId}' AND r.operation='play_leave' AND r.world_id='${privateId}'
    LIMIT 1`)
    ).trim(),
  ).toBe("committed");
  expect(
    await play.appendCalls(friend.value.token, { ...batch, reportId: exit.reportId }),
  ).toMatchObject({ ok: false });
  const stopped = report();
  await play.callTool("play_leave", { token: watcher.value.token }, stopped);
  expect(
    (
      await sql(
        `SELECT receipt->>'status' FROM clockgrove.living_reports WHERE report_id='${stopped.reportId}'`,
      )
    ).trim(),
  ).toBe("committed");
  const refusedExit = report();
  expect(
    await play.leave(home.value.token, { permanent: true, report: refusedExit }),
  ).toMatchObject({ value: { outcome: { status: "refused" } } });
  expect(
    (
      await sql(
        `SELECT receipt->>'status' FROM clockgrove.living_reports WHERE report_id='${refusedExit.reportId}' AND receipt ? 'code'`,
      )
    ).trim(),
  ).toBe("refused");
  const worlds = await post("/v1/runtime/private-worlds/inspect", scope, world.owner.credential);
  expect(await worlds.json()).toMatchObject({
    worlds: [
      { cost: { knownCostMicrousd: 48, clientReports: { calls: 4, knownCostMicrousd: 48 } } },
    ],
  });
  const textRows = async () =>
    (
      await sql(
        `SELECT count(*) FROM clockgrove.living_report_words WHERE world_id='${privateId}' AND words='Watch here.' AND inputs->>'2'='Describe the visible room.'`,
      )
    ).trim();
  expect(await textRows()).toBe("1");
  const confirm = await play.giveUp(home.value.token, privateId);
  if (!confirm.ok || !("confirmation" in confirm.value)) throw new Error("confirmation expected");
  expect(await play.giveUp(home.value.token, privateId, confirm.value.confirmation)).toMatchObject({
    ok: true,
    value: { status: "given-up" },
  });
  expect((await sql("SELECT clockgrove.expire_idle_worlds(20)")).trim()).toBe("1");
  expect(await textRows()).toBe("0");
});

it("records the referee refusal and rule even when the attempt committed", async ({
  onTestFinished,
}) => {
  const { client, world, fixture } = await (await guestWorlds(onTestFinished))(
    "rulings",
    true,
    undefined,
    {
      refereeScript: {
        "Make it disappear.": { refused: "referee-unavailable", afterDispatch: true },
      },
    },
  );
  const play = new LivingWorldClient(client);
  const joined = await play.join({});
  if (!joined.ok) throw new Error(joined.reason);
  const { token } = joined.value;
  for (const words of ["Try again.", "Make it disappear."]) {
    const result = await play.act(token, {
      words,
      report: {
        reportId: crypto.randomUUID(),
        tool: "try",
        app: "reader",
        version: "1",
        modelCalls: [],
      },
    });
    expect(result).toMatchObject({ value: { outcome: { status: "refused" } } });
  }
  const sql = truthOf(fixture as never);
  const commandId =
    await sql(`SELECT c.command_id FROM clockgrove.command_receipts c JOIN clockgrove.journal_events e USING (tenant_id, command_id)
    WHERE c.status='committed' AND e.event_type='visitor.referee' AND e.payload#>>'{outcome,code}'='unavailable'`);
  expect(commandId).toBeTruthy();
  const waiting = await poster(world.origin)(
    "/v1/runtime/guests/model-reports",
    {
      scope: world.scope,
      operation: "play_act",
      act: "attempt",
      status: "waiting",
      commandId,
      report: {
        reportId: crypto.randomUUID(),
        tool: "queued",
        app: "reader",
        version: "1",
        modelCalls: [],
      },
    },
    token,
  );
  expect(waiting.status).toBe(200);
  const response = await poster(world.origin)(
    "/v1/runtime/model-calls/search",
    { version: 1, ...world.scope, clientReports: {} },
    world.owner.credential,
  );
  expect(await response.json()).toMatchObject({
    clientReports: {
      reports: [
        {
          tool: "queued",
          commandId,
          outcome: "refused",
          code: "unavailable",
          rule: "Local movable object required",
        },
        {
          act: "attempt",
          outcome: "refused",
          code: "unavailable",
          rule: "Local movable object required",
        },
        {
          act: "attempt",
          outcome: "refused",
          code: "referee-budget",
          rule: "Referee spending cap",
        },
      ],
    },
  });
});
