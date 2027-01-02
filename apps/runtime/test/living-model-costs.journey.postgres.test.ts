// test-tier: 1 (30s)
// test-reason: Uses guest MCP, the owner inspector and PostgreSQL admission and settlement.
// test-seconds: 11
// test-claim: Visitor words, rulings and hint screens appear in model costs and respect admission before spending the referee allowance.
import { decodeBrowserScope } from "@clockgrove/contracts";
import {
  createModelGateway,
  InMemoryModelBudget,
  ScriptedModelProvider,
} from "@clockgrove/model-gateway";
import { PostgreSqlUsageAdmission } from "@clockgrove/persistence";
import { expect, it, vi } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { moderationShadowPolicy } from "../src/moderation-shadow.js";
import { personalDetailsDecider } from "../src/personal-details-decider.js";
import { dispatchVisitorReferee, structuredWords } from "../src/visitor-referee.js";
import { gold, guestWorlds, poster } from "./guest-shared-world.js";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

it("reports each consultation to the owner and withholds a hint when the world has spent its budget", async ({
  onTestFinished,
}) => {
  const logged: string[] = [];
  const nudge = "Look again.";
  const pointer = "Look down.";
  const safe = { kind: "act", act: {}, answers: { first: "no" } } as const;
  const { call, world } = await (await guestWorlds(onTestFinished))(
    "model-costs",
    true,
    undefined,
    {
      time: "play",
      onRuntimeLog: (line) => logged.push(line),
      refereeScript: { [nudge]: safe, [pointer]: safe },
      policy: {
        games: [
          {
            id: "guided",
            name: "Guided",
            about: "Look around.",
            players: { min: 1, max: 2 },
            start: { on: "players" },
            endings: [
              {
                id: "late",
                name: "Late",
                how: "Five minutes pass.",
                says: "Time is up.",
                when: { is: "elapsed", ms: 300000 },
                result: "neither",
              },
            ],
            hints: [{ nudge, pointer, answer: "Try again." }],
            hintFallback: "Think it over.",
          },
        ],
      },
    },
  );
  const owner = (path: string, fields: object = {}) =>
    poster(world.origin)(path, { version: 1, ...world.scope, ...fields }, world.owner.credential);
  expect(
    (
      await owner("/v1/runtime/usage/budget", {
        budget: {
          scope: "world",
          category: "model_call",
          quantity: "calls",
          period: "total",
          limit: 3,
        },
      })
    ).status,
  ).toBe(200);
  const { token } = (await call("play_join")).value;
  await call("play_act", { token, words: gold });
  await call("play_act", { token, words: gold, toolId: "beacon.hammer" });
  expect(
    (await call("play_act", { token, action: { kind: "game-start", game: "guided" } })).value
      .outcome.status,
  ).toBe("committed");
  const ask = async (level: string) => (await call("play_hint", { token, level })).value.hint.text;
  expect(await ask("nudge")).toBe(nudge);
  expect(await ask("pointer")).toBe("Think it over.");
  const search = await owner("/v1/runtime/model-calls/search");
  expect(search.status).toBe(200);
  const { calls } = (await search.json()) as { calls: unknown[] };
  const costs = await owner("/v1/runtime/model-costs/query", {
    fromMs: 0,
    toMs: Date.now() + 1000,
    groupBy: "world",
  });
  expect(costs.status).toBe(200);
  const report = (await costs.json()) as { byFeature: unknown[]; total: unknown };
  expect(report.total).toMatchObject({ calls: 3, knownCostMicrousd: 0, unknownCalls: 0 });
  const summaries = logged
    .filter((line) => line.includes('"model-call"'))
    .map((line) => JSON.parse(line));
  expect(summaries).toHaveLength(3);
  for (const feature of ["visitor-words", "visitor-referee", "hint-check"]) {
    expect(summaries).toContainEqual({
      event: "model-call",
      feature,
      callIdSha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
      outcome: "completed",
      costMicrousd: 0,
    });
    expect(calls).toContainEqual(
      expect.objectContaining({
        feature,
        costMicrousd: 0,
        attempts: [expect.objectContaining({ outcome: "completed" })],
      }),
    );
    expect(report.byFeature).toContainEqual(
      expect.objectContaining({ feature, calls: 1, knownCostMicrousd: 0, unknownCalls: 0 }),
    );
  }
});

