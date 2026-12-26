// test-tier: 0
// test-seconds: 6.4
// test-claim: A guest plays a renamed cave and a points game over /mcp: start_game and recap give
//   the pack's goal or a plain sentence on what earns points, refusals and explanations use the
//   pack's names with no engine words, ids or hidden moves, and every thing look names can be
//   examined

import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { createPrivateGameWorld } from "@clockgrove/simulator";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  decodePrivateGameAction,
  decodePrivateGameAnswer,
} from "../../../packages/client/src/index.js";
import { engineFixture } from "../../../packages/simulator/test/engine-fixture.js";
import { lighthouseSource } from "../../../packages/simulator/test/fixtures/winnability.js";
import { bundleLocalWorker } from "../local/world.js";
import { privateGameDefinition, serializePrivateGameDefinition } from "../local/world-pack.js";
import { privateGameDefinitionKey } from "../src/hosted-private-games.js";
import { NO_EXIT_REASON, playerAnswer, playerRefusal } from "../src/private-game-view.js";
import { action } from "../src/private-games.js";

const require = createRequire(import.meta.url);
const runtimeRequire = createRequire(require.resolve("wrangler/package.json"));
const { Miniflare, convertV4MiniflareOptions } = runtimeRequire("miniflare");
type World = InstanceType<typeof Miniflare>;
type Pack = { definition: Uint8Array; digest: string };
type Answer = { error: boolean; value: Record<string, any> };

const ENTRY = path.resolve(import.meta.dirname, "../src/cloudflare-entry.ts");
const ORIGIN = "https://cave.example";
const GOAL = "Bring the singing stone home.";
// Machine values a player never reads as text: codes, enums and the ids look lists to act on.
const VALUES = new Set(["code", "kind", "light", "error", "id", "gameId", "guestId", "token"]);
const VALUE_SUFFIX = /(?:Id|Ids|^exit|^target)$/u;

let owner: string;
let script: string;
let cave: Pack;
let beacon: Pack;
const running: World[] = [];

const pack = async (source: unknown): Promise<Pack> => {
  const published = await privateGameDefinition(source as never);
  if (!published) throw new Error("the pack defines no private game");
  const definition = serializePrivateGameDefinition(published.definition);
  return { definition, digest: createHash("sha256").update(definition).digest("hex") };
};

beforeAll(async () => {
  owner = await mkdtemp(path.join(tmpdir(), "guest-words-"));
  [script, cave, beacon] = await Promise.all([
    bundleLocalWorker(owner, ENTRY),
    engineFixture(false, "renamed").then(({ source }) => pack(source)),
    lighthouseSource((policy) => ({
      ...policy,
      game: {
        points: [{ id: "top", when: { kind: "moved", spaceId: "beacon.tower" } }],
        win: { points: ["top"] },
      },
    })).then(pack),
  ]);
}, 60_000);

afterAll(async () => {
  await Promise.all(running.map((world) => world.dispose()));
  await rm(owner, { recursive: true, force: true });
});

/** The hosted entry in workerd with no token, models or referee, serving one pack's game. */
async function play({ definition, digest }: Pack) {
  const world: World = new Miniflare(
    convertV4MiniflareOptions({
      name: `guest-words-${running.length}`,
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
  running.push(world);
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
  const answers: [string, Answer][] = [];
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Answer> => {
    const result = await client.callTool({ name, arguments: { ...as, ...args } });
    const [first] = result.content as { text: string }[];
    const answer = { error: result.isError === true, value: JSON.parse(first!.text) };
    answers.push([`${name} ${JSON.stringify(args)}`, answer]);
    return answer;
  };
  let as = {};
  const started = await call("start_game");
  as = { gameId: started.value.gameId, token: started.value.token };
  return { answers, call, started, act: (action: object) => call("act", { action }) };
}

/** Every string a player reads in an answer, with where it was found. */
function words(value: unknown, at: string): [string, string][] {
  if (typeof value === "string") return [[at, value]];
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, item]) =>
    Array.isArray(value) || !(VALUES.has(key) || VALUE_SUFFIX.test(key))
      ? words(item, `${at}.${key}`)
      : [],
  );
}

