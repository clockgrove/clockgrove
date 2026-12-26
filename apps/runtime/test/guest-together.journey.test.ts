// test-tier: 0
// test-seconds: 7
// test-claim: Two guests play the cave over /mcp: they part, one lights the lantern by the hum
//   three places away, the other hears it stop in her feed, both win, their recaps differ as their
//   perceptions did, and a reopened Worker replays both. Three guests meet in the lighthouse: each
//   sees the others by name and handle, speech is heard only in its place, a whisper's words reach
//   only its recipient, a gift moves the hammer between them, and no answer names another guest's
//   id or token subject.

import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  editVisitorPolicy,
  writeLighthouseGame,
} from "../../../packages/simulator/test/fixtures/winnability.js";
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
const ORIGIN = "https://together.example";

let bundle: string;
let script: string;

// One Worker build serves every test; each test keeps its own game storage.
beforeAll(async () => {
  bundle = await mkdtemp(path.join(tmpdir(), "guest-together-worker-"));
  script = await bundleLocalWorker(bundle, ENTRY);
}, 60_000);

afterAll(() => rm(bundle, { recursive: true, force: true }));

/** The expedition's map as an ordinary two-visitor game: a hum in the hut, heard three places
 * down at the stairs, silenced by a light burning in the hut. */
const cave = async () =>
  await editVisitorPolicy(
    (await localWorldSource(PACK)) as never,
    ({ game: _expedition, ...policy }) => ({
      ...policy,
      standingSounds: [
        {
          id: "hum",
          spaceId: "cave.hut",
          radius: 3,
          silentWhenBurningIn: ["cave.hut"],
          description: "A low hum.",
          stopped: "The hum stops.",
          returned: "The hum returns.",
        },
      ],
      game: {
        visitors: { maximum: 2 },
        points: [{ id: "quiet", when: { kind: "sound-stopped", soundId: "hum" } }],
        win: { points: ["quiet"] },
      },
    }),
  );

