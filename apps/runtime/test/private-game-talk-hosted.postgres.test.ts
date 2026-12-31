// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5
// test-claim: A hosted world's private-game character answers talk through the world's gateway,
//   usage-admitted and settled as the world's system principal, never sending a fact only the
//   player saw; models off, a failed call and a spent world budget answer the pack's line, play
//   goes on and each answer is journaled.

// Issue 1925: a hosted world's character answers talk through the world's gateway, each call
// usage-admitted and settled in the world's PostgreSQL as the world's system principal. Models off,
// a spent budget and a failed call answer the pack's line, and play goes on.
import { createHash } from "node:crypto";
import { decodeBrowserScope, decodeOpaqueId } from "@clockgrove/contracts";
import { ScriptedModelProvider } from "@clockgrove/model-gateway";
import { PostgreSqlUsageAdmission } from "@clockgrove/persistence";
import { expect, it, vi } from "vitest";
import { lighthouseSource } from "../../../packages/simulator/test/fixtures/winnability.js";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local JavaScript helpers have no declaration file.
import { applyMigrations, applySqlFile, psqlQuery, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { privateGameDefinition, serializePrivateGameDefinition } from "../local/world-pack.js";
import { hostedCharacterTalk } from "../src/character-talk.js";
import {
  privateGameTalkPort,
  type RuntimeEnvironment,
  settleWithRetry,
} from "../src/cloudflare-entry.js";
import { NO_CALL } from "../src/cost-totals.js";
import { PrivateGameHost, privateGameDefinitionKey } from "../src/hosted-private-games.js";
import { worldModelGateway } from "../src/model-gateway-choice.js";
import { objectStorage } from "./object-storage.js";
import { connect, connectionString, type DatabaseFixture } from "./world-fixture.js";

const ORIGIN = "https://hosted-talk.example";
const PLANTED = "PLANTED-FACT-7Q";
const GRUNT = "The Pilot only grunts.";
const ROUTE = "vercel-ai-gateway/claude-opus-5.5";
const scope = decodeBrowserScope({
  tenantId: "tenant-a",
  worldId: "world-a",
  timelineId: "timeline-a",
  spaceId: "space-a",
});

/** The lighthouse with a pilot in the gallery, published as a deploy does, in the seed's world. */
async function published() {
  const source = await lighthouseSource((policy) => ({
    ...policy,
    entities: policy.entities.map((entity) =>
      entity.id === "beacon.axe-01"
        ? { ...entity, description: `A sharp axe. ${PLANTED}` }
        : entity,
    ),
    game: {
      characters: [
        {
          id: "beacon.pilot",
          placeId: "beacon.gallery",
          persona: "The harbour pilot, who watches the gallery.",
          speech: "Short and gruff.",
          unavailable: GRUNT,
        },
      ],
    },
  }));
  const { definition } = (await privateGameDefinition(source as never))!;
  const { tenantId, worldId, timelineId } = scope;
  const bytes = serializePrivateGameDefinition({
    ...definition,
    state: { ...definition.state, tenantId, worldId, timelineId },
  });
  return {
    bytes,
    digest: createHash("sha256").update(bytes).digest("hex"),
    space: definition.policy.spaceDefinitions[0]!.id,
  };
}

/** One `PrivateGameDO`'s host as the Worker composes it, with `env`'s gateway key. */
function host(
  game: Awaited<ReturnType<typeof published>>,
  env: RuntimeEnvironment,
  adapter?: ScriptedModelProvider,
) {
  const games = new PrivateGameHost(
    { storage: objectStorage() },
    {
      RUNTIME_ORIGIN: ORIGIN,
      ASSETS_BUCKET: {
        get: async (key) =>
          key === privateGameDefinitionKey(game.digest)
            ? { arrayBuffer: async () => new Uint8Array(game.bytes).buffer }
            : null,
      },
      TRUSTED_ISSUERS: "[]",
    },
    undefined,
    privateGameTalkPort(env, adapter),
  );
  const call = async (route: string, token?: string, body?: object) => {
    const response = await games.fetch(
      new Request(`${ORIGIN}/v1/private-games${route}`, {
        method: body ? "POST" : "GET",
        headers: {
          "clockgrove-private-game-digest": game.digest,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    );
    const text = await response.text();
    expect(response.status, text).toBe(200);
    return JSON.parse(text);
  };
  return async () => {
    const { answer, token } = await call("", undefined, {});
    const act = (action: object) => call(`/${answer.gameId}/act`, token, action);
    const ask = async (topic: string) =>
      (await act({ kind: "talk", characterId: "beacon.pilot", topic })).speech?.map(
        ({ text }: { text: string }) => text,
      );
    const replies = async () =>
      (await call(`/${answer.gameId}/journal`, token)).journal.flatMap(
        (entry: { kind: string; action?: { kind: string; reply?: object } }) =>
          entry.kind === "action" && entry.action?.kind === "talk" ? [entry.action.reply] : [],
      );
    return { act, ask, replies };
  };
}

it("a hosted character answers within the world's usage admission, and the pack's line with models off, a spent budget or a failed call", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    await applySqlFile(fixture.tools, fixture.environment, "tests/database/seed.sql");
    await psqlQuery(
      fixture.tools,
      fixture.environment,
      `UPDATE clockgrove.world_memberships
          SET roles = ARRAY['owner'], grants = grants || ARRAY['runtime:world-inspect', 'runtime:world-operate'],
              privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","operator_evidence"]}'
        WHERE principal_id = 'principal-a'`,
    );
    const owner = {
      tenantId: scope.tenantId,
      principalId: decodeOpaqueId("principal-a", "PrincipalId"),
      privacyCeiling: {
        version: 1 as const,
        allowedCategories: ["public_scene" as const, "operator_evidence" as const],
      },
    };
    const game = await published();
    // The world's call budget, kept in the space a private game's calls are admitted in: the
    // definition's first.
    const budget = async (limit: number) => {
      await new PostgreSqlUsageAdmission(connect(fixture.environment)).setBudget(owner, scope, {
        scope: "world",
        category: "model_call",
        quantity: "calls",
        period: "total",
        limit,
      });
      await psqlQuery(
        fixture.tools,
        fixture.environment,
        `UPDATE clockgrove.usage_budgets SET space_id = '${game.space}'`,
      );
    };
    const tally = async () =>
      (
        await psqlQuery(
          fixture.tools,
          fixture.environment,
          "SELECT calls || ',' || input_tokens || ',' || output_tokens FROM clockgrove.usage_tallies WHERE scope = 'world' AND category = 'model_call'",
        )
      ).trim();
    const held = async () =>
      (
        await psqlQuery(
          fixture.tools,
          fixture.environment,
          "SELECT count(*) FROM clockgrove.usage_reservations WHERE source = 'private_character'",
        )
      ).trim();
    const env = {
      HYPERDRIVE: { connectionString: connectionString(fixture.environment) },
    } as RuntimeEnvironment;

    // Models off: no gateway key, and the pilot answers the pack's line.
    const off = await host(game, env)();
    await off.act({ kind: "move", exit: "north" });
    expect(await off.ask("Who are you?")).toEqual([GRUNT]);

    // Models on: the first call is admitted, answered and settled; the next one fails and is
    // settled too; a third is refused by the world's spent call budget before any model call.
    await budget(2);
    const scripted = new ScriptedModelProvider({
      [ROUTE]: [
        { kind: "reply", chunks: ["You put the hammer down."], inputTokens: 120, outputTokens: 6 },
        { kind: "http", status: 500 },
      ],
    });
    const on = await host(game, { ...env, VERCEL_AI_GATEWAY_API_KEY: "v" }, scripted)();
    await on.act({ kind: "pickup", objectId: "beacon.axe-01" });
    await on.act({ kind: "pickup", objectId: "beacon.hammer" });
    await on.act({ kind: "move", exit: "north" });
    await on.act({ kind: "drop", objectId: "beacon.hammer" });
    expect(await on.ask("What did I put down?")).toEqual(["You put the hammer down."]);
    const sent = JSON.stringify(scripted.calls[0]);
    expect(sent).toContain("put down the Hammer");
    expect(sent).not.toContain(PLANTED);
    expect(sent).not.toContain("take the Axe");
    await expect.poll(tally).toBe("1,120,6");
    expect(await on.ask("Was there a storm?")).toEqual([GRUNT]);
    await expect.poll(held).toBe("0");
    // The failed call counts, with its tokens unknown; the spent budget refuses the next one.
    await expect.poll(tally).toBe("2,120,6");
    expect(await on.ask("Anything else?")).toEqual([GRUNT]);
    expect(scripted.calls).toHaveLength(2);

    // Play goes on, nothing the pilot said moved a thing or scored, and the journal keeps each
    // answer, so a resume never asks again.
    const moved = await on.act({ kind: "pickup", objectId: "beacon.hammer" });
    expect([moved.inventory.length, moved.score]).toEqual([2, 0]);
    expect(await on.replies()).toEqual([
      { text: "You put the hammer down.", source: "model" },
      { text: GRUNT, source: "fallback", why: "failed" },
      { text: GRUNT, source: "fallback", why: "budget" },
    ]);
    expect(await off.replies()).toEqual([{ text: GRUNT, source: "fallback", why: "off" }]);
  });
}, 120_000);

it("releases the hold of an admission refused after the database's hold, or never answered, with no usage", async () => {
  const settled: [string, object][] = [];
  const port = (admit: () => Promise<{ admitted: false; cause: string }>) =>
    hostedCharacterTalk({
      scope,
      gateway: worldModelGateway({ VERCEL_AI_GATEWAY_API_KEY: "v" }),
      admit,
      settle: (call, usage) => void settled.push([call, usage]),
      accounting: { record: async () => undefined } as never,
      adapter: new ScriptedModelProvider({ [ROUTE]: [] }),
    })!;
  const request = {
    characterId: "beacon.pilot",
    name: "the Pilot",
    persona: "",
    speech: "",
    knew: [],
    memories: [],
    question: "Who are you?",
  };
  expect(
    await port(async () => ({ admitted: false, cause: "usage_admission_refused:hook" }))(request),
  ).toEqual({ refused: "budget" });
  expect(
    await port(async () => {
      throw new Error("hook timed out");
    })(request),
  ).toEqual({ refused: "failed" });
  expect(settled.map(([, usage]) => usage)).toEqual([NO_CALL, NO_CALL]);
});

it("retries a failed settlement under the same call, and logs one still unsettled", async () => {
  const record = { tenantId: "tenant-a", worldId: "world-a", call: "c-1", usage: NO_CALL };
  let failures = 2;
  const flaky = vi.fn(async () => {
    if (failures-- > 0) throw new Error("connection reset");
  });
  await settleWithRetry(flaky, record, [0, 0, 0]);
  expect(flaky).toHaveBeenCalledTimes(3);
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const down = vi.fn(async () => {
    throw new Error("down");
  });
  await settleWithRetry(down, record, [0, 0]);
  expect(down).toHaveBeenCalledTimes(3);
  expect(error).toHaveBeenCalledOnce();
  expect(JSON.parse(String(error.mock.calls[0]![0]))).toMatchObject({
    event: "private-character-settle-failed",
    call: "c-1",
  });
  error.mockRestore();
});