it("tells a guest the renamed cave's goal, refusals and perceptions in its own words", async () => {
  const guest = await play(cave);
  expect(guest.started.value.goal).toBe(GOAL);
  const explained = (answer: Answer) => (answer.value.explanations ?? []) as string[];

  // Entry 4: every thing a look names answers examine; an unknown id is refused without echoing.
  const examineAll = async () => {
    const { value } = await guest.call("look");
    const ids = [
      ...new Set(
        [...value.things, ...value.answer.look.entities, ...(value.answer.inventory ?? [])].map(
          ({ id }: { id: string }) => id,
        ),
      ),
    ];
    for (const objectId of ids) {
      const examined = await guest.act({ kind: "examine", objectId });
      expect(examined.error, `examine ${objectId}`).toBe(false);
      expect(examined.value.observation, `examine ${objectId}`).toEqual(expect.any(String));
    }
    return ids;
  };
  expect(await examineAll()).toEqual(["cave.glim", "cave.key"]);
  const unknown = await guest.act({ kind: "examine", objectId: "cave.nowhere" });
  expect(unknown.error).toBe(true);
  expect(unknown.value.reason).not.toContain("cave.nowhere");

  // Entry 3: the magpie's walks through other rooms on turns 1 to 3 stay hidden.
  const unseen = [
    await guest.act({ kind: "pickup", objectId: "cave.glim" }),
    await guest.act({ kind: "light", target: "cave.glim" }),
    await guest.act({ kind: "pickup", objectId: "cave.key" }),
  ];
  for (const answer of unseen) expect(explained(answer).join(" ")).not.toMatch(/magpie/iu);
  const arrived = await guest.act({ kind: "move", exit: "mouth" });
  expect(explained(arrived)).toEqual([
    "The magpie arrives, making the rounds.",
    "The magpie takes the singing stone and leaves the pin.",
  ]);
  expect(await examineAll()).toContain("cave.pin");
  expect(explained(await guest.act({ kind: "listen" }))).toContain(
    "The magpie moves on, making the rounds.",
  );
  for (const _ of [1, 2, 3]) await guest.act({ kind: "wait" });
  const cornered = await guest.act({ kind: "talk", characterId: "cave.magpie" });
  expect(cornered.value.turn).toBe(9);
  expect(explained(cornered).join(" ")).toMatch(/magpie/iu);
  await guest.act({ kind: "move", exit: "hut" });
  expect(explained(await guest.act({ kind: "talk", characterId: "cave.hermit" }))).toEqual([
    "The hermit is not ready to confide in you.",
  ]);
  await guest.act({ kind: "extinguish", target: "cave.glim" });
  for (const exit of ["mouth", "seep", "stairs"])
    expect((await guest.act({ kind: "move", exit })).value.refusal).toBeUndefined();
  await examineAll();
  const opened = await guest.act({
    kind: "use",
    toolId: "cave.key",
    targetId: "cave.gate",
    use: "open",
  });
  expect(opened.value.refusal).toBeUndefined();
  const dark = await guest.act({ kind: "move", exit: "ledge" });
  expect(dark.value.refusal).toEqual({
    code: "too-dark",
    reason: "Light your glow jar before entering the dark.",
  });

  // Entry 5: status names the carried light by the pack's name, never the engine's enum.
  await guest.act({ kind: "light", target: "cave.glim" });
  expect((await guest.act({ kind: "move", exit: "ledge" })).value.refusal).toBeUndefined();
  const { guestId } = (await guest.call("look")).value.answer;
  const status = await guest.act({ kind: "status", characterId: guestId });
  expect(status.value.observation).toMatch(/Light: glow jar\.$/u);

  // Entries 3 and 4: a missing exit, named by an id or any word, is refused without echoing it.
  for (const exit of ["cave.glim", "model"]) {
    const nowhere = await guest.act({ kind: "move", exit });
    expect(nowhere.value.refusal).toEqual({ code: "no-exit", reason: NO_EXIT_REASON });
    expect((await guest.call("why", { topic: "refusal" })).value.refusal).toEqual(
      nowhere.value.refusal,
    );
  }

  // Entry 2: an action the world cannot rule on is refused in words a player can act on.
  const juggled = await guest.act({ kind: "attempt", text: "Juggle the stones." });
  expect(juggled.value.refusal).toEqual({
    code: "referee-off",
    reason:
      "Free-form words are switched off in this world. Named actions still work; try one of the actions look lists.",
  });
  expect((await guest.call("why", { topic: "refusal" })).value.refusal).toEqual(
    juggled.value.refusal,
  );
  await guest.call("wait_for_perceptions", { after: 0, waitMs: 0 });

  // Entry 1: recap repeats the pack's goal, and every recapped event explains itself in words.
  const recap = await guest.call("recap");
  expect(recap.value.goal).toBe(GOAL);
  for (const { position } of recap.value.answers) await guest.call("why", { event: position });

  // Entries 2, 3 and 5: no answer names the renamed things' old words, the engine or a pack id.
  const leaks = guest.answers.flatMap(([call, { value }]) =>
    words(value, call).filter(([, text]) =>
      /tinker|choir|lantern|\b(?:referee|budget|models?)\b|\bcave\.[a-z]/iu.test(text),
    ),
  );
  expect(leaks).toEqual([]);
}, 60_000);

