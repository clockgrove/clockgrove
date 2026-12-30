// test-tier: 1 (30s)
// test-reason: Starts a server
// test-seconds: 10
// test-claim: Two guests win Bellwater together through /mcp: one starts and invites, the other
//   joins, and each banks a treasure.
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { bundleLocalWorker } from "../local/world.js";
import {
  localWorldSource,
  privateGameDefinition,
  serializePrivateGameDefinition,
} from "../local/world-pack.js";
import { privateGameDefinitionKey } from "../src/hosted-private-games.js";

const require = createRequire(import.meta.url);
const runtimeRequire = createRequire(require.resolve("wrangler/package.json"));
const { Miniflare, convertV4MiniflareOptions } = runtimeRequire("miniflare");

const ENTRY = path.resolve(import.meta.dirname, "../src/cloudflare-entry.ts");
const PACK = path.resolve(
  import.meta.dirname,
  "../../../packages/simulator/test/fixtures/cave-engine",
);
const ORIGIN = "https://bellwater.example";

it("two guests win Bellwater together through /mcp with the invitations of any private game", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(path.join(tmpdir(), "bellwater-together-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const [script, published] = await Promise.all([
    bundleLocalWorker(directory, ENTRY),
    privateGameDefinition((await localWorldSource(PACK)) as never),
  ]);
  const definition = serializePrivateGameDefinition(published!.definition);
  const digest = createHash("sha256").update(definition).digest("hex");
  const world = new Miniflare(
    convertV4MiniflareOptions({
      name: "bellwater-together",
      host: "127.0.0.1",
      rootPath: directory,
      modulesRoot: path.dirname(script),
      modules: true,
      scriptPath: script,
      compatibilityDate: "2026-10-01",
      compatibilityFlags: ["nodejs_compat"],
      resourcePersistencePath: path.join(directory, "state"),
      cf: false,
      durableObjects: { PRIVATE_GAME_DO: { className: "PrivateGameDO", useSQLite: true } },
      r2Buckets: ["ASSETS_BUCKET"],
      bindings: {
        RUNTIME_ORIGIN: ORIGIN,
        CLIENT_ORIGINS: "[]",
        TRUSTED_ISSUERS: "[]",
        PROVIDER_ENVIRONMENT: "local",
        PRIVATE_GAME_DEFINITION: digest,
      },
    }),
  );
  onTestFinished(() => world.dispose());
  await world.ready;
  await (await world.getR2Bucket("ASSETS_BUCKET")).put(
    privateGameDefinitionKey(digest),
    definition,
  );

  // One MCP client per guest; `as` is that guest's own gameId and token.
  const guest = async () => {
    const client = new Client(
      { name: "guest", version: "1.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
        fetch: async (url, init) => {
          const request = new Request(url, init);
          const response = await world.dispatchFetch(request.url, {
            method: request.method,
            headers: Object.fromEntries(request.headers),
            ...(request.method === "POST" && { body: await request.text() }),
          });
          return new Response(response.body, {
            status: response.status,
            headers: Object.fromEntries(response.headers),
          });
        },
      }),
    );
    const self = {
      as: {} as Record<string, unknown>,
      call: async (name: string, args: Record<string, unknown> = {}) => {
        const result = await client.callTool({ name, arguments: { ...self.as, ...args } });
        return JSON.parse((result.content as { text: string }[])[0]!.text) as Record<string, any>;
      },
      act: async (action: Record<string, unknown>) => {
        const answer = await self.call("act", { action });
        expect(answer.refusal, JSON.stringify(action)).toBeUndefined();
        return answer;
      },
      go: async (...exits: string[]) => {
        for (const exit of exits) await self.act({ kind: "move", exit });
      },
    };
    return self;
  };
  const [ada, bo] = [await guest(), await guest()];

  const started = await ada.call("start_game", { name: "Ada" });
  ada.as = { gameId: started.gameId, token: started.token };
  const { invitation } = await ada.call("invite");
  const joined = await bo.call("join_game", { invitation, name: "Bo" });
  bo.as = { gameId: joined.gameId, token: joined.token };
  expect(joined.gameId).toBe(started.gameId);
  expect(joined.answer.people).toContainEqual({
    id: "visitor-person-1",
    name: "Ada",
    kind: "visitor",
  });
  // Two seats, both taken.
  expect((await ada.call("invite")).error).toBe("game-full");

  const id = (name: string) => `bellwater.${name}`;
  // Ada brings the tide bell home and sets it down; Bo banks it.
  await ada.act({ kind: "pickup", objectId: id("lantern") });
  await ada.go("mouth", "seep", "choir");
  await ada.act({ kind: "pickup", objectId: id("fork") });
  await ada.act({ kind: "pickup", objectId: id("bell") });
  await ada.go("seep", "mouth", "hut");
  await ada.act({ kind: "give", objectId: id("fork"), characterId: id("hermit") });
  await ada.act({ kind: "drop", objectId: id("bell") });
  await bo.act({ kind: "pickup", objectId: id("bell") });
  expect((await bo.act({ kind: "deposit", objectId: id("bell") })).score).toBe(1);

  // Ada takes the key and the lit lantern to the vault for the pearl stone and banks it.
  await ada.act({ kind: "pickup", objectId: id("key") });
  await ada.go("mouth", "stairs", "ledge", "gallery", "span");
  await ada.act({ kind: "light", target: id("lantern") });
  await ada.go("kiln", "well");
  await ada.act({ kind: "use", toolId: id("lantern"), targetId: id("latch"), use: "open" });
  await ada.go("vault");
  await ada.act({ kind: "pickup", objectId: id("stone") });
  await ada.go("well", "kiln", "span", "gallery", "ledge", "stairs", "mouth", "hut");
  expect(await ada.act({ kind: "deposit", objectId: id("stone") })).toMatchObject({
    score: 2,
    maximumScore: 2,
    outcome: "won",
  });

  expect((await bo.call("look")).answer).toMatchObject({ score: 2, outcome: "won" });
  const { perceptions } = await bo.call("wait_for_perceptions", { after: 0 });
  expect(perceptions.map(({ perception }: { perception: unknown }) => perception)).toContainEqual({
    kind: "won",
    text: "Ada won the game.",
  });
});
