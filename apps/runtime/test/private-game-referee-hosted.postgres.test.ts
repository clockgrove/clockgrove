// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 2
// test-claim: A hosted private game's referee plays the act it picks within the world's usage
//  admission (private_referee), and refuses referee-budget or referee-off in plain words while
//  named actions go on.
// Issue 1952: a hosted private game's referee rules the player's own words through the world's
// gateway, each call usage-admitted and settled as the world's system principal under
// `private_referee`. A spent budget and models off refuse in plain words, and named actions go on.
import { createHash } from "node:crypto";
import { decodeBrowserScope, decodeOpaqueId } from "@clockgrove/contracts";
import type { DecisionAdapter, DecisionCall } from "@clockgrove/model-gateway";
import { PostgreSqlUsageAdmission } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { lighthouseSource } from "../../../packages/simulator/test/fixtures/winnability.js";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local JavaScript helpers have no declaration file.
import { applyMigrations, applySqlFile, psqlQuery, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { privateGameDefinition, serializePrivateGameDefinition } from "../local/world-pack.js";
import { privateGameRefereePort, type RuntimeEnvironment } from "../src/cloudflare-entry.js";
import { PrivateGameHost, privateGameDefinitionKey } from "../src/hosted-private-games.js";
import { objectStorage } from "./object-storage.js";
import { connect, connectionString, type DatabaseFixture } from "./world-fixture.js";

const ORIGIN = "https://hosted-referee.example";
const scope = decodeBrowserScope({
  tenantId: "tenant-a",
  worldId: "world-a",
  timelineId: "timeline-a",
  spaceId: "space-a",
});

it("a hosted referee plays the act it picks within the world's usage admission, and refuses in plain words when spent or off", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    await applySqlFile(fixture.tools, fixture.environment, "tests/database/seed.sql");
    const sql = async (query: string) =>
      (await psqlQuery(fixture.tools, fixture.environment, query)).trim();
    await sql(`UPDATE clockgrove.world_memberships SET roles = ARRAY['owner'], grants = grants || ARRAY['runtime:world-inspect', 'runtime:world-operate'],
      privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","operator_evidence"]}' WHERE principal_id = 'principal-a'`);
    const { definition } = (await privateGameDefinition(
      (await lighthouseSource((policy) => policy)) as never,
    ))!;
    const bytes = serializePrivateGameDefinition({
      ...definition,
      state: {
        ...definition.state,
        tenantId: scope.tenantId,
        worldId: scope.worldId,
        timelineId: scope.timelineId,
      },
    });
    const digest = createHash("sha256").update(bytes).digest("hex");
    // The world's one-call budget, in the space a private game's calls are admitted in.
    await new PostgreSqlUsageAdmission(connect(fixture.environment)).setBudget(
      {
        tenantId: scope.tenantId,
        principalId: decodeOpaqueId("principal-a", "PrincipalId"),
        privacyCeiling: { version: 1, allowedCategories: ["public_scene", "operator_evidence"] },
      },
      scope,
      { scope: "world", category: "model_call", quantity: "calls", period: "total", limit: 1 },
    );
    await sql(
      `UPDATE clockgrove.usage_budgets SET space_id = '${definition.policy.spaceDefinitions[0]!.id}'`,
    );

    // The stand-in picks the offer that goes north, and sees the hold its call was admitted under.
    const calls: DecisionCall[] = [];
    const held: string[] = [];
    const adapter: DecisionAdapter = {
      async decide(call) {
        calls.push(call);
        held.push(
          await sql("SELECT source || ',' || principal_id FROM clockgrove.usage_reservations"),
        );
        const options = call.question.type === "choice" ? call.question.options : {};
        const label = Object.keys(options).find(
          (key) => key.startsWith("act_") && /exit north/u.test(options[key] ?? ""),
        );
        return {
          answer: { type: "choice", label: label ?? "none", confidence: 0.9 },
          inputTokens: 40,
          outputTokens: 2,
          reportedCostUsd: 0,
          responseModel: call.route.model,
        };
      },
    };
    const play = async (env: RuntimeEnvironment) => {
      const games = new PrivateGameHost(
        { storage: objectStorage() },
        {
          RUNTIME_ORIGIN: ORIGIN,
          ASSETS_BUCKET: {
            get: async (key) =>
              key === privateGameDefinitionKey(digest)
                ? { arrayBuffer: async () => new Uint8Array(bytes).buffer }
                : null,
          },
          TRUSTED_ISSUERS: "[]",
        },
        undefined,
        undefined,
        privateGameRefereePort(env, adapter),
      );
      const call = async (route: string, token?: string, body?: object) => {
        const response = await games.fetch(
          new Request(`${ORIGIN}/v1/private-games${route}`, {
            method: body ? "POST" : "GET",
            headers: {
              "clockgrove-private-game-digest": digest,
              ...(token ? { authorization: `Bearer ${token}` } : {}),
            },
            ...(body ? { body: JSON.stringify(body) } : {}),
          }),
        );
        const text = await response.text();
        expect(response.status, text).toBe(200);
        return JSON.parse(text);
      };
      const { answer, token } = await call("", undefined, {});
      return (action: object) => call(`/${answer.gameId}/act`, token, action);
    };
    const env = {
      HYPERDRIVE: { connectionString: connectionString(fixture.environment) },
    } as RuntimeEnvironment;
    const tally = () =>
      sql(
        "SELECT calls || ',' || input_tokens || ',' || output_tokens FROM clockgrove.usage_tallies WHERE scope = 'world' AND category = 'model_call'",
      );

    const on = await play({ ...env, VERCEL_AI_GATEWAY_API_KEY: "v" });
    const climbed = await on({ kind: "referee", action: "Climb up to the gallery." });
    expect([climbed.turn, climbed.ruling.act, climbed.look.name]).toEqual([
      1,
      { kind: "move", exit: "north" },
      "Chart gallery",
    ]);
    expect(held).toEqual(["private_referee,system:world:world-a"]);
    await expect.poll(tally).toBe("1,40,2");
    await expect.poll(() => sql("SELECT count(*) FROM clockgrove.usage_reservations")).toBe("0");
    expect(JSON.stringify(calls)).not.toContain(climbed.guestId);

    // The world's one call is spent: refused before any model call, with no turn; named play goes on.
    const spent = await on({ kind: "referee", action: "Climb back down." });
    expect([spent.turn, spent.refusal]).toEqual([
      1,
      {
        code: "referee-budget",
        reason:
          "This world has spent what it allows for free-form words for now. Named actions still work; try one of the actions look lists.",
      },
    ]);
    expect(calls).toHaveLength(1);
    expect((await on({ kind: "move", exit: "south" })).turn).toBe(2);

    // Models off: no gateway key, no port, and referee actions are refused `referee-off`.
    expect(privateGameRefereePort(env)(definition)).toBeUndefined();
    const off = await play(env);
    const juggled = await off({ kind: "referee", action: "Juggle the stones." });
    expect([juggled.turn, juggled.refusal]).toEqual([
      0,
      {
        code: "referee-off",
        reason:
          "Free-form words are switched off in this world. Named actions still work; try one of the actions look lists.",
      },
    ]);
    expect((await off({ kind: "move", exit: "north" })).turn).toBe(1);
    expect(calls).toHaveLength(1);
  });
}, 120_000);