it("settles priced calls, releases refusals and retains the ceiling after a partial response", async ({
  onTestFinished,
}) => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => errors.mockRestore());
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { sql, target, route, identity, authorization } = await visitorFixture(fixture);
    const { tenantId, worldId, timelineId } = target;
    const { spaceId, partitionId } = route;
    const scope = decodeBrowserScope({ tenantId, worldId, timelineId, spaceId });
    const visitor = { ...scope, partitionId, ...identity };
    const operator = {
      ...authorization,
      privacyCeiling: { version: 1, allowedCategories: ["operator_evidence"] } as const,
    };
    await sql(`INSERT INTO clockgrove.referee_budgets(tenant_id,world_id,enabled,limit_microusd)
      VALUES ('${tenantId}','${worldId}',true,360);
      UPDATE clockgrove.world_memberships SET roles=ARRAY['owner'],
        grants=grants || ARRAY['runtime:world-operate','runtime:world-inspect'],
        privacy_ceiling='{"version":1,"allowedCategories":["public_scene","operator_evidence"]}'
      WHERE principal_id='reader'`);
    const alias = {
      alias: "referee",
      policyVersion: "fixture",
      routes: [
        {
          id: "primary",
          provider: "scripted",
          model: "fixture@1",
          credential: null,
          priceUsdPerMTok: { input: 0, output: 5 },
        },
      ],
      maxInputTokens: 8192,
      maxOutputTokens: 64,
      timeouts: { firstByteMs: 1000, idleMs: 50, totalMs: 3000 },
    } as const;
    const scripted = new ScriptedModelProvider({
      primary: [
        { kind: "reply", chunks: ['{"q":"none","next":"none"}'], inputTokens: 30, outputTokens: 8 },
        { kind: "stall", chunks: ['{"proposal":'] },
        { kind: "reply", chunks: ['{"q":"none","next":"none"}'], inputTokens: 31, outputTokens: 7 },
      ],
    });
    let gatewayLimit = 1000;
    const gateway = createModelGateway({
      aliases: [alias],
      adapters: { scripted },
      budget: new InMemoryModelBudget(() => gatewayLimit),
      accounting: "settle-with-turn",
    });
    const usageSecret = "deployment";
    const model = {
      gateway,
      alias,
      usageSecret,
      words: { ...structuredWords(gateway, alias), usageSecret },
    };
    const menu = {
      acts: [],
      place: { name: "Hall", description: "An empty hall." },
      things: [],
      people: [],
      exits: [],
    };
    const spent = () => sql("SELECT spent_microusd FROM clockgrove.referee_budgets");
    await withClient(fixture.environment, async (client) => {
      const usage = new PostgreSqlUsageAdmission(client);
      const dispatch = (callId: string, words = false) =>
        dispatchVisitorReferee(
          client,
          authorization,
          visitor,
          {
            timelineId,
            partitionId,
            request: {
              alias: alias.alias,
              callId,
              tenantId,
              worldId,
              principalId: identity.principalId,
              personaId: identity.personaId,
              spaceId,
              action: "Pry the drawer",
              ...(words ? { menu } : { tool: "hammer", target: "drawer" }),
            },
          },
          model,
        );
      await usage.setMode(operator, scope, { mode: "restricted", reason: "subscription_lapsed" });
      expect(await dispatch("restricted")).toMatchObject({ ok: false });
      await usage.setMode(operator, scope, { mode: "active", reason: null });
      expect(await spent()).toBe("0");
      expect(scripted.calls).toHaveLength(0);
      const limitCalls = (who: "world" | "player", limit: number | null) =>
        usage.setBudget(operator, scope, {
          scope: who,
          category: "model_call",
          quantity: "calls",
          period: "total",
          limit,
        });
      // PostgreSQL sequences survive rollback. Only the retried read and partial response succeed.
      await sql(`CREATE SEQUENCE writes;
        CREATE FUNCTION fail_cost() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
        BEGIN
          IF nextval('public.writes') NOT IN (2,5) THEN RAISE EXCEPTION 'unavailable'; END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER fail_cost BEFORE INSERT ON clockgrove.feature_model_calls
        FOR EACH ROW EXECUTE FUNCTION fail_cost()`);
      await limitCalls("world", 2);
      await limitCalls("player", 2);
      expect(await dispatch("read", true)).toMatchObject({
        ok: true,
        reply: { status: "completed" },
      });
      expect(await spent()).toBe("40");
      for (const who of ["world", "player"] as const) {
        await limitCalls(who, 1);
        expect(await dispatch(who, who === "player")).toMatchObject({ ok: false });
        await limitCalls(who, null);
      }
      await usage.registerHook(
        operator,
        scope,
        "https://hooks.example.com/admit",
        "hooks.example.com",
      );
      const hook = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async () =>
          Response.json({ admit: false, reason: "subscription_lapsed" }),
        );
      try {
        expect(await dispatch("hook")).toMatchObject({ ok: false });
        expect(hook).toHaveBeenCalledTimes(1);
        expect(JSON.parse(String(hook.mock.calls[0]![1]?.body))).toMatchObject({
          type: "usage.admission",
          admission: { source: "private_referee", principalId: "reader", category: "model_call" },
        });
      } finally {
        hook.mockRestore();
      }
      await usage.registerHook(operator, scope, null, "disabled");
      expect(scripted.calls).toHaveLength(1);
      expect(await spent()).toBe("40");
      gatewayLimit = 0;
      expect(await dispatch("unsent")).toMatchObject({
        ok: true,
        reply: { status: "failed", record: { attempts: [], costMicrousd: 0 } },
      });
      expect(await spent()).toBe("40");
      expect(scripted.calls).toHaveLength(1);
      gatewayLimit = 1000;
      expect(await dispatch("partial")).toMatchObject({
        ok: true,
        reply: { status: "failed", record: { costMicrousd: null } },
      });
      expect(scripted.calls).toHaveLength(2);
      expect(await spent()).toBe("360");
      expect(
        await sql(
          "SELECT evidence->>'costMicrousd' FROM clockgrove.feature_model_calls WHERE call_id='read'",
        ),
      ).toBe("40");
      expect(
        await sql(
          "SELECT evidence->'costMicrousd' FROM clockgrove.feature_model_calls WHERE call_id='partial'",
        ),
      ).toBe("null");
      const judge = personalDetailsDecider(
        {},
        moderationShadowPolicy(JSON.stringify({ modelAlias: "judge", model: "test/judge" }))!,
        scope,
        authorization,
        (operation) => operation(client),
        {
          async decide() {
            return {
              answer: { type: "choice", label: "safe", confidence: 1 },
              inputTokens: 1,
              outputTokens: 1,
              reportedCostUsd: 0.000003,
              responseModel: null,
            };
          },
        },
      )!;
      expect(
        await judge.pick({
          alias: "judge",
          callId: "screen",
          state: "private",
          instructions: "Classify.",
          options: { safe: "safe", unsafe: "unsafe" },
        }),
      ).toMatchObject({ status: "completed" });
      expect(await sql("SELECT last_value FROM writes")).toBe("7");
      await sql(`UPDATE clockgrove.referee_budgets SET limit_microusd=680;
        CREATE TRIGGER fail_settlement BEFORE DELETE ON clockgrove.usage_reservations
        FOR EACH ROW EXECUTE FUNCTION fail_cost()`);
      expect(await dispatch("priced", true)).toMatchObject({
        ok: true,
        reply: { status: "completed" },
      });
      expect(await sql("SELECT last_value FROM writes")).toBe("11");
      expect(errors.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
        {
          event: "visitor-referee-accounting-failed",
          callId: "unsent",
          costMicrousd: 0,
          usage: { calls: 0, inputTokens: 0, outputTokens: 0 },
        },
        {
          event: "personal-details-accounting-failed",
          callId: "screen",
          costMicrousd: 3,
          usage: { calls: 1, inputTokens: 1, outputTokens: 1 },
        },
        {
          event: "visitor-words-settlement-failed",
          callId: "priced",
          costMicrousd: 35,
          usage: { calls: 1, inputTokens: 31, outputTokens: 7 },
        },
        {
          event: "visitor-words-accounting-failed",
          callId: "priced",
          costMicrousd: 35,
          usage: { calls: 1, inputTokens: 31, outputTokens: 7 },
        },
      ]);
    });
  });
});