/** A pack as a game on a local Worker; `open` starts one with an MCP client per guest. */
async function together(
  onTestFinished: (cleanup: () => Promise<void>) => void,
  pack: (directory: string) => Promise<unknown>,
) {
  const directory = await mkdtemp(path.join(tmpdir(), "guest-together-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const source = await pack(directory);
  const published = await privateGameDefinition(source as never);
  const definition = serializePrivateGameDefinition(published!.definition);
  const digest = createHash("sha256").update(definition).digest("hex");

  const open = async () => {
    const world = new Miniflare(
      convertV4MiniflareOptions({
        name: "guest-together",
        host: "127.0.0.1",
        rootPath: directory,
        modulesRoot: path.dirname(script),
        modules: true,
        scriptPath: script,
        compatibilityDate: "2026-10-01",
        compatibilityFlags: ["nodejs_compat"],
        resourcePersistencePath: path.join(directory, "state"),
        cf: false,
        durableObjects: {
          PRIVATE_GAME_DO: { className: "PrivateGameDO", useSQLite: true },
        },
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
    // One MCP client per guest; `as` is that guest's own gameId and token.
    const guest = async () => {
      const events = new EventsClientExtension();
      const client = new Client(
        { name: "guest", version: "1.0.0" },
        { versionNegotiation: { mode: { pin: "2026-07-28" } }, extensions: [events] },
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
        events,
        as: {} as Record<string, unknown>,
        call: async (name: string, args: Record<string, unknown> = {}) => {
          const result = await client.callTool({
            name,
            arguments: { ...self.as, ...args },
          });
          return JSON.parse((result.content as { text: string }[])[0]!.text) as Record<string, any>;
        },
      };
      return self;
    };
    return { world, ada: await guest(), bo: await guest(), cal: await guest() };
  };

  return open;
}

it("two guests part in the cave, one lights the lantern, the other hears the hum stop, both win, and replay agrees", async ({
  onTestFinished,
}) => {
  const open = await together(onTestFinished, cave);
  let { world, ada, bo } = await open();
  const started = await ada.call("start_game", { name: "Ada" });
  ada.as = { gameId: started.gameId, token: started.token };
  const { invitation } = await ada.call("invite");
  const joined = await bo.call("join_game", { invitation, name: "Bo" });
  bo.as = { gameId: joined.gameId, token: joined.token };
  expect(joined.gameId).toBe(started.gameId);
  expect(started.answer.look.name).toBe("hut");
  expect(joined.answer.look.name).toBe("hut");

  // They part: Ada walks three places down to the stairs; Bo stays in the hut.
  const act = (who: typeof ada, action: Record<string, unknown>) => who.call("act", { action });
  for (const exit of ["mouth", "seep", "stairs"]) await act(ada, { kind: "move", exit });
  expect((await ada.call("look")).answer).toMatchObject({
    turn: 3,
    look: { name: "stairs" },
  });
  expect((await bo.call("look")).answer).toMatchObject({
    turn: 0,
    look: { name: "hut" },
  });

  // Bo lights the lantern in the hut: the hum stops and the game is won for both.
  const lit = await act(bo, { kind: "light", target: "cave.lantern" });
  expect(lit).toMatchObject({
    turn: 1,
    score: 1,
    maximumScore: 1,
    outcome: "won",
    sounds: [],
  });
  expect(lit.changes).toEqual([
    {
      kind: "sound-stopped",
      text: "The hum stops.",
      cause: 3,
      act: "light",
      position: 4,
      sound: "A low hum.",
    },
  ]);
  // Ada's next answer tells the sound change, from her side, and not what Bo did.
  expect((await ada.call("look")).answer.heardSince).toEqual([
    {
      kind: "sound-stopped",
      text: "The hum stops.",
      cause: 6,
      position: 6,
      sound: "A low hum.",
      exit: "seep",
      distanceM: 4,
    },
  ]);
  // Bo joining at the hut is Ada's first perception; Ada's walk away is Bo's.
  const bo2 = { id: "visitor-person-2", name: "Bo", kind: "visitor" };
  const ada1 = { id: "visitor-person-1", name: "Ada", kind: "visitor" };
  const adaFeed = {
    perceptions: [
      { position: 2, cause: 2, perception: { kind: "arrived", person: bo2 } },
      {
        position: 6,
        cause: 6,
        perception: { kind: "heard", text: "The hum stops." },
      },
      {
        position: 7,
        cause: 7,
        perception: { kind: "won", text: "Bo won the game." },
      },
    ],
  };
  expect(await ada.call("wait_for_perceptions", { after: 0, waitMs: 1000 })).toEqual(adaFeed);
  expect((await ada.call("look")).answer).toMatchObject({
    ...{ turn: 3, score: 1, maximumScore: 1, outcome: "won", sounds: [] },
    look: { name: "stairs" },
  });

  const record = async () => ({
    ada: [await ada.call("recap"), await ada.call("wait_for_perceptions", { after: 0 })],
    bo: [await bo.call("recap"), await bo.call("wait_for_perceptions", { after: 0 })],
  });
  const before = await record();
  // Recaps differ as their perceptions did: Ada her walk and the hum stopping, Bo his light.
  const hum = "A low hum.";
  const moved = (position: number, exit: string, turn: number) => ({
    ...{
      position,
      kind: "action",
      action: { kind: "move", exit },
      place: exit,
      turn,
    },
    ...{ outcome: "playing", score: 0, sounds: [hum] },
  });
  const [adaRecap, adaFeedRecorded] = before.ada;
  expect(adaFeedRecorded).toEqual(adaFeed);
  expect(adaRecap).toMatchObject({
    place: { name: "stairs" },
    score: 1,
    maximumScore: 1,
  });
  expect(adaRecap!.answers).toEqual([
    {
      ...{ position: 1, kind: "started", gameId: started.gameId },
      ...{ guestId: started.answer.guestId, name: "Ada", place: "hut" },
    },
    { position: 2, kind: "perception", cause: 2, perception: { kind: "arrived", person: bo2 } },
    moved(3, "mouth", 1),
    moved(4, "seep", 2),
    moved(5, "stairs", 3),
    {
      position: 6,
      kind: "hearing",
      cause: 6,
      text: "The hum stops.",
      change: "sound-stopped",
    },
    { position: 7, kind: "won", cause: 7, text: "Bo won the game." },
  ]);
  expect(JSON.stringify(before.ada)).not.toContain("lantern");
  const [boRecap, boFeed] = before.bo;
  expect(boRecap).toMatchObject({
    place: { name: "hut" },
    score: 1,
    maximumScore: 1,
  });
  expect(boRecap!.answers).toEqual([
    {
      position: 1,
      kind: "joined",
      guestId: joined.answer.guestId,
      name: "Bo",
      place: "hut",
    },
    { position: 2, kind: "perception", cause: 2, perception: { kind: "left", person: ada1 } },
    {
      ...{
        position: 3,
        kind: "action",
        action: { kind: "light", target: "cave.lantern" },
      },
      ...{ place: "hut", turn: 1, outcome: "won", score: 1, sounds: [] },
    },
    {
      position: 4,
      kind: "hearing",
      cause: 3,
      text: "The hum stops.",
      change: "sound-stopped",
    },
    // The point is Bo's: he stopped the hum, though Ada heard it too.
    { position: 5, kind: "point", cause: 4 },
    { position: 6, kind: "won", cause: 3, text: "You won the game." },
  ]);
  expect(boFeed).toEqual({
    perceptions: [
      { position: 2, cause: 2, perception: { kind: "left", person: ada1 } },
      {
        position: 4,
        cause: 3,
        perception: { kind: "heard", text: "The hum stops." },
      },
      {
        position: 6,
        cause: 3,
        perception: { kind: "won", text: "You won the game." },
      },
    ],
  });

  // Replay: a new Worker on the same storage rebuilds the game from its stored record.
  await world.dispose();
  const asAda = ada.as;
  const asBo = bo.as;
  ({ world, ada, bo } = await open());
  onTestFinished(() => world.dispose());
  ada.as = asAda;
  bo.as = asBo;
  expect(await record()).toEqual(before);
}, 60_000);

it("a guest's act on a thing another guest took is refused naming who took it, over /mcp", async ({
  onTestFinished,
}) => {
  // The lighthouse, where a hammer lies in the hall both guests enter.
  const lighthouse = async (directory: string) => {
    const pack = path.join(directory, "pack");
    const game = {
      points: [],
      win: { kind: "moved", spaceId: "beacon.tower" },
      visitors: { maximum: 2 },
    };
    await writeLighthouseGame(pack, game, "cyclic");
    return localWorldSource(pack);
  };
  const { world, ada, bo } = await (await together(onTestFinished, lighthouse))();
  onTestFinished(() => world.dispose());
  const started = await bo.call("start_game", { name: "Bo" });
  bo.as = { gameId: started.gameId, token: started.token };
  const act = (who: typeof ada, action: Record<string, unknown>) => who.call("act", { action });
  const hammer = { objectId: "beacon.hammer" };
  // Bo holds the hammer when Ada joins, so her first answer never shows it.
  expect((await act(bo, { kind: "pickup", ...hammer })).refusal).toBeUndefined();
  const { invitation } = await bo.call("invite");
  const joined = await ada.call("join_game", { invitation, name: "Ada" });
  ada.as = { gameId: joined.gameId, token: joined.token };
  expect(JSON.stringify(joined)).not.toContain("beacon.hammer");
  // He sets it down in her sight and takes it again; she never acts in between.
  for (const kind of ["drop", "pickup"])
    expect((await act(bo, { kind, ...hammer })).refusal).toBeUndefined();
  // Ada's fresh look no longer lists it, yet her strike is refused naming Bo's latest take.
  const strike = {
    kind: "use",
    toolId: "beacon.hammer",
    targetId: "beacon.desk",
    use: "strike",
  };
  const taken = await act(ada, strike);
  expect(taken.refusal.reason).toMatch(/^Since you last looked, Bo took the Hammer\./u);
  // Its name is not an id she was shown: unknown, naming nobody.
  const named = await act(ada, { ...strike, toolId: "Hammer" });
  expect(named).toMatchObject({ ok: false, error: "unknown-id" });
  expect(JSON.stringify(named)).not.toContain("Bo");
}, 60_000);

it("three guests meet in the lighthouse: each sees the others, speech stays in its place, a whisper reaches one, and a gift changes hands", async ({
  onTestFinished,
}) => {
  const lighthouse = async (directory: string) => {
    const pack = path.join(directory, "pack");
    const game = {
      points: [],
      win: { kind: "moved", spaceId: "beacon.tower" },
      visitors: { maximum: 3 },
    };
    await writeLighthouseGame(pack, game, "cyclic");
    return localWorldSource(pack);
  };
  const { world, ada, bo, cal } = await (await together(onTestFinished, lighthouse))();
  onTestFinished(() => world.dispose());
  // Every answer Ada receives, to check none carries another guest's identity.
  const adaSaw: unknown[] = [];
  const adaCall = ada.call;
  ada.call = async (name, args) => {
    const answer = await adaCall(name, args);
    adaSaw.push(answer);
    return answer;
  };
  const started = await ada.call("start_game", { name: "Ada" });
  ada.as = { gameId: started.gameId, token: started.token };
  const joins: Awaited<ReturnType<typeof bo.call>>[] = [];
  for (const [guest, name] of [
    [bo, "Bo"],
    [cal, "Cal"],
  ] as const) {
    const { invitation } = await ada.call("invite");
    const joined = await guest.call("join_game", { invitation, name });
    guest.as = { gameId: joined.gameId, token: joined.token };
    joins.push(joined);
  }
  const act = (who: typeof ada, action: Record<string, unknown>) => who.call("act", { action });
  const feed = async (who: typeof ada) =>
    (await who.call("wait_for_perceptions", { after: 0 })).perceptions;
  const [ada1, bo2, cal3] = [
    { id: "visitor-person-1", name: "Ada", kind: "visitor" },
    { id: "visitor-person-2", name: "Bo", kind: "visitor" },
    { id: "visitor-person-3", name: "Cal", kind: "visitor" },
  ];
  // They meet in the hall: each look lists the other two by name and a handle for this game.
  expect((await ada.call("look")).answer.people).toEqual([bo2, cal3]);
  expect((await bo.call("look")).answer.people).toEqual([ada1, cal3]);
  expect((await cal.call("look")).answer.people).toEqual([ada1, bo2]);

  // Cal walks up to the gallery; Ada's words are heard in the hall only.
  expect((await act(cal, { kind: "move", exit: "north" })).look.name).toBe("Chart gallery");
  const heard = await bo.events.subscribe({
    name: "visitor.speech",
    arguments: bo.as,
    delivery: "poll",
  });
  const said = "Meet at the tower.";
  expect((await act(ada, { kind: "say", text: said })).refusal).toBeUndefined();
  expect(await feed(bo)).toContainEqual({
    position: 4,
    cause: 4,
    perception: { kind: "speech", speaker: ada1, text: said },
  });
  expect(JSON.stringify(await feed(cal))).not.toContain(said);

  // Cal comes back; Ada whispers to Bo, and Cal sees only that she did.
  expect((await act(cal, { kind: "move", exit: "south" })).people).toEqual([ada1, bo2]);
  const whispered = "Bring the hammer.";
  const whisper = { kind: "whisper", personId: "visitor-person-2", text: whispered };
  expect((await act(ada, whisper)).refusal).toBeUndefined();
  expect((await feed(bo)).at(-1)).toEqual({
    position: 6,
    cause: 6,
    perception: { kind: "speech", speaker: ada1, text: whispered, private: true },
  });
  // Bo's speech events mark the whisper as his alone, and not what the whole hall heard.
  const speech = heard[Symbol.asyncIterator]();
  const speakerId = ada1!.id;
  expect((await speech.next()).value.data).toEqual({ speakerId, kind: "say", text: said });
  expect((await speech.next()).value.data).toEqual({
    speakerId,
    kind: "say",
    text: whispered,
    private: true,
  });
  await heard.cancel();

  // Bo picks up the hammer and offers it to Ada; it changes hands on her yes.
  const hammer = { objectId: "beacon.hammer" };
  const held = {
    id: "beacon.hammer",
    name: "Hammer",
    description: "A claw hammer with a worn ash handle.",
  };
  expect((await act(bo, { kind: "pickup", ...hammer })).refusal).toBeUndefined();
  const gave = await act(bo, { kind: "give", ...hammer, characterId: "visitor-person-1" });
  expect(gave.inventory).toEqual([held]);
  expect((await ada.call("look")).answer.inventory).toEqual([]);
  expect((await feed(ada)).at(-1)).toEqual({
    position: 9,
    cause: 9,
    perception: {
      kind: "act",
      person: bo2,
      text: "Bo offers you the Hammer. You can accept or decline.",
    },
  });
  const yes = { kind: "accept", personId: "visitor-person-2", help: "give", ...hammer };
  expect((await act(ada, yes)).inventory).toEqual([held]);
  expect((await bo.call("look")).answer.inventory).toEqual([]);
  const calFeed = await feed(cal);
  expect(
    calFeed.map(({ perception }: { perception: { text: string } }) => perception.text),
  ).toEqual([
    "Ada whispered to Bo.",
    "Bo took the Hammer.",
    "Bo offered the Hammer to Ada.",
    "Ada said yes to Bo, and took the Hammer.",
  ]);
  const calSaw = JSON.stringify([calFeed, await cal.call("look"), await cal.call("recap")]);
  expect(calSaw).not.toContain(whispered);

  // Ada carries the Hammer up to the gallery; Cal, at the entry, calls it back by its name, which
  // no look of Cal's lists.
  expect((await act(ada, { kind: "move", exit: "north" })).look.name).toBe("Chart gallery");
  const recalled = await act(cal, { kind: "recall", objectId: "Hammer" });
  expect(recalled.refusal).toBeUndefined();
  expect((await ada.call("look")).answer.inventory).toEqual([]);

  // No answer to Ada names another guest's guestId or token subject (the guestId is a digest of
  // the token's issuer and subject, so both are checked).
  const subject = (token: string) =>
    JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()).sub as string;
  const secrets = joins.flatMap(({ answer, token }) => [answer.guestId, subject(token)]);
  expect(secrets.every((secret) => typeof secret === "string" && secret.length > 0)).toBe(true);
  const told = JSON.stringify(adaSaw);
  for (const secret of secrets) expect(told).not.toContain(secret);
}, 60_000);