it("tells a guest of a points game what earns points, with no engine codes", async () => {
  const guest = await play(beacon);
  expect(guest.started.value).not.toHaveProperty("goal");
  const { value } = await guest.call("recap");
  expect(value.goal).toBe("You earn points by reaching places. You win by earning them all.");
}, 60_000);

it("refuses a saved expedition move without the exit word it was given", () => {
  for (const exit of ["cave.lantern", "model"])
    expect(
      playerRefusal({ code: "no-exit", reason: `There is no way ${exit} you can take now.` }),
    ).toEqual({ code: "no-exit", reason: NO_EXIT_REASON });
});

it("plays past a fastening through the act route's own actions, and its answer decodes", async () => {
  const source = await lighthouseSource((policy) => ({
    ...policy,
    game: {
      points: [{ id: "top", when: { kind: "moved", spaceId: "beacon.tower" } }],
      win: { points: ["top"] },
      ranks: [{ score: 0, title: "Visitor" }],
      fastenings: [
        {
          id: "beacon.blue-door",
          kind: "lock",
          on: { spaceId: "beacon.hall", exit: "north" },
          keyId: "beacon.hammer",
          withstands: 60,
        },
      ],
    },
  }));
  const published = await privateGameDefinition(source as never);
  if (!published) throw new Error("the pack defines no private game");
  const issuer = { issue: () => ({ gameId: "game-1", guestId: "guest-1" }) };
  const session = createPrivateGameWorld(published.definition, issuer).start(issuer, {
    name: "Ada",
  });
  // Each body as a client sends it: the client's contract and the act route both take it.
  const send = (body: Record<string, string>) => {
    expect(decodePrivateGameAction(body)).toEqual(body);
    const input = action(body);
    if (!input) throw new Error(`the act route refuses ${JSON.stringify(body)}`);
    return session.act(input);
  };
  expect(send({ kind: "pickup", objectId: "beacon.hammer" }).refusal).toBeUndefined();
  expect(send({ kind: "move", exit: "north" }).refusal?.code).toBe("fastened");
  expect(send({ kind: "unfasten", target: "north" }).refusal).toBeUndefined();
  // As the route sends it: JSON, without the fields left undefined.
  const open = decodePrivateGameAnswer(JSON.parse(JSON.stringify(playerAnswer(session.read()))));
  expect(open.fastenings).toEqual([
    {
      target: "north",
      kind: "lock",
      condition: "open",
      words: "The lock on the way north is open.",
    },
  ]);
  expect(send({ kind: "fasten", target: "north", word: "any" }).refusal).toBeUndefined();
  expect(send({ kind: "force", target: "north", toolId: "beacon.hammer" }).refusal?.code).toBe(
    "fastened",
  );
  expect(send({ kind: "brace", objectId: "beacon.hammer", exit: "north" }).refusal).toBeUndefined();
});
