// test-tier: 1 (30s)
// test-reason: Starts a server
// test-seconds: 6
// test-claim: Two guests over /mcp carry a chest too heavy for one through a door and up a stair:
//   the lift is offered, nothing moves until the other accepts, each move takes both, and letting
//   go sets it down
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { lighthouseSource } from "../../../packages/simulator/test/fixtures/winnability.js";
import { bundleLocalWorker } from "../local/world.js";
import { privateGameDefinition, serializePrivateGameDefinition } from "../local/world-pack.js";
import { privateGameDefinitionKey } from "../src/hosted-private-games.js";

const require = createRequire(import.meta.url);
const runtimeRequire = createRequire(require.resolve("wrangler/package.json"));
const { Miniflare, convertV4MiniflareOptions } = runtimeRequire("miniflare");

const ENTRY = path.resolve(import.meta.dirname, "../src/cloudflare-entry.ts");
const ORIGIN = "https://lift.example";

/**
 * The lighthouse as a carrying game for two: a sea chest in the hall that takes two to lift, the
 * hall's door north to the gallery, and a stair climbed up from there to the lantern room.
 */
async function lighthouse() {
  const source = await lighthouseSource((policy) => ({
    ...policy,
    carrying: true,
    game: { visitors: { maximum: 2 } },
    spaces: policy.spaces.map(({ denyEntry: _closed, ...space }) => ({
      ...space,
      exits: space.exits.map((exit) =>
        space.id === "beacon.hall" && exit.name === "north"
          ? { ...exit, name: "door" }
          : space.id === "beacon.gallery" && exit.name === "up"
            ? { ...exit, name: "stair", way: { climb: true } }
            : exit,
      ),
    })),
    mobility: {
      ...policy.mobility!,
      archetypes: policy.mobility!.archetypes.map((kind) =>
        kind.id === "beacon.chest-kind" ? { ...kind, mobility: "world" as const } : kind,
      ),
    },
  }));
  (source.manifest as { facts: unknown }).facts = [
    ["beacon.chest", "mass", 20000],
    ["beacon.chest", "size", "two-person"],
  ].map(([subject, fact, value]) => ({ subject, fact, status: "confirmed", value }));
  return source;
}

/** The pack's game on a local Worker, with one MCP client per guest. */
async function open(onTestFinished: (cleanup: () => Promise<void>) => void) {
  const directory = await mkdtemp(path.join(tmpdir(), "guest-lift-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const [script, published] = await Promise.all([
    bundleLocalWorker(directory, ENTRY),
    privateGameDefinition((await lighthouse()) as never),
  ]);
  const definition = serializePrivateGameDefinition(published!.definition);
  const digest = createHash("sha256").update(definition).digest("hex");
  const world = new Miniflare(
    convertV4MiniflareOptions({
      name: "guest-lift",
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
      act: (action: Record<string, unknown>) => self.call("act", { action }),
      place: async () => (await self.call("look")).answer.look.name as string,
      feed: async () =>
        (await self.call("wait_for_perceptions", { after: 0 })).perceptions.map(
          ({ perception }: { perception: { text?: string } }) => perception.text,
        ),
    };
    return self;
  };
  return { ada: await guest(), bo: await guest() };
}

it("two guests over /mcp carry a chest through a door and up a stair, only after the other's yes", async ({
  onTestFinished,
}) => {
  const { ada, bo } = await open(onTestFinished);
  const started = await ada.call("start_game", { name: "Ada" });
  ada.as = { gameId: started.gameId, token: started.token };
  const { invitation } = await ada.call("invite");
  const joined = await bo.call("join_game", { invitation, name: "Bo" });
  bo.as = { gameId: joined.gameId, token: joined.token };
  const chest = { objectId: "beacon.chest" };

  // A gift waits for Bo's yes: until then Ada keeps the hammer, and Bo's hands are as they were.
  const hammer = { objectId: "beacon.hammer" };
  const ADA = "visitor-person-1";
  expect((await ada.act({ kind: "pickup", ...hammer })).refusal).toBeUndefined();
  const gift = await ada.act({ kind: "give", ...hammer, characterId: "visitor-person-2" });
  expect(gift.refusal).toBeUndefined();
  expect(gift.inventory.map(({ name }: { name: string }) => name)).toEqual(["Hammer"]);
  expect((await bo.call("look")).answer.inventory).toEqual([]);
  expect((await bo.feed()).at(-1)).toBe("Ada offers you the Hammer. You can accept or decline.");
  const taken = await bo.act({ kind: "accept", personId: ADA, help: "give", ...hammer });
  expect(taken.refusal).toBeUndefined();
  expect(taken.inventory.map(({ name }: { name: string }) => name)).toEqual(["Hammer"]);
  expect((await ada.call("look")).answer.inventory).toEqual([]);
  expect((await bo.act({ kind: "drop", ...hammer })).refusal).toBeUndefined();

  // Too much for one: the refusal names Bo, who is there.
  expect((await ada.act({ kind: "pickup", ...chest })).refusal).toEqual({
    code: "too-much",
    reason:
      "The chest is too much for you to carry: it needs more hands than you have. You could ask Bo to help lift it.",
  });
  // Ada offers the lift; nothing moves until Bo says yes.
  expect(
    (await ada.act({ kind: "lift", ...chest, personId: "visitor-person-2" })).refusal,
  ).toBeUndefined();
  expect((await ada.call("look")).answer.inventory).toEqual([]);
  expect((await bo.feed()).at(-1)).toBe(
    "Ada asks you to help lift the Chest. You can accept or decline.",
  );
  expect((await bo.call("look")).answer.together).toEqual([
    {
      kind: "asked",
      person: { id: "visitor-person-1", name: "Ada", kind: "visitor" },
      help: "lift",
      objectId: "beacon.chest",
      text: "Ada asks you to help lift the Chest.",
    },
  ]);
  // Bo's yes names the ask as his together lists it.
  const yes = await bo.act({
    kind: "accept",
    personId: "visitor-person-1",
    help: "lift",
    ...chest,
  });
  expect(yes.refusal).toBeUndefined();
  expect(yes.together.map(({ text }: { text: string }) => text)).toEqual([
    "You carry the Chest with Ada.",
  ]);

  // Through the door and up the stair, as one: each move takes the other along.
  expect((await ada.act({ kind: "move", exit: "door" })).look.name).toBe("Chart gallery");
  expect(await bo.place()).toBe("Chart gallery");
  expect((await bo.feed()).at(-1)).toBe("Ada carried the Chest through the way door with you.");
  const up = await bo.act({ kind: "move", exit: "stair" });
  expect(up.refusal).toBeUndefined();
  expect(up.look.name).toBe("Lantern room");
  expect(up.load.band).toBe("easy");
  expect(await ada.place()).toBe("Lantern room");
  expect(
    (await ada.call("look")).answer.inventory.map(({ name }: { name: string }) => name),
  ).toEqual(["Chest"]);

  // Ada lets go at the top: the chest is set down there, and Bo is told.
  expect((await ada.act({ kind: "let-go" })).inventory).toEqual([]);
  expect((await bo.feed()).at(-1)).toBe("Ada let go of the Chest, and it is set down.");
  expect(
    (await bo.call("look")).answer.look.entities.map(({ name }: { name: string }) => name),
  ).toContain("Chest");
}, 60_000);
