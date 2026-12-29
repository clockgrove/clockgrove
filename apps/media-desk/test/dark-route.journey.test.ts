// test-tier: 0
// test-seconds: 1.5
// test-claim: A dark route through the humming cave, played by the private living world and sent by
//  the client to a real desk, is told truly on every turn: lighting or putting out a light is no
//  move, a move in the dark names no place, nothing seen or held before is new, and no plain map
//  text reaches the picture's edge.
// Issue 2069: a dark route through the humming cave, played by the private living world, shaped by the
// runtime's visitor turn and sent by the client SDK to a real desk, which pictures every turn.
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { AnswerHistory, decodePrivateGameAnswer } from "@clockgrove/client";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { createPaintings, createPictures } from "@clockgrove/media-factory/picture/index.js";
import { XMLParser } from "fast-xml-parser";
import { expect, it } from "vitest";
import { lighthouseSource } from "../../../packages/simulator/test/fixtures/winnability.js";
import { createDesk } from "../src/desk.js";
import { createDeskServer } from "../src/server.js";
import { cave, worldOf } from "./living-turn.js";
import { MediaDeskPictures } from "./media-pictures.js";
import { OWNER_TOKEN, recordedDeps } from "./recorded.js";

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
    `${where.hut} ${carry(false).replace("no one", "hermit (inhabitant)")} Since your last look: you took lantern.`,
  ],
  [
    go("mouth"),
    `${where.dark} ${carry(false)} Since your last look: you came from hut, the light changed from in daylight to in the dark, no longer in view: shelf, left: hermit.`,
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
    `${where.hut} ${carry(false).replace("no one", "hermit (inhabitant)")} Since your last look: you moved, the light changed from in the dark to in daylight.`,
  ],
] as const;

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
  const turn = await cave();
  let before = await turn();
  const first = await client.turn(before).picture;
  expect(first?.alt).toBe(
    `${where.hut.replace("shelf", "lantern (not lit), shelf")} You carry: nothing. With you: hermit (inhabitant).`,
  );
  for (const [action, alt] of ROUTE) {
    const answer = await turn(action);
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
  const turn = await cave();
  const answers = [await turn()];
  const play = async (action: Parameters<typeof turn>[0]) => {
    const answer = await turn(action);
    expect(answer.refusal).toBeUndefined();
    answers.push(answer);
    return answer;
  };
  await play(go("mouth"));
  await play(go("hut"));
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
  await play({ kind: "pickup", objectId: lantern });
  await play(go("mouth"));
  await play({ kind: "light", target: lantern });
  await play(go("seep"));
  await play({ kind: "extinguish", target: lantern });
  const stone = (await play({ kind: "touch" })).found?.[0]?.id;
  if (stone === undefined) throw new Error("The stone was not found");
  await play({ kind: "pickup", objectId: decodeOpaqueId(stone, "ObjectId") });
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
function altsOf(answers: ReturnType<typeof decodePrivateGameAnswer>[]): string[] {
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

it("keeps familiar tools distinct without reporting gains when the light changes", async () => {
  const { join } = await worldOf(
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
  const turn = await join("ada");
  const [hammer, axe] = ["visitor-object-5", "visitor-object-9"].map((handle) =>
    decodeOpaqueId(handle, "ObjectId"),
  );
  const answers = [await turn()];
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
    const answer = await turn(action);
    expect(answer.refusal).toBeUndefined();
    answers.push(answer);
  }
  const alts = altsOf(answers);
  const [, , tookAxe, lit, out, , litAgain, listened] = alts;
  expect(tookAxe).toMatch(/You carry: Axe, Hammer\..*Since your last look: you now have Axe\.$/u);
  expect(lit).toContain("You carry: Axe, Hammer.");
  expect(lit).not.toMatch(/(?:tools|Axe|Hammer) \(new|you now have|you took|no longer in view/u);
  expect(out).toContain("You carry: Axe, Hammer.");
  expect(out).not.toMatch(
    /new\)|you now have|you took|no longer in view: [^.]*(?:tools|Axe|Hammer)/u,
  );
  expect(litAgain).toMatch(/Here: [^.]*Axe.*You carry: Hammer\./u);
  expect(litAgain).not.toMatch(/(?:tools|Axe|Hammer) \(new|you now have|you took|you put down/u);
  expect(listened).toMatch(/Since your last look: nothing changed\.$/u);
});

it("calls a thing named in an offer no news once it is accepted", async () => {
  const { world, join } = await worldOf(await lighthouseSource((policy) => policy), true);
  const ada = await join("ada");
  await ada({ kind: "pickup", objectId: HAMMER });
  const bo = await join("bo");
  const first = await bo();
  const took = await bo({ kind: "pickup", objectId: "beacon.axe-01" });
  expect(first.look.ok && first.look.entities.map(({ id }) => id)).not.toContain(HAMMER);
  const person = { id: world.body("ada")!.personaId, name: "Ada", kind: "visitor" };
  const gift = await world.act("ada", "visitor.commons", {
    action: {
      kind: "trade-offer",
      give: HAMMER,
      want: "beacon.axe-01",
      to: world.body("bo")!.personaId,
    },
  });
  expect(gift.refusal).toBeUndefined();
  const offer = world.state().trades![0]!;
  const offered = decodePrivateGameAnswer({
    ...(await bo()),
    together: [
      { kind: "asked", person, help: "give", objectId: offer.give.objectId, text: "A trade." },
    ],
  });
  expect(offered.together).toMatchObject([{ help: "give", objectId: HAMMER }]);
  const accepted = await bo({ kind: "trade-accept", tradeId: offer.tradeId });
  expect(accepted.refusal).toBeUndefined();
  expect(altsOf([first, took, offered, accepted])[2]).toMatch(
    /You carry: Hammer\. .*Since your last look: you now have Hammer, no longer in view: Axe\.$/u,
  );
});

it("tells a group's thing another visitor stowed as a change, without which, and paints the return", async () => {
  const { join } = await worldOf(
    await lighthouseSource((policy) => ({
      ...policy,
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
  const act = await join("ada");
  const bo = await join("bo");
  await act({ kind: "light", target: "beacon.glass" });
  const before = await bo();
  const hammer = decodeOpaqueId("visitor-object-5", "ObjectId");
  await act({ kind: "extinguish", target: "beacon.glass" });
  await act({ kind: "pickup", objectId: hammer });
  await act({ kind: "put", objectId: hammer, containerId: CHEST });
  await act({ kind: "light", target: "beacon.glass" });
  const answer = await bo();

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
