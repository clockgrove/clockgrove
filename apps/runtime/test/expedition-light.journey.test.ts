// test-tier: 0
// test-seconds: 5.3
// test-claim: A guest plays the expedition fixture over /mcp: every answer carries how much light
//   is left, the low warning and the light going out are said, a dark treasure pickup is refused as
//   too dark, refill is offered by the light and the source's name, and the stone is brought home.

import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, expect, it } from "vitest";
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
  "../../../packages/simulator/test/fixtures/engine-expedition",
);
const ORIGIN = "https://cave.example";
const LANTERN = { id: "cave.lantern", name: "lantern", capacity: 6 };

let owner: string;
let script: string;
let definition: Uint8Array;
let world: InstanceType<typeof Miniflare> | undefined;

beforeAll(async () => {
  owner = await mkdtemp(path.join(tmpdir(), "expedition-light-"));
  const published = await privateGameDefinition(await localWorldSource(PACK));
  if (!published) throw new Error("the expedition pack defines no private game");
  definition = serializePrivateGameDefinition(published.definition);
  script = await bundleLocalWorker(owner, ENTRY);
}, 60_000);

afterAll(async () => {
  await world?.dispose();
  await rm(owner, { recursive: true, force: true });
});

it("tells a guest how much light is left, warns low and out, and offers the refill by name", async () => {
  const digest = createHash("sha256").update(definition).digest("hex");
  world = new Miniflare(
    convertV4MiniflareOptions({
      name: "expedition-light",
      host: "127.0.0.1",
      rootPath: owner,
      modulesRoot: path.dirname(script),
      modules: true,
      scriptPath: script,
      compatibilityDate: "2026-10-01",
      compatibilityFlags: ["nodejs_compat"],
      resourcePersistencePath: path.join(owner, digest),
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
  await world.ready;
  await (await world.getR2Bucket("ASSETS_BUCKET")).put(
    privateGameDefinitionKey(digest),
    definition,
  );
  const client = new Client(
    { name: "guest", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
      fetch: async (url, init) => {
        const request = new Request(url, init);
        const response = await world!.dispatchFetch(request.url, {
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
  let as = {};
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: { ...as, ...args } });
    return JSON.parse((result.content as { text: string }[])[0]!.text) as Record<string, any>;
  };
  // Entry 1: every act answer carries the light left, in the pack's name and capacity.
  const act = async (action: Record<string, unknown>, left?: number) => {
    const answer = await call("act", { action });
    expect(answer.lightLeft, JSON.stringify(action)).toEqual({
      ...LANTERN,
      left: expect.any(Number),
    });
    if (left !== undefined) expect(answer.lightLeft.left, JSON.stringify(action)).toBe(left);
    return answer;
  };
  const walk = async (...exits: string[]) => {
    let answer: Record<string, any> = {};
    for (const exit of exits) answer = await act({ kind: "move", exit });
    return answer;
  };

  const started = await call("start_game");
  as = { gameId: started.gameId, token: started.token };
  expect(started.answer.lightLeft).toEqual({ ...LANTERN, left: 6 });

  await act({ kind: "pickup", objectId: "cave.lantern" }, 6);
  await act({ kind: "light", target: "cave.lantern" }, 5);
  await walk("mouth", "seep");
  const low = await act({ kind: "wait" }, 2);
  expect(low.sounds).toContain("The lantern is burning low: 2 of 6 left.");
  // The recap replays that answer with its warning and its structured reading.
  const { answers } = await call("recap");
  expect(answers.at(-1)).toMatchObject({
    sounds: expect.arrayContaining(["The lantern is burning low: 2 of 6 left."]),
    lightLeft: { ...LANTERN, left: 2 },
  });
  expect((await act({ kind: "wait" }, 1)).sounds ?? []).not.toContain("The lantern goes out.");
  // Entry 2: the answer on the burn that empties the lantern says it went out.
  expect((await act({ kind: "wait" }, 0)).sounds).toContain("The lantern goes out.");

  const gallery = await walk("stairs", "ledge", "gallery");
  expect(gallery.sounds).toContain("The air tastes of metal. Bad air! Head back to the ledge.");
  // Entry 4: a dark pickup of the treasure says the light being out is why.
  expect((await act({ kind: "pickup", objectId: "cave.stone" }, 0)).refusal).toEqual({
    code: "too-dark",
    reason: "The lantern is out, so it is too dark to take the stone.",
  });
  await walk("ledge", "stairs", "seep");

  // Entry 3: the refill is offered naming the light and its source, never as a use on itself.
  const { actions } = await call("look");
  expect(actions).toContainEqual({ kind: "refill", target: "cave.lantern", from: "seep" });
  expect(actions.filter(({ kind }: { kind: string }) => kind === "use")).toEqual([]);
  await act({ kind: "refill", target: "cave.lantern", from: "seep" }, 6);
  await act({ kind: "light", target: "cave.lantern" }, 5);
  await walk("stairs", "ledge", "gallery");
  expect((await act({ kind: "pickup", objectId: "cave.stone" }, 1)).refusal).toBeUndefined();

  // Entry 5: the stone is carried home and the game is won.
  const home = await walk("ledge", "stairs", "seep", "mouth", "hut");
  expect(home.outcome).toBe("won");
}, 60_000);
