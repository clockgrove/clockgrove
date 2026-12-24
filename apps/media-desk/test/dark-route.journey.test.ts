// test-tier: 0
// test-seconds: 1.5
// test-claim: A dark route through the humming cave, played by the real private game and sent by
//  the client to a real desk, is told truly on every turn: lighting or putting out a light is no
//  move, a move in the dark names no place, nothing seen or held before is new, and no plain map
//  text reaches the picture's edge.
// Issue 2069: a dark route through the humming cave, played by the real private game, shaped by the
// runtime's player answer and sent by the client SDK to a real desk, which pictures every turn.
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { AnswerHistory, decodePrivateGameAnswer, MediaDeskPictures } from "@clockgrove/client";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  buildWorldPack,
  decodeResource,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { XMLParser } from "fast-xml-parser";
import { expect, it } from "vitest";
import {
  createPrivateGameWorld,
  createSimulatorPackPorts,
  seedGenesis,
} from "../../../packages/simulator/src/index.js";
import { hummingCaveSource } from "../../../packages/simulator/test/fixtures/humming-cave.js";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { lighthouseSource } from "../../../packages/simulator/test/fixtures/winnability.js";
import { playerAnswer } from "../../runtime/src/private-game-view.js";
import { createDesk } from "../src/desk.js";
import { createPaintings, createPictures } from "../src/picture/index.js";
import { createDeskServer } from "../src/server.js";
import { OWNER_TOKEN, recordedDeps } from "./recorded.js";

async function worldOf(source: Awaited<ReturnType<typeof hummingCaveSource>>) {
  const ports = { sha256: sha256Hex };
  const packPorts = createSimulatorPackPorts(ports);
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  const validated = await validateWorldPack(source, packPorts);
  if (!seeded.ok || !validated.ok) throw new Error("The humming cave does not build");
  const path = "policies/visitors.json";
  const policy = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
  const definition = {
    state: seeded.value.bundle.state,
    policy: { ...policy, spaceDefinitions: validated.value.spaces },
  } as const;
  let guests = 0;
  const issuer = { issue: () => ({ gameId: "game-1", guestId: `guest-${++guests}` }) };
  return { world: createPrivateGameWorld(definition, issuer), issuer };
}

async function cave() {
  const { world, issuer } = await worldOf(await hummingCaveSource());
  return world.start(issuer);
}

const lantern = decodeOpaqueId("cave.lantern", "ObjectId");
const go = (exit: string) => ({ kind: "move", exit }) as const;
const svgParser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "" });

/** Every text of a picture with its room, a character at most an em wide in ASCII, two otherwise. */
function overflows(svg: string): string[] {
  const { svg: root } = svgParser.parse(svg) as {
    svg: { width: string; height: string; text: Record<string, string>[] };
  };
  return [root.text].flat().flatMap((text) => {
    const words = String(text["#text"]);
    const size = Number(text["font-size"]);
    const width = [...words].reduce((sum, c) => sum + (c.charCodeAt(0) < 128 ? 1 : 2), 0) * size;
    const x = Number(text.x);
    const [left, right] =
      text["text-anchor"] === "start" ? [x, x + width] : [x - width / 2, x + width / 2];
    const fits = left >= 0 && right <= Number(root.width) && Number(text.y) <= Number(root.height);
    return fits ? [] : [words];
  });
}

const where = {
  hut: "You are in hut, in daylight. Ways out: mouth. Here: shelf.",
  dark: "You are in Darkness, in the dark. Ways out: hut. Here: nothing you can see.",
  mouth: "You are in mouth, by lantern light. Ways out: hut, seep. Here: nothing you can see.",
  seep: "You are in seep, by lantern light. Ways out: mouth, stairs. Here: nothing you can see.",
};
const darkSeep = "You are in Darkness, in the dark. Ways out: mouth. Here: nothing you can see.";
const carry = (lit: boolean) =>
  `You carry: lantern (${lit ? "lit" : "not lit"}). With you: no one.`;
