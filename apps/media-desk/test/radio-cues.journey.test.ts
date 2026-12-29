// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 24
// test-claim: The listener's hearing and successful acts reach the mixed clip, including a
//  dark move, a named direction and an extra delivery only where a standing sound stops.
import { decodeWorldLook } from "@clockgrove/client";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { mixScene } from "@clockgrove/media-factory/adapters/assetgrove.js";
import { readySet } from "@clockgrove/media-factory/radio/set.js";
import { afterEach, expect, it } from "vitest";
import { cave } from "./living-turn.js";
import { answer, closeRadioDesks, RADIO, radioDesk, sha } from "./radio-desk.js";

afterEach(closeRadioDesks);
const lamp = decodeOpaqueId("cave.lantern", "ObjectId");
const take = { kind: "pickup", objectId: lamp } as const;
const light = { kind: "light", target: lamp } as const;
const out = { kind: "extinguish", target: lamp } as const;
const go = (exit: string) => ({ kind: "move", exit }) as const;

it("mixes at the distance of the listener's own hearing", async () => {
  const play = await cave(true);
  const { post, mixes } = await radioDesk();
  const far = await play(take);
  const near = await play(go("mouth"));
  await play(light);
  const here = await play(go("seep"));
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
      { signal: new AbortController().signal },
    );
    gains.push(measured.provenance.gainDb);
    expect(JSON.stringify(body.transcript)).not.toContain("private-source");
  }
  expect(gains[0]!).toBeGreaterThan(gains[1]!);
  expect(gains[1]!).toBeGreaterThan(gains[2]!);
  expect(mixes.map(({ parts }) => parts[0]?.distanceM ?? 1)).toEqual([3, 2, 1]);
});

it("names directions in words and keeps vertical and front/back sounds centered", async () => {
  const { client, mixes } = await radioDesk();
  client.sound(true);
  const heard = ["north", "south", "up", "down"].map((exit) => ({
    sound: "A low hum",
    text: "A low hum",
    exit,
    distanceM: 3,
  }));
  const look = decodeWorldLook({
    ok: true,
    spaceId: "hall",
    name: "Hall",
    description: "Bare.",
    entities: [],
    exits: [],
    heard,
  });
  const clip = await client.worldPlace({ look });
  if (!clip || !("transcript" in clip)) throw new Error("No ambience");
  expect(clip.transcript).toEqual(
    expect.arrayContaining(
      ["north", "south", "up", "down"].map((direction) =>
        expect.objectContaining({ name: `A low hum (${direction})` }),
      ),
    ),
  );
  expect(mixes[0]!.parts.every((part) => part.distanceM === 3)).toBe(true);
  expect(mixes[0]!.parts.every((part) => part.pan === 0)).toBe(true);
});

it("plays successful acts by handle and way, charging nothing for an unmapped act", async () => {
  const play = await cave();
  let before = await play();
  const route = [await play(take), await play(go("mouth")), await play(light)];
  await expect(play(light)).rejects.toThrow(
    JSON.stringify({
      action: light,
      refusal: { code: "light-unchanged", path: "payload", reason: "It is already lit." },
    }),
  );
  const unchanged = await play();
  expect(unchanged.turn).toBe(route[2]!.turn);
  route.push(unchanged, await play(go("seep")), await play(out));
  const touch = await play({ kind: "touch" });
  const stone = decodeOpaqueId(touch.found?.[0]?.id, "ObjectId");
  const plain = await play({ kind: "pickup", objectId: stone });
  await play(go("mouth"));
  const home = await play(go("hut"));
  const placed = await play({
    kind: "put",
    objectId: stone,
    containerId: decodeOpaqueId("cave.shelf", "ObjectId"),
  });
  expect(placed.outcome).toBe("won");
  expect(placed.performed).toEqual({ kind: "put", target: stone });
  const { post, mixes, calls } = await radioDesk({
    radio: {
      ...RADIO,
      acts: {
        pickup: { [lamp]: "door" },
        light: { [lamp]: "water" },
        extinguish: { [lamp]: "wind" },
        put: { [stone]: "door" },
      },
      ways: { seep: "water" },
    },
  });
  const effects = [];
  for (const now of route) {
    const start = calls.length;
    const { body } = await post("/radio", { answer: now, before });
    if (now === unchanged) {
      expect(body).toMatchObject({ sent: false, why: "quiet" });
      expect(calls).toHaveLength(start);
      effects.push([]);
      before = now;
      continue;
    }
    expect(body.sent).toBe(true);
    effects.push(
      body.transcript
        .filter((line: { name?: string }) => line.name && line.name !== "Made by AI.")
        .map((line: { name: string }) => line.name),
    );
    before = now;
  }
  expect(effects).toEqual([["door."], ["Footsteps."], ["water."], [], ["Movement."], ["wind."]]);
  const count = calls.length;
  expect((await post("/radio", { answer: plain, before: touch })).body.why).toBe("quiet");
  expect(calls).toHaveLength(count);
  expect((await post("/radio", { answer: placed, before: home })).body.sent).toBe(true);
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
  let before = await play(take);
  const steps = [];
  for (const action of [go("mouth"), light, go("seep"), out, go("mouth"), go("hut")]) {
    const now = await play(action);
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
