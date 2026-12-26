// test-tier: 0
// test-seconds: 10
// test-claim: The listener's hearing and successful acts reach the mixed clip, including a
//  dark move, a named direction and an extra delivery only where a standing sound stops.
import { mixScene } from "@clockgrove/assetgrove-make";
import { decodePrivateGameAnswer } from "@clockgrove/client";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  buildWorldPack,
  decodeResource,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { afterEach, expect, it } from "vitest";
import {
  createPrivateGameWorld,
  createSimulatorPackPorts,
  type GameAction,
  seedGenesis,
} from "../../../packages/simulator/src/index.js";
import { hummingCaveSource } from "../../../packages/simulator/test/fixtures/humming-cave.js";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { playerAnswer } from "../../runtime/src/private-game-view.js";
import { readySet } from "../src/radio/set.js";
import { answer, closeRadioDesks, RADIO, radioDesk, sha } from "./radio-desk.js";

afterEach(closeRadioDesks);
const lamp = decodeOpaqueId("cave.lantern", "ObjectId");
const take = { kind: "pickup", objectId: lamp } as const;
const light = { kind: "light", target: lamp } as const;
const out = { kind: "extinguish", target: lamp } as const;
const go = (exit: string) => ({ kind: "move", exit }) as const;

async function cave(hum = false) {
  const source = await hummingCaveSource();
  const ports = { sha256: sha256Hex };
  const built = await buildWorldPack(source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const validated = await validateWorldPack(source, createSimulatorPackPorts(ports));
  if (!validated.ok) throw new Error(JSON.stringify(validated.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const path = "policies/visitors.json";
  const policy = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
  const issuer = { issue: () => ({ gameId: "game-1", guestId: "guest-1" }) };
  const game = createPrivateGameWorld(
    {
      state: seeded.value.bundle.state,
      policy: {
        ...policy,
        spaceDefinitions: validated.value.spaces,
        standingSounds: hum
          ? [
              {
                id: "private-source",
                spaceId: "cave.seep",
                description: "A low hum",
                radius: 2,
                stopped: "Quiet.",
                returned: "Again.",
                fromByExit: { mouth: "from the north.", seep: "from below." },
              },
            ]
          : [],
      },
    },
    issuer,
  ).start(issuer);
  return (action?: GameAction) =>
    decodePrivateGameAnswer(
      JSON.parse(JSON.stringify(playerAnswer(action ? game.act(action) : game.read()))),
    );
}

it("mixes at the distance of the listener's own hearing", async () => {
  const play = await cave(true);
  const { post, mixes } = await radioDesk();
  const far = play(take);
  const near = play(go("mouth"));
  play(light);
  const here = play(go("seep"));
  expect(far.heard).toEqual([
    { sound: "A low hum", text: "A low hum from the north.", exit: "mouth", distanceM: 3 },
  ]);
  const gains: number[] = [];
  for (const turn of [far, near, here]) {
    const { body } = await post("/ambience", { answer: turn });
    // Measure the gain needed to bring each encoded clip back to one reference level.
    const measured = await mixScene(
      {
        parts: [{ id: "clip", file: "clip", start: 0, role: "bed", name: "clip" }],
        formats: ["wav"],
      },
      new Map([["clip", Buffer.from(body.audio, "base64")]]),
      {
        sampleRate: 24000,
        loudness: { target: -40, tolerance: 1, truePeakCeiling: -1, encoderHeadroom: 1 },
      },
    );
    gains.push(measured.provenance.gainDb);
    expect(JSON.stringify(body.transcript)).not.toContain("private-source");
  }
  expect(gains[0]!).toBeGreaterThan(gains[1]!);
  expect(gains[1]!).toBeGreaterThan(gains[2]!);
  expect(mixes.map(({ parts }) => parts[0]?.distanceM ?? 1)).toEqual([3, 2, 1]);
});

it("names directions in words and keeps vertical and front/back sounds centered", async () => {
  const { post, mixes } = await radioDesk();
  const heard = ["north", "south", "up", "down"].map((exit) => ({
    sound: "A low hum",
    text: "A low hum",
    exit,
  }));
  const { body } = await post("/ambience", { answer: answer(1, "Hall", { heard }) });
  expect(body.transcript.map((line: { name: string }) => line.name)).toEqual(
    expect.arrayContaining([
      "A low hum (from north)",
      "A low hum (from south)",
      "A low hum (from up)",
      "A low hum (from down)",
    ]),
  );
  expect(mixes[0]!.parts.every((part) => part.pan === 0)).toBe(true);
});

it("plays successful acts by handle and way, charging nothing for an unmapped act", async () => {
  const play = await cave();
  const { post, mixes, calls } = await radioDesk({
    radio: {
      ...RADIO,
      acts: {
        pickup: { [lamp]: "door" },
        light: { [lamp]: "water" },
        extinguish: { [lamp]: "wind" },
        put: { cup: "door" },
      },
      ways: { seep: "water" },
    },
  });
  let before = play();
  const step = async (action: GameAction) => {
    const now = play(action);
    const { body } = await post("/radio", { answer: now, before });
    expect(body).toMatchObject({ sent: true });
    before = now;
    return body.transcript
      ?.filter((line: { name?: string }) => line.name && line.name !== "Made by AI.")
      .map((line: { name: string }) => line.name);
  };
  expect(await step(take)).toEqual(["door."]);
  expect(await step(go("mouth"))).toEqual(["Footsteps."]);
  expect(await step(light)).toEqual(["water."]);
  expect(await step(light)).toEqual([]);
  expect(await step(go("seep"))).toEqual(["Movement."]);
  expect(await step(out)).toEqual(["wind."]);
  const count = calls.length;
  const plain = answer(7, "Hall", { performed: { kind: "pickup", target: "stone" } });
  expect((await post("/radio", { answer: plain, before: answer(6, "Hall") })).body.why).toBe(
    "quiet",
  );
  expect(calls).toHaveLength(count);
  const placed = answer(8, "Hall", { performed: { kind: "put", target: "cup" } });
  expect((await post("/radio", { answer: placed, before: plain })).body.sent).toBe(true);
  expect(mixes.at(-1)!.parts).toMatchObject([{ role: "effect", name: "door." }]);
});

it("hears dark moves across both boundaries and between unnamed rooms", async () => {
  const play = await cave();
  const { post, mixes } = await radioDesk({
    radio: {
      ...RADIO,
      places: { Darkness: { floor: "wood", ambience: "wind" }, hut: { floor: "wood" } },
    },
  });
  let before = play(take);
  const steps = [];
  for (const action of [go("mouth"), light, go("seep"), out, go("mouth"), go("hut")]) {
    const now = play(action);
    const { body } = await post("/radio", { answer: now, before });
    expect(body).toMatchObject({ sent: true });
    const mix = body.sent ? mixes.at(-1) : undefined;
    steps.push(mix?.parts.filter((p) => p.role === "effect").length ?? 0);
    if (now.light === "dark" || before.light === "dark") {
      if (now.performed?.kind === "move")
        expect(mix!.files).toContain(sha(readySet().get("footsteps.dark")!.bytes));
      if (now.light === "dark")
        expect(JSON.stringify(body.transcript ?? [])).not.toMatch(/mouth|seep|wood|wind/);
    }
    before = now;
  }
  expect(steps).toEqual([1, 0, 1, 0, 1, 1]);
});

it("adds the stopped delivery only to the stop line", async () => {
  const { calls, post } = await radioDesk({
    radio: {
      ...RADIO,
      narrator: {
        model: "google/gemini-3.8-flash-tts",
        voice: "Charon",
        delivery: "low",
        dark: "close",
        stopped: "startled",
      },
    },
  });
  const changes = ["sound-stopped", "sound-returned"].map((kind, i) => ({
    kind,
    position: i + 2,
    cause: 1,
    act: "light",
    text: i ? "Again." : "Quiet.",
    sound: "A low hum",
  }));
  const { body } = await post("/radio", {
    answer: answer(2, "Darkness", {
      light: "dark",
      changes,
      heard: [{ sound: "A low hum", text: "A low hum" }],
    }),
  });
  expect(body.sent).toBe(true);
  expect(calls.filter((c) => c.kind === "speech").map((c) => [c.prompt, c.delivery])).toEqual([
    ["Darkness: wet stone.", "low, close"],
    ["Quiet.", "low, close, startled"],
    ["Again.", "low, close"],
  ]);
});
