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
import { decodePrivateGameAnswer, MediaDeskPictures } from "@clockgrove/client";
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
import { playerAnswer } from "../../runtime/src/private-game-view.js";
import { createDesk } from "../src/desk.js";
import { createPictures } from "../src/picture/index.js";
import { createDeskServer } from "../src/server.js";
import { OWNER_TOKEN, recordedDeps } from "./recorded.js";

async function cave() {
  const source = await hummingCaveSource();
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
  const issuer = { issue: () => ({ gameId: "game-1", guestId: "guest-1" }) };
  return createPrivateGameWorld(definition, issuer).start(issuer);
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
  const told = (answer: ReturnType<typeof game.read>) =>
    decodePrivateGameAnswer(JSON.parse(JSON.stringify(playerAnswer(answer))));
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
