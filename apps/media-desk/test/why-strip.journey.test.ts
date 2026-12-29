// Issue 1801: "Show me why" on the lighthouse fixture world. Two visitors play over the game's own
// HTTP routes, and a real desk paints the chain through Assetgrove's library on recorded answers.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type PrivateGameAction,
  PrivateGameClient,
  type PrivateGameWhyChain,
} from "@clockgrove/client";
import { openBlobStore } from "@clockgrove/grovestore";
import {
  type AssetgroveMakerConfig,
  assetgroveMaker,
} from "@clockgrove/media-factory/adapters/assetgrove.js";
import { createWhyStrips, readLook } from "@clockgrove/media-factory/picture/index.js";
import { expect, it, onTestFinished } from "vitest";
import { writeLighthouseGame } from "../../../packages/simulator/test/fixtures/winnability.js";
import { localWorldSource, privateGameDefinition } from "../../runtime/local/world-pack.js";
import { durableObjectGameSql, openGameStore } from "../../runtime/src/private-game-store.js";
import { openPrivateGames } from "../../runtime/src/private-games.js";
import { objectStorage } from "../../runtime/test/object-storage.js";
import { createDesk } from "../src/desk.js";
import { groveShelf } from "../src/keep.js";
import { createDeskServer } from "../src/server.js";
import { MediaDeskPictures } from "./media-pictures.js";
import { OWNER_TOKEN, recordedDeps } from "./recorded.js";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const recorded = JSON.parse(await readFile(here("fixtures/painting/answers.json"), "utf8"));
const image = Buffer.from(recorded.painting.media.base64, "base64");
const [CHAIR, BOARD, HAMMER] = ["beacon.chair", "beacon.chair.piece-1", "beacon.hammer"] as const;
const MISSED = "Something happened that you didn't see.";
const CRACKED = "Ada hit the Chair with the Hammer. The Chair cracked.";
const BROKE = "Ada hit the Chair with the Hammer. The Chair broke.";
const NOW = "The board is here. It is whole.";

const person = (words: string) => ({ kind: "person", words });
const thing = (words: string) => ({ kind: "thing", words });
const seen = (caption: string, ...pieces: object[]) => ({ caption, mystery: false, pieces });
const mystery = { caption: MISSED, mystery: true, pieces: "nothing" };
const blow = [person("visitor"), thing("Hammer"), thing("Chair")];
/** What a reader that reads truly answers: the desk's own board, then the strips asked for. */
const READ_BOARD = [
  seen("Ann hit the Jar with the Spoon.", person("Ann"), thing("Jar"), thing("Spoon")),
  mystery,
  seen("The Lid is here. It is marked.", thing("Lid")),
];
/** The strip calls Ada a visitor; only the words Bo reads name her. */
const lettered = (caption: string) => caption.replace("Ada", "visitor");
const READ_WHOLE = [
  seen(lettered(CRACKED), ...blow),
  seen(lettered(BROKE), ...blow),
  seen(NOW, thing("board")),
];
const READ_MISSED = [mystery, seen(lettered(BROKE), ...blow), seen(NOW, thing("board"))];