/** Each turn: what the player does, and the alt text of the picture after it. */
const ROUTE = [
  [
    { kind: "pickup", objectId: lantern },
    `${where.hut} ${carry(false)} Since your last look: you took lantern.`,
  ],
  [
    go("mouth"),
    `${where.dark} ${carry(false)} Since your last look: you came from hut, the light changed from in daylight to in the dark, no longer in view: shelf.`,
  ],
  [
    { kind: "light", target: lantern },
    `${where.mouth} ${carry(true)} Since your last look: the light changed from in the dark to by lantern light, lantern is now lit.`,
  ],
  [go("seep"), `${where.seep} ${carry(true)} Since your last look: you came from mouth.`],
  [
    { kind: "extinguish", target: lantern },
    `${darkSeep} ${carry(false)} Since your last look: the light changed from by lantern light to in the dark, lantern is now out.`,
  ],
  [
    go("mouth"),
    `${where.dark.replace("hut.", "hut, seep.")} ${carry(false)} Since your last look: you moved.`,
  ],
  [
    go("hut"),
    `${where.hut} ${carry(false)} Since your last look: you moved, the light changed from in the dark to in daylight.`,
  ],
] as const;

const told = (answer: ReturnType<Awaited<ReturnType<typeof cave>>["read"]>) =>
  decodePrivateGameAnswer(JSON.parse(JSON.stringify(playerAnswer(answer))));

it("tells each turn of a dark route truly: a light change is no move, a dark move names no place, and nothing seen before is new", async () => {
  const recorded = await recordedDeps("clear");
  const desk = await createDesk(recorded.deps);
  const server: Server = createDeskServer(desk, {
    ownerToken: OWNER_TOKEN,
    pictures: createPictures(undefined),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const client = new MediaDeskPictures({
    deskUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  });
  client.useSettings({
    media: { picture: { allowed: true } },
    mediaPass: await recorded.worldPass("picture"),
  } as Parameters<MediaDeskPictures["useSettings"]>[0]);
  const game = await cave();
  let before = told(game.read());
  const first = await client.turn(before).picture;
  expect(first?.alt).toBe(
    `${where.hut.replace("shelf", "lantern (not lit), shelf")} You carry: nothing. With you: no one.`,
  );
  for (const [action, alt] of ROUTE) {
    const answer = told(game.act(action));
    expect(answer.refusal).toBeUndefined();
    const picture = await client.turn(answer, before).picture;
    expect(picture?.alt).toBe(alt);
    expect(overflows(picture?.svg ?? "")).toEqual([]);
    before = answer;
  }
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await desk.close();
});

it("marks nothing new that was found by touch, shown in an earlier panel or seen when the history is not known", async () => {
  const game = await cave();
  const answers = [told(game.read())];
  const play = (action: Parameters<typeof game.act>[0]) => {
    const answer = told(game.act(action));
    expect(answer.refusal).toBeUndefined();
    answers.push(answer);
    return answer;
  };
  play(go("mouth"));
  play(go("hut"));
  const [hut, mouth, back] = answers;

  // The desk is asked for the return to the hut with no word of what the first turn showed.
  const pictures = createPictures(undefined);
  const alone = pictures.picture(back, mouth);
  if (typeof alone === "string") throw new Error(alone);
  expect(alone.alt).toContain("Here: lantern (not lit), shelf.");

  const recorded = await recordedDeps("clear");
  const desk = await createDesk(recorded.deps);
  const paintings = createPaintings({
    desk,
    look: undefined,
    shelf: { read: async () => undefined, put: async () => undefined },
  });
  const strip = async (panels: unknown[]) => {
    const made = await paintings.strip(
      { world: "world-1", holder: "member-1" },
      { panels },
      new AbortController().signal,
    );
    if (typeof made === "string") throw new Error(made);
    return made.panels.map(({ alt }) => alt);
  };
  expect((await strip([hut, mouth, back]))[2]).toContain("Here: lantern (not lit), shelf.");
  // A strip that starts later can't know what came before it, so it calls nothing new.
  expect((await strip([mouth, back]))[1]).toContain("Here: lantern (not lit), shelf.");
  await desk.close();

  // Down again with the lantern, out in the seep, where the stone is found by touch and taken.
  play({ kind: "pickup", objectId: lantern });
  play(go("mouth"));
  play({ kind: "light", target: lantern });
  play(go("seep"));
  play({ kind: "extinguish", target: lantern });
  const stone = play({ kind: "touch" }).found?.[0]?.id;
  if (stone === undefined) throw new Error("The stone was not found");
  play({ kind: "pickup", objectId: decodeOpaqueId(stone, "ObjectId") });
  const requests: { answer: unknown; before?: unknown; seen?: string[] }[] = [];
  const client = new MediaDeskPictures({
    deskUrl: "http://desk.test",
    fetch: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return new Response("{}", { status: 503 });
    },
  });
  client.useSettings({
    media: { picture: { allowed: true } },
    mediaPass: "pass",
  } as Parameters<MediaDeskPictures["useSettings"]>[0]);
  for (const [index, answer] of answers.entries())
    await client.turn(answer, answers[index - 1]).picture;
  const last = requests.at(-1);
  expect(last?.seen).toContain(stone);
  // The answer before is enough to know the stone, and the whole history knows it too.
  for (const seen of [[], last?.seen]) {
    const took = pictures.picture(last?.answer, last?.before, seen);
    if (typeof took === "string") throw new Error(took);
    expect(took.alt).toContain("You carry: lantern (not lit), stone.");
    expect(took.alt).toMatch(/Since your last look: you took stone\.$/u);
  }
  // An app that missed the first turns doesn't claim to know them.
  const late = new MediaDeskPictures({
    deskUrl: "http://desk.test",
    fetch: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return new Response("{}", { status: 503 });
    },
  });
  late.useSettings({
    media: { picture: { allowed: true } },
    mediaPass: "pass",
  } as Parameters<MediaDeskPictures["useSettings"]>[0]);
  await late.turn(back as (typeof answers)[0], mouth).picture;
  expect(requests.at(-1)).toEqual({ answer: back, before: mouth });
});