/** The lighthouse, where an iron hammer cracks an oak chair in one blow and breaks it in two. */
async function lighthouse() {
  const directory = await mkdtemp(join(tmpdir(), "why-strip-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  await writeLighthouseGame(directory, { visitors: { maximum: 2 } }, "cyclic");
  const path = join(directory, "manifest.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  manifest.facts = [
    [CHAIR, "mass", 6000],
    [CHAIR, "material", "oak"],
    [HAMMER, "mass", 3000],
    [HAMMER, "material", "ash and iron"],
  ].map(([subject, fact, value]) => ({ subject, fact, status: "confirmed", value }));
  await writeFile(path, JSON.stringify(manifest));
  const { definition } = (await privateGameDefinition(await localWorldSource(directory)))!;
  const { tenantId, worldId, timelineId } = definition.state;
  const origin = "https://why.example";
  const games = openPrivateGames({
    scope: { tenantId, worldId, timelineId },
    spaces: [...new Set(definition.policy.spaceDefinitions.map((space) => space.id))],
    definition,
    worldId,
    telemetry: {} as never,
    store: openGameStore(durableObjectGameSql(objectStorage()), Date.now),
    guest: { issuer: `${origin}/private-games`, audience: origin },
    issuers: [],
    keys: {},
    environment: "local",
  });
  const { fetch } = games.bind(async () => undefined);
  const client = new PrivateGameClient(origin, (input, init) =>
    fetch(new Request(input as URL, init)),
  );
  /** A game Ada starts and Bo joins, each playing by their own token. */
  return async () => {
    const ada = await client.start(undefined, { name: "Ada" });
    const game = ada.answer.gameId;
    const { invitation } = await client.invite(game, ada.token!);
    const bo = await client.join(invitation, undefined, { name: "Bo" });
    const seat = (token: string) => ({
      act: async (action: PrivateGameAction) => {
        const answer = await client.act(game, token, action);
        expect(answer.refusal).toBeFalsy();
      },
      why: (id: string) => client.whyChain(game, token, id),
      history: (id: string) => client.thingHistory(game, token, id),
    });
    return { ada: seat(ada.token!), bo: seat(bo.token!) };
  };
}

/** A desk on Assetgrove's own provider and recorded answers; the reader reads `queue` in order. */
async function whyDesk(queue: unknown[][], budgetMicrousd = Number.POSITIVE_INFINITY) {
  const calls: { operation: string; asked: string }[] = [];
  const provider: AssetgroveMakerConfig["provider"] = async (call) => {
    calls.push({ operation: call.operation, asked: JSON.stringify(call) });
    return call.operation === "vision"
      ? { requestId: "read", costUsd: 0.002, text: JSON.stringify({ panels: queue.shift() }) }
      : { requestId: "paint", costUsd: 0.04, media: { mediaType: "image/png", bytes: image } };
  };
  const maker = assetgroveMaker({
    painter: { model: "openai/gpt-image-2.6-sunburst", maxCostMicrousd: 60_000 },
    sound: { model: "elevenlabs/eleven-text-to-sound-v3", maxCostMicrousd: 20_000 },
    reader: { maxCostMicrousd: 5_000 },
    provider,
  });
  const set = await recordedDeps("clear", { maker, sweepEveryMs: 0, budgetMicrousd });
  const desk = await createDesk(set.deps);
  const bucket = await mkdtemp(join(tmpdir(), "why-bucket-"));
  onTestFinished(() => rm(bucket, { recursive: true, force: true }));
  const shelf = groveShelf(await openBlobStore(`file://${bucket}`), "strips");
  const look = await readLook(here("fixtures/pictures/ink/picture"));
  const server = createDeskServer(desk, {
    ownerToken: OWNER_TOKEN,
    whyStrips: createWhyStrips({ desk, look, shelf }),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const deskUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const mediaPass = await set.worldPass("comic_strip");
  const client = new MediaDeskPictures({ deskUrl });
  client.useSettings({ media: { comic_strip: { allowed: true } }, mediaPass } as never);
  /** The desk's own answer, with why no strip came. */
  const post = async (chain: PrivateGameWhyChain | { moments: object[] }, pass = mediaPass) => {
    const response = await fetch(`${deskUrl}/why-strips`, {
      method: "POST",
      headers: { authorization: `Bearer ${pass}` },
      body: JSON.stringify({ chain }),
    });
    return { status: response.status, body: await response.json() };
  };
  return { calls, client, desk, post, worldPass: set.worldPass };
}
const operations = (calls: { operation: string }[]) => calls.map(({ operation }) => operation);
const HIT = { kind: "hit", toolId: HAMMER, targetId: CHAIR } as const;

it("draws a chain the player saw whole, and leaves a step they missed a mystery until they perceive it", async () => {
  const start = await lighthouse();

  // Bo stands by while Ada cracks the chair and breaks it, and asks why a board lies there.
  const whole = await start();
  await whole.ada.act({ kind: "pickup", objectId: HAMMER });
  await whole.ada.act(HIT);
  await whole.ada.act(HIT);
  const saw = await whole.bo.why(BOARD);

  // The same blows, but Bo is away for the first, and Ada tells Bo of it afterwards.
  const partly = await start();
  await partly.ada.act({ kind: "pickup", objectId: HAMMER });
  await partly.bo.act({ kind: "move", exit: "north" });
  await partly.ada.act(HIT);
  await partly.bo.act({ kind: "move", exit: "south" });
  await partly.ada.act({ kind: "say", text: "I cracked the Chair with the Hammer." });
  await partly.ada.act(HIT);
  const missed = await partly.bo.why(BOARD);
  expect(missed.steps[0]).toEqual({ kind: "missed" });

  const { calls, client, desk } = await whyDesk([READ_BOARD, READ_WHOLE, READ_MISSED]);
  const first = client.showWhy(saw);
  expect(first.captions).toEqual([CRACKED, BROKE, NOW]);
  const strip = await first.strip;
  expect(strip).toMatchObject({
    type: "image/png",
    madeBy: "ai",
    alt: `Made by AI. A comic strip of 3 panels. 1. ${CRACKED} 2. ${BROKE} 3. ${NOW}`,
  });
  expect(Buffer.from(strip!.image, "base64").includes("trainedAlgorithmicMedia")).toBe(true);

  const second = client.showWhy(missed);
  expect(second.captions).toEqual([MISSED, BROKE, NOW]);
  expect((await second.strip)?.alt).toBe(
    `Made by AI. A comic strip of 3 panels. 1. ${MISSED} 2. ${BROKE} 3. ${NOW}`,
  );
  expect(operations(calls)).toEqual(["vision", "image", "vision", "image", "vision"]);
  expect(calls[1]!.asked).toContain(
    '- caption \\"visitor hit the Chair with the Hammer. The Chair cracked.',
  );
  expect(calls.map(({ asked }) => asked).join()).not.toMatch(/\bAda\b/u);
  // The painter is never told what Bo missed, though Ada told Bo.
  expect(calls[3]!.asked).toContain("a mystery panel");
  expect(calls[3]!.asked).not.toContain("cracked");

  // Asking again returns the stored strip: no call, nothing spent.
  const spent = desk.counts().spentMicrousd;
  expect(spent).toBe(86_000);
  expect(await client.showWhy(saw).strip).toEqual(strip);
  expect(calls).toHaveLength(5);
  expect(desk.counts().spentMicrousd).toBe(spent);
});

it("labels a living world's visitors in its strip and keeps its residents' names", async () => {
  const moments = [
    { caption: "Hello, Mara.", speaker: "Ada", kind: "visitor" },
    { caption: "Mind the step, Ada.", speaker: "Mara", kind: "inhabitant" },
    { caption: "Bo rings Adam's bell." },
  ];
  const read = [
    seen("Hello, Mara.", person("visitor 1")),
    seen("Mind the step, visitor 1.", person("Mara")),
    seen("visitor 2 rings Adam's bell."),
  ].map((panel) => ({ ...panel, pieces: panel.pieces.length ? panel.pieces : "nothing" }));
  const { calls, post } = await whyDesk([READ_BOARD, read]);
  const chain = { world: "w", visitor: "v", moments, visitors: ["Ada", "Bo"] };
  const captions = moments.map(({ caption }) => caption);
  expect((await post(chain)).body).toMatchObject({ painted: true, captions });
  expect(calls[1]!.asked).not.toMatch(/\b(?:Ada|Bo)\b/u);
});

it("goes by what the player perceived, not by what they may read, and tells nothing of the unseen", async () => {
  const { ada, bo } = await (await lighthouse())();
  await bo.act({ kind: "pickup", objectId: HAMMER });
  await ada.act({ kind: "move", exit: "north" });
  await bo.act(HIT);
  // Ada started the game, so its record tells her of the crack; she still did not see it.
  expect((await ada.history(CHAIR)).changes).toMatchObject([{ to: "cracked" }]);
  await expect(ada.why(CHAIR)).rejects.toMatchObject({ status: 404 });
  await ada.act({ kind: "move", exit: "south" });
  const { client } = await whyDesk([]);
  const cracked = "The Chair is here. It is cracked.";
  expect(client.showWhy(await ada.why(CHAIR)).captions).toEqual([MISSED, MISSED, cracked]);
  // One blow of Bo's own is told as the act and what it did, and a thing left alone has no strip.
  expect(client.showWhy(await bo.why(CHAIR)).captions).toEqual([
    "You hit the Chair with the Hammer.",
    "The Chair cracked.",
    cracked,
  ]);
  const hammer = client.showWhy(await bo.why(HAMMER));
  expect(hammer.captions).toHaveLength(1);
  expect(await hammer.strip).toBeNull();
});

it("doesn't tell a player who saw only the crack that the chair broke, or into what", async () => {
  const { ada, bo } = await (await lighthouse())();
  await ada.act({ kind: "pickup", objectId: HAMMER });
  await ada.act(HIT);
  await bo.act({ kind: "move", exit: "north" });
  const before = await bo.why(CHAIR);
  expect(before.steps).toMatchObject([{ kind: "change", outcome: "The Chair cracked." }]);
  await ada.act(HIT);
  await expect(bo.why(BOARD)).rejects.toMatchObject({ status: 404 });
  expect(await bo.why(CHAIR)).toEqual(before);
});

it("gives the same chain in words when a strip fails its check, the budget stops it or it isn't allowed", async () => {
  const { ada, bo } = await (await lighthouse())();
  await ada.act({ kind: "pickup", objectId: HAMMER });
  await ada.act(HIT);
  await ada.act(HIT);
  const chain = await bo.why(BOARD);
  const captions = [CRACKED, BROKE, NOW];
  const shown = async (queue: unknown[][], budget?: number) => {
    const set = await whyDesk(queue, budget);
    return { ...(await set.post(chain)), set };
  };
  const words = (why: string) => ({ status: 200, body: { painted: false, captions, why } });

  // A caption misread, a mystery shown for a seen step, and a thing too many each fail the strip.
  for (const wrong of [
    [seen(lettered(CRACKED).replace("Hammer", "Hamner"), ...blow), ...READ_WHOLE.slice(1)],
    READ_MISSED,
    [seen(lettered(CRACKED), ...blow, thing("Lamp")), ...READ_WHOLE.slice(1)],
  ])
    expect(await shown([READ_BOARD, wrong])).toMatchObject(words("mismatch"));
  expect(await shown([READ_MISSED])).toMatchObject(words("unqualified"));

  // The board's reading fits this budget and the painting does not: nothing is painted.
  const poor = await shown([READ_BOARD], 30_000);
  expect(poor).toMatchObject(words("budget"));
  expect(operations(poor.set.calls)).toEqual(["vision"]);
  const { client, post, worldPass, calls } = await whyDesk([], 0);
  expect((await post(chain)).status).toBe(402);
  expect(await client.showWhy(chain).strip).toBeNull();
  expect((await post(chain, await worldPass("picture"))).status).toBe(403);
  expect(calls).toEqual([]);
});