const HAMMER = decodeOpaqueId("beacon.hammer", "ObjectId");
const CHEST = decodeOpaqueId("beacon.chest", "ObjectId");

/** The alt text of each answer after the first, as an app that kept every answer asks for it. */
function altsOf(answers: ReturnType<typeof told>[]): string[] {
  const pictures = createPictures(undefined);
  const history = new AnswerHistory();
  return answers.flatMap((answer, index) => {
    const before = answers[index - 1];
    const seen = history.add(answer, before);
    if (before === undefined) return [];
    const made = pictures.picture(answer, before, seen);
    if (typeof made === "string") throw new Error(made);
    return [made.alt];
  });
}

it("calls held things neither new nor gained when the light groups them under another handle", async () => {
  const { world, issuer } = await worldOf(
    await lighthouseSource((policy) => ({
      ...policy,
      spaces: policy.spaces.map((space) => ({ ...space, dark: space.id === "beacon.hall" })),
      entities: policy.entities.map((item) =>
        item.id === HAMMER || item.id === "beacon.axe-01"
          ? { ...item, group: "tools", discoverBy: "touch" as const }
          : { ...item, light: item.id === CHEST },
      ),
    })),
  );
  const game = world.start(issuer);
  const [hammer, axe] = ["visitor-object-5", "visitor-object-9"].map((handle) =>
    decodeOpaqueId(handle, "ObjectId"),
  );
  const answers = [told(game.read())];
  for (const action of [
    { kind: "touch" },
    { kind: "pickup", objectId: hammer! },
    { kind: "pickup", objectId: axe! },
    { kind: "light", target: CHEST },
    { kind: "extinguish", target: CHEST },
    { kind: "drop", objectId: axe! },
    { kind: "light", target: CHEST },
    { kind: "listen" },
  ] as const) {
    const answer = told(game.act(action));
    expect(answer.refusal).toBeUndefined();
    answers.push(answer);
  }
  const alts = altsOf(answers);
  const [, , tookAxe, lit, out, , litAgain, listened] = alts;
  expect(tookAxe).toMatch(/You carry: Axe, Hammer\..*Since your last look: you now have Axe\.$/u);
  expect(lit).toContain("You carry: tools, tools.");
  expect(lit).not.toMatch(/tools \(new|you now have|you took|no longer in view/u);
  expect(out).toContain("You carry: Axe, Hammer.");
  expect(out).not.toMatch(/new\)|you now have|you took|no longer in view: [^.]*tools/u);
  // One is held and one lies here under the one handle; looking again changes neither.
  expect(litAgain).toMatch(/Here: [^.]*tools.*You carry: tools\./u);
  expect(litAgain).not.toMatch(/tools \(new|you now have|you took|you put down/u);
  expect(listened).toMatch(/Since your last look: nothing changed\.$/u);
});

it("calls a thing named in an offer no news once it is accepted", async () => {
  const { world, issuer } = await worldOf(
    await lighthouseSource((policy) => ({ ...policy, game: { visitors: { maximum: 2 } } })),
  );
  const ada = world.start(issuer, { name: "Ada" });
  expect(ada.act({ kind: "pickup", objectId: HAMMER }).refusal).toBeUndefined();
  const joined = world.join(issuer, ada, { name: "Bo" });
  if (!joined.ok) throw new Error(joined.refusal.reason);
  const bo = joined.session;
  const first = told(bo.read());
  const [me] = first.people;
  expect(first.look.ok && first.look.entities.map(({ id }) => id)).not.toContain(HAMMER);
  const give = { kind: "give", objectId: HAMMER, characterId: "visitor-person-2" } as const;
  expect(ada.act(give).refusal).toBeUndefined();
  const offered = told(bo.read());
  expect(offered.together).toMatchObject([{ help: "give", objectId: HAMMER }]);
  const yes = { kind: "accept", personId: me!.id, help: "give", objectId: HAMMER } as const;
  const accepted = told(bo.act(yes));
  expect(accepted.refusal).toBeUndefined();
  expect(altsOf([first, offered, accepted])[1]).toMatch(
    /You carry: Hammer\. .*Since your last look: you now have Hammer\.$/u,
  );
});

it("tells a group's thing another visitor stowed as a change, without which, and paints the return", async () => {
  const { world, issuer } = await worldOf(
    await lighthouseSource((policy) => ({
      ...policy,
      game: { visitors: { maximum: 2 } },
      spaces: policy.spaces.map((space) => ({ ...space, dark: space.id === "beacon.hall" })),
      entities: policy.entities.map((item) => ({
        ...item,
        ...([HAMMER, "beacon.axe-01", "beacon.axe-02"].includes(item.id) && { group: "tools" }),
        ...(item.id === "beacon.glass" && { light: true as const }),
      })),
      mobility: {
        ...policy.mobility!,
        archetypes: policy.mobility!.archetypes.map((archetype) =>
          archetype.id === "beacon.chest-kind"
            ? { ...archetype, container: { open: true } }
            : archetype,
        ),
      },
    })),
  );
  const ada = world.start(issuer, { name: "Ada" });
  const joined = world.join(issuer, ada, { name: "Bo" });
  if (!joined.ok) throw new Error(joined.refusal.reason);
  const act = (action: Parameters<typeof ada.act>[0]) =>
    expect(ada.act(action).refusal, JSON.stringify(action)).toBeUndefined();
  act({ kind: "light", target: "beacon.glass" });
  const before = told(joined.session.read());
  const hammer = decodeOpaqueId("visitor-object-5", "ObjectId");
  act({ kind: "extinguish", target: "beacon.glass" });
  act({ kind: "pickup", objectId: hammer });
  act({ kind: "put", objectId: hammer, containerId: CHEST });
  act({ kind: "light", target: "beacon.glass" });
  const answer = told(joined.session.read());

  const [alt] = altsOf([before, answer]);
  expect(alt).toMatch(/Here: [^.]*tools[^.]*tools \(held by Chest\)/u);
  expect(alt).toMatch(/Since your last look: now held by Chest: tools\.$/u);
  expect(alt).not.toContain("Hammer");

  const recorded = await recordedDeps("clear");
  const desk = await createDesk(recorded.deps);
  const paintings = createPaintings({
    desk,
    look: undefined,
    shelf: { read: async () => undefined, put: async () => undefined },
  });
  const back = async (then: typeof answer) => {
    const body = { answer, before: then, asked: "return" };
    const shown = await paintings.paint(
      { world: "world-1", holder: "member-1" },
      body,
      new AbortController().signal,
    );
    return typeof shown !== "string" && "why" in shown ? shown.why : shown;
  };
  // This desk has no painter, so a painting that was asked for comes back drawn for that reason.
  expect(await back(before)).not.toBe("unchanged");
  expect(await back(answer)).toBe("unchanged");
  await desk.close();
});
