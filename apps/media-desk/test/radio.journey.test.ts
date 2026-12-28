// Issue 1800: a turn heard as a radio play, and the place's sound alone. Speech, the line check and
// made sounds answer from recorded answers through Assetgrove's own replaceable provider, offline.
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decodeVisitorCommandResult,
  decodeWorldLook,
  decodeWorldPerceptions,
  encodeCanonicalNode,
  MEDIA_REFUSAL_SENTENCES,
  type ScenePerception,
  type VisitorAction,
  worldPerceptions,
  worldTurnRecord,
} from "@clockgrove/client";
import type { PreparedCall } from "@clockgrove/media-factory/adapters/assetgrove.js";
import { assetgroveMaker } from "@clockgrove/media-factory/adapters/assetgrove.js";
import { LookError } from "@clockgrove/media-factory/picture/look.js";
import { readySet } from "@clockgrove/media-factory/radio/set.js";
import { VOICE_STYLES } from "@clockgrove/media-factory/radio/voices.js";
import { afterEach, expect, it } from "vitest";
import { MIN_CHECK_MICROUSD } from "../src/main.js";
import { ALL, visitorWorld } from "./allowed-world.js";
import {
  answer,
  closeRadioDesks,
  HUM,
  lookWith,
  MARA,
  RADIO,
  radioDesk,
  sha,
  tone,
} from "./radio-desk.js";

afterEach(closeRadioDesks);
const thing = (id: string) => ({ id, name: id === "cup" ? "Cup" : "Bone", description: "Old." });
const speechVoices = (calls: PreparedCall[]) =>
  calls.filter((c) => c.kind === "speech").map((c) => c.voice?.id);

it("plays a turn as a radio play: the look file's voices, every line checked, sounds from their direction, labelled AI-made", async () => {
  const { calls, mixes, client } = await radioDesk();
  const now = answer(1, "Cave mouth", { speech: [MARA], heard: [HUM], sounds: [HUM.text] });
  const off = client.turn(now as never);
  expect([off.answer, await off.play]).toEqual([now, null]);
  expect(calls).toEqual([]);
  client.sound(true);
  const play = (await client.turn(now as never).play) as Record<string, any>;
  expect(play).toMatchObject({ madeBy: "ai", label: "Made by AI.", type: "audio/mpeg" });
  expect(speechVoices(calls)).toEqual(["luna", "apollo"]);
  expect(calls.every((c) => c.kind !== "speech" || Object.hasOwn(VOICE_STYLES, c.voice!.id))).toBe(
    true,
  );
  expect(play.transcript.map(({ start, end, ...rest }: Record<string, unknown>) => rest)).toEqual([
    { name: "Made by AI." },
    { name: "Cave mouth: wind." },
    { name: "A low hum comes from the west." },
    { speaker: "Narrator", words: "Cave mouth: wet stone." },
    { speaker: "Mara", words: "Mind the drop." },
  ]);
  const hum = mixes[0]!.parts.find((part) => "name" in part && part.name === HUM.text);
  expect(hum).toMatchObject({ role: "bed", pan: -1, distanceM: 2 });
  // A voice is a style the desk names; anyone's own voice can't be asked for.
  await expect(lookWith({ ...RADIO, narrator: "Morgan Freeman" })).rejects.toThrow(LookError);
  await expect(lookWith({ ...RADIO, voices: { Mara: { sample: "mara.wav" } } })).rejects.toThrow(
    LookError,
  );
});

it.each([
  ["as other words", { clear: true, transcript: "Mind the shop." }],
  ["unclearly", { clear: false, transcript: "" }],
])("sends no clip with a line heard %s, and the words stand alone", async (_, heard) => {
  const { post, client, calls } = await radioDesk({ heard: { "Mind the drop.": heard } });
  const now = answer(1, "Cave mouth", { speech: [MARA] });
  expect((await post("/radio", { answer: now })).body).toEqual({
    sent: false,
    why: "check",
    words: ["Cave mouth: wet stone.", "Mind the drop."],
  });
  const checks = calls.filter((call) => call.kind === "transcribe");
  expect(checks).toHaveLength(2);
  expect(JSON.stringify(checks.map(({ prompt }) => prompt))).not.toContain("Mind the drop");
  client.sound(true);
  const turn = client.turn(now as never);
  expect([turn.answer, await turn.play]).toEqual([now, null]);
});

it("checks a line of up to 30 seconds within the least the owner may set, and no longer one", async () => {
  let calls = 0;
  const route = { model: "elevenlabs/eleven-text-to-sound-v3", maxCostMicrousd: 20_000 };
  const maker = assetgroveMaker({
    painter: { ...route, model: "openai/gpt-image-2.6-sunburst" },
    sound: route,
    reader: { maxCostMicrousd: 5_000 },
    speech: { maxCostMicrousd: 5_000 },
    check: { maxCostMicrousd: MIN_CHECK_MICROUSD },
    provider: async () => {
      calls += 1;
      const text = JSON.stringify({ clear: true, transcript: "Mind the drop." });
      return { requestId: "r", costUsd: 0.0005, text };
    },
  });
  const line = (seconds: number) => ({
    bytes: tone(seconds, 300),
    mediaType: "audio/wav",
    speaker: "Mara",
    words: "Mind the drop.",
    offset: 0,
    durationS: seconds,
  });
  const signal = AbortSignal.timeout(30_000);
  expect(await maker.checkLine(line(30), { signal })).toEqual({
    ok: true,
    value: "pass",
    costMicrousd: 500,
  });
  expect(await maker.checkLine(line(31), { signal })).toMatchObject({ ok: false, costMicrousd: 0 });
  expect(calls).toBe(1);
});

it("keeps a clip for its moment, and asking again or replaying returns the kept one", async () => {
  const { post, kept } = await radioDesk();
  const now = answer(2, "Cave mouth", { speech: [MARA] });
  const first = await post("/radio", { answer: now });
  expect(first.body.sent).toBe(true);
  // Another desk on the owner's same bucket replays it, and calls no model.
  const later = await radioDesk({ kept });
  expect((await later.post("/radio", { answer: now })).body).toEqual(first.body);
  expect(later.calls).toEqual([]);
});

it("stops at the owner's budget, tells the player, and play goes on in words", async () => {
  // Two lines reserve 10,000 µUSD of speech: past a budget of 6,000, no call goes out.
  const { calls, client, post } = await radioDesk({ budget: 6_000 });
  client.sound(true);
  const now = answer(1, "Cave mouth", { speech: [MARA] });
  const turn = client.turn(now as never);
  expect([turn.answer, await turn.play]).toEqual([
    now,
    { told: MEDIA_REFUSAL_SENTENCES.budget_spent },
  ]);
  expect(calls).toEqual([]);
  expect((await post("/radio", { answer: now })).body).toMatchObject({
    sent: false,
    why: "budget",
  });
  // Two lines spoken for 2,000 µUSD leave room for one check of the two: told, though the check
  // that did go out came back unclear first.
  const checked = await radioDesk({
    budget: 10_000,
    checkMicrousd: 5_000,
    heard: {
      "Mind the drop.": { clear: false, transcript: "" },
      "Cave mouth: wet stone.": { clear: false, transcript: "" },
    },
  });
  checked.client.sound(true);
  expect(await checked.client.turn(now as never).play).toEqual({
    told: MEDIA_REFUSAL_SENTENCES.budget_spent,
  });
  expect(checked.calls.filter(({ kind }) => kind === "transcribe")).toHaveLength(1);
  // Room for the speech, not for a sound the set lacks: told before a word is paid for.
  const lacking = await radioDesk({ budget: 15_000 });
  lacking.client.sound(true);
  const humming = answer(1, "Cave mouth", { heard: [HUM], speech: [MARA] });
  expect(await lacking.client.turn(humming as never).play).toEqual({
    told: MEDIA_REFUSAL_SENTENCES.budget_spent,
  });
  expect(lacking.calls).toEqual([]);
  // The place's sound tells them too, whoever finds the budget spent: a sound the set lacks that
  // can't be made, the desk before it reads the request, or a fresh request after reading settings.
  const told = { told: MEDIA_REFUSAL_SENTENCES.budget_spent };
  const hums = answer(1, "Cave mouth", { heard: [HUM], sounds: [HUM.text] });
  expect(await client.place(hums as never)).toEqual(told);
  const spent = await radioDesk({ budget: 0 });
  spent.client.sound(true);
  expect(await spent.client.place(hums as never)).toEqual(told);
  expect(spent.asked).toHaveLength(1);
  const world = await visitorWorld(spent);
  const settings = await world.read(ALL, "sound");
  expect(settings).not.toHaveProperty("mediaPass");
  expect(world.deskFetch).not.toHaveBeenCalled();
  spent.client.useSettings({
    ...settings,
    mediaPass: await spent.recorded.worldPass("ambient_sound"),
  });
  expect(await spent.client.place(hums as never)).toEqual(told);
  expect(spent.asked).toHaveLength(2);
  expect([...calls, ...spent.calls]).toEqual([]);
});

it("the place's sound follows its state, and is silent where nothing is heard", async () => {
  const { post } = await radioDesk();
  const names = async (now: unknown, before?: unknown) =>
    (await post("/ambience", { answer: now, before })).body.transcript?.map(
      (l: { name: string }) => l.name,
    );
  const mouth = answer(1, "Cave mouth", { heard: [HUM], sounds: [HUM.text] });
  // The hum is not in the set: it is made, so this clip is labelled AI-made.
  expect(await names(mouth)).toEqual(["Made by AI.", "Cave mouth: wind.", HUM.text]);
  // The lantern is lit and the hum is gone: the place changed, and so does its sound.
  expect(await names(answer(2, "Cave mouth", { heard: [], sounds: [] }), mouth)).toEqual([
    "Cave mouth: wind.",
  ]);
  // A place with no sound of its own, where nothing is heard: silence.
  expect((await post("/ambience", { answer: answer(3, "Dry hall") })).body).toEqual({
    silent: true,
  });
});

it("a dropped thing sounds of its material and floor; only a sound the set lacks is made, then kept", async () => {
  const { mixes, post, calls } = await radioDesk();
  const before = answer(1, "Cave mouth", { inventory: [thing("cup"), thing("bone")] });
  const now = answer(2, "Cave mouth", {
    look: { ...before.look, entities: [thing("cup"), thing("bone")] },
  });
  expect((await post("/radio", { answer: now, before })).body.sent).toBe(true);
  const files = mixes[0]!.files;
  expect(files).toContain(sha(readySet().get("drop.glass.stone")!.bytes));
  const made = () => calls.filter((c) => c.kind === "sound-effect").map((c) => c.prompt);
  expect(made()).toEqual(["something made of bone dropped on a stone floor"]);
  await post("/radio", { answer: { ...now, turn: 4 }, before: { ...before, turn: 3 } });
  expect(made()).toHaveLength(1);
  // The owner's own set replaces the ready-made one.
  const dir = await mkdtemp(join(tmpdir(), "set-"));
  await writeFile(join(dir, "steps.wav"), tone(1, 500));
  await writeFile(join(dir, "set.json"), JSON.stringify({ "footsteps.stone": "steps.wav" }));
  const own = await radioDesk({ set: dir });
  const moved = answer(5, "Cave mouth", {});
  await own.post("/radio", { answer: moved, before: answer(4, "Dry hall") });
  expect(own.mixes[0]!.files).toContain(sha(tone(1, 500)));
});

it("a thing of a group seen while another is still carried didn't fall", async () => {
  const { mixes, post } = await radioDesk();
  const cup = thing("cup");
  // Two cups under one handle, as light shows a group: one in hand, one on the floor.
  const before = answer(1, "Cave mouth", { inventory: [cup] });
  const lit = answer(2, "Cave mouth", {
    inventory: [cup],
    look: { ...before.look, entities: [cup] },
    observation: "You look around.",
  });
  await post("/radio", { answer: lit, before });
  const world = (carried: string[], things: object[], text: string) => ({
    place: { id: "mouth", name: "Cave mouth", description: "Wet stone." },
    things,
    carried,
    heard: [],
    lines: [{ text }],
  });
  const seen = [{ id: "cup", name: "Cup" }];
  await post("/radio", { world: world(["cup"], seen, "a"), before: world(["cup"], [], "b") });
  const falls = () =>
    mixes.map(({ parts }) => parts.filter(({ role }) => role === "effect").length);
  expect(falls()).toEqual([0, 0]);
  // Of two carried, one put down is one fewer in hand and one on the floor.
  await post("/radio", {
    world: world(["cup"], seen, "a"),
    before: world(["cup", "cup"], [], "b"),
  });
  expect(falls()).toEqual([0, 0, 1]);
});

it("asks for a play and the place's sound under the path a deployed desk answers at", async () => {
  const { client, asked } = await radioDesk();
  client.sound(true);
  const now = answer(1, "Cave mouth", { speech: [MARA] });
  expect(await client.turn(now as never).play).toMatchObject({ madeBy: "ai" });
  expect(await client.place(now as never)).toMatchObject({ type: "audio/mpeg" });
  expect(asked).toEqual([
    "https://world.test/media-desk/radio",
    "https://world.test/media-desk/ambience",
  ]);
});

it("a thing put in an open chest doesn't fall on the floor", async () => {
  const { mixes, post } = await radioDesk();
  const before = answer(1, "Cave mouth", { inventory: [thing("cup")] });
  const container = { id: "chest", name: "Chest" };
  const now = answer(2, "Cave mouth", {
    look: { ...before.look, entities: [{ ...thing("cup"), container }] },
    observation: "The cup is in the chest.",
  });
  expect((await post("/radio", { answer: now, before })).body.sent).toBe(true);
  expect(mixes[0]!.parts.filter(({ role }) => role === "effect")).toEqual([]);
});

it("a lantern lit in the dark names the place, and is no footstep", async () => {
  const { mixes, post } = await radioDesk();
  const before = answer(1, "Darkness", { light: "dark" });
  const { body } = await post("/radio", { answer: answer(2, "Cave mouth"), before });
  expect(body.words).toEqual(["Cave mouth: wet stone."]);
  expect(mixes[0]!.parts.filter(({ role }) => role === "effect")).toEqual([]);
});

it("plays only the heard sound without speech and spends nothing on silence", async () => {
  const { post, calls } = await radioDesk();
  const before = {
    place: { id: "cave", name: "Darkness", description: "It is too dark to see." },
    things: [],
    carried: [],
    heard: [],
    lines: [],
  };
  expect((await post("/radio", { world: before, before, defer: true })).body).toEqual({
    sent: false,
    why: "quiet",
    words: [],
  });
  expect(calls).toEqual([]);
  const world = { ...before, heard: [HUM] };
  const { body } = await post("/radio", { world, before });
  expect(body).toMatchObject({
    sent: true,
    type: "audio/mpeg",
    words: [],
    transcript: [{ name: "Made by AI." }, { name: HUM.text }],
  });
  expect(body.audio.length).toBeGreaterThan(0);
  expect(calls.some(({ kind }) => kind === "speech")).toBe(false);
});

it("mixes living SDK acts only where they happened and were heard", async () => {
  const { client, mixes } = await radioDesk({
    radio: { ...RADIO, acts: { light: { lamp: "water" }, put: { cup: "wind" } } },
  });
  client.sound(true);
  const look = decodeWorldLook({
    ok: true,
    spaceId: "mouth",
    name: "Cave mouth",
    description: "Wet stone.",
    exits: [],
    entities: [thing("cup")],
    heard: [HUM],
  });
  const command = (action: VisitorAction, fields = {}) => ({
    action,
    result: decodeVisitorCommandResult(
      encodeCanonicalNode({
        commandId: "act",
        outcome: "committed",
        value: {
          status: "committed",
          revision: "1",
          simulationTime: "1",
          complete: true,
          eventCount: 1,
          stateHash: "state",
          visitorSpaceId: "mouth",
          ...fields,
        },
      }),
    ),
  });
  const door = command({ kind: "unfasten", target: "west" }, { fastening: "open" });
  const drop = command({ kind: "mobility", action: { kind: "drop", objectId: "cup" } });
  const light = { kind: "sense", action: { kind: "light", target: "lamp" } } as const;
  const effects = async (
    turn: Parameters<typeof client.worldTurn>[0],
    before?: { look: typeof look },
  ) => {
    const index = mixes.length;
    expect(await client.worldTurn(turn, before).play).toMatchObject({ madeBy: "ai" });
    return mixes[index]!.parts.flatMap((part) => (part.role === "effect" ? [part.name] : []));
  };
  expect(await effects({ look, command: door })).toEqual(["A door."]);
  expect(mixes[0]!.parts).toContainEqual(expect.objectContaining({ role: "bed", name: HUM.text }));
  expect(await effects({ look, command: drop })).toEqual(["Cup falls on the stone floor."]);
  expect(await effects({ look, command: command(light, { lightChanged: true }) })).toEqual([
    "water.",
  ]);
  const put = command({
    kind: "mobility",
    action: { kind: "placeInContainer", objectId: "cup", containerId: "box" },
  });
  const placed = {
    ...look,
    entities: [{ ...thing("cup"), container: { id: "box", name: "Box" } }],
  };
  expect(
    await effects(
      { look: placed, command: put },
      { look: { ...look, inventory: ["cup"], entities: [] } },
    ),
  ).toEqual(["wind."]);
  for (const quiet of [
    command(light),
    command({ kind: "force", target: "west" }, { fastening: "held" }),
    command(door.action, { fastening: "open", visitorSpaceId: "hall" }),
  ])
    expect(worldTurnRecord({ look, command: quiet }).performed).toBeUndefined();
  expect(worldTurnRecord({ look: { ...look, withoutHearing: true }, command: door })).toEqual({
    place: { id: "mouth", name: "Cave mouth", description: "Wet stone." },
    things: [{ id: "cup", name: "Cup" }],
    carried: [],
    lines: [],
    heard: [],
    withoutHearing: true,
  });
});

it("a visitor of the world's shared space hears their turns: its people, and a hum that stops where they light the lantern", async () => {
  const { client, calls, mixes } = await radioDesk();
  client.sound(true);
  // As the world's own reads answer, each with more than the desk is sent.
  const look = (extra: Record<string, unknown>) =>
    decodeWorldLook({
      ok: true,
      spaceId: "cave.mouth",
      name: "Cave mouth",
      description: "Wet stone.",
      exits: [{ name: "west", to: "cave.hall", destination: "Dry hall" }],
      entities: [],
      inventory: ["cup"],
      sounds: [],
      heard: [],
      soundChanges: [],
      proposals: [],
      ...extra,
    });
  const earlier = {
    kind: "sound-returned",
    text: "The hum returns.",
    cause: "snuff",
    act: "extinguish",
    eventId: "snuff:event:1",
    sound: "A low hum",
  };
  const stop = {
    kind: "sound-stopped",
    text: "The hum breaks off.",
    cause: "ignite",
    act: "light",
    eventId: "ignite:event:1",
    sound: "A low hum",
    exit: "west",
  };
  const dark = { name: "Darkness", description: "It is too dark to see." };
  const before = {
    look: look({ ...dark, sounds: [HUM.text], heard: [HUM], soundChanges: [earlier] }),
  };
  const ada = { id: "persona-guest-ada", name: "Guest ada", kind: "visitor" };
  const perceived = decodeWorldPerceptions({
    items: [
      {
        category: "say",
        speech: { speaker: ada, kind: "say", text: "Light it." },
        eventIds: ["a"],
      },
      {
        category: "hearing",
        text: "The hum breaks off. Why? light (ignite).",
        eventIds: ["ignite:event:1"],
      },
      {
        category: "emote",
        speech: { speaker: ada, kind: "emote", text: "waves" },
        eventIds: ["b"],
      },
    ],
  });
  const now = {
    look: look({
      inventory: [],
      entities: [{ id: "cup", name: "Cup", description: "Old." }],
      soundChanges: [earlier, stop],
    }),
    perceived,
  };
  const turn = client.worldTurn(now, before);
  expect(turn.turn).toBe(now);
  const play = (await turn.play) as Record<string, any>;
  const lines = play.transcript.filter((l: { words?: string }) => l.words !== undefined);
  expect(lines.map(({ speaker, words }: Record<string, string>) => [speaker, words])).toEqual([
    ["Narrator", "Wet stone."],
    ["Narrator", "Here: Cup."],
    ["Guest ada", "Light it."],
    ["Narrator", "The hum breaks off."],
    ["Narrator", "Guest ada waves"],
  ]);
  expect(speechVoices(calls)).toEqual(["luna", "luna", "thalia", "luna", "luna"]);
  const hum = play.transcript.filter((l: { name?: string }) => l.name === HUM.text);
  expect(hum).toHaveLength(1);
  expect(hum[0].end).toBeCloseTo(
    lines.find(({ words }: { words: string }) => words === "The hum breaks off.").start,
    1,
  );
  // They lit a lantern where they stood and set the cup down: no footsteps, and the cup's fall.
  const effects = mixes[0]!.parts.filter(({ role }) => role === "effect");
  expect(effects.map((part) => "name" in part && part.name)).toEqual([
    "Cup falls on the stone floor.",
  ]);
  const made = calls.length;
  expect(await client.worldTurn(now, before).play).toEqual(play);
  expect(calls).toHaveLength(made);
  expect(await client.worldPlace(before)).toMatchObject({
    transcript: [{ name: "Made by AI." }, { name: HUM.text }],
  });
  // A signed-in visitor's scene feed tells the same; their look tells the change.
  const frame = { type: "perception", modality: "sound", detailLevel: "full" };
  const frames = [
    { ...frame, resolverVersion: "visitor-speech@1", description: "Someone speaks." },
    {
      ...frame,
      resolverVersion: "visitor-hearing@1",
      description: "The hum breaks off. Why? light (ignite).",
    },
    { ...frame, resolverVersion: "visitor-speech@1", description: "Someone speaks." },
  ].map((entry, index) => ({
    ...entry,
    ...(index === 1
      ? {}
      : {
          speech: {
            kind: "say",
            speakerPersonaId: ada.id,
            text: index === 0 ? "Light it." : "It stopped.",
          },
        }),
  })) as unknown as ScenePerception[];
  const member = client.worldTurn(
    { look: now.look, perceived: worldPerceptions(frames, () => "Ada") },
    before,
  );
  const heard = (await member.play) as Record<string, any>;
  expect(heard.transcript.flatMap((l: { words?: string }) => l.words ?? [])).toEqual([
    "Wet stone.",
    "Here: Cup.",
    "Light it.",
    "The hum breaks off.",
    "It stopped.",
  ]);
});

const BO = { id: "bo", name: "Bo", kind: "visitor" };
it("the hum of a game played with others stops where the lantern is lit, at the line that tells it", async () => {
  const { post, mixes } = await radioDesk();
  const stop = {
    kind: "sound-stopped",
    text: "The hum breaks off.",
    cause: 1,
    act: "light",
    position: 3,
    sound: "A low hum",
    exit: "west",
  };
  const before = answer(1, "Cave mouth", { people: [BO], heard: [HUM], sounds: [HUM.text] });
  const now = answer(2, "Cave mouth", { people: [BO], heard: [], sounds: [], changes: [stop] });
  const { body } = await post("/radio", { answer: now, before });
  expect(body.words).toEqual(["The hum breaks off."]);
  const line = body.transcript.find((l: { words?: string }) => l.words === stop.text);
  const hum = body.transcript.filter((l: { name?: string }) => l.name === HUM.text);
  expect(hum.length).toBeGreaterThan(0);
  expect(Math.max(...hum.map((l: { end: number }) => l.end))).toBeCloseTo(line.start, 1);
  expect(
    mixes[0]!.parts
      .filter((p) => "name" in p && p.name === HUM.text)
      .every((p) => p.start < line.start),
  ).toBe(true);
});

it("a sound another visitor stops is heard stopping by the listener, once, with nothing of who did it", async () => {
  const { post } = await radioDesk();
  const change = (kind: string, text: string, position: number) => ({
    kind: `sound-${kind}`,
    text,
    cause: position,
    position,
    sound: "A low hum",
    exit: "west",
  });
  const stop = change("stopped", "The hum breaks off.", 7);
  const before = answer(0, "Cave mouth", { people: [BO], heard: [HUM], sounds: [HUM.text] });
  const quiet = { people: [BO], heard: [], sounds: [] };
  const now = answer(0, "Cave mouth", { ...quiet, heardSince: [stop] });
  const { body } = await post("/radio", { answer: now, before });
  expect(body).toMatchObject({ sent: true, words: ["The hum breaks off."] });
  const line = body.transcript.find((l: { words?: string }) => l.words === stop.text);
  const hum = body.transcript.filter((l: { name?: string }) => l.name === HUM.text);
  expect(hum).toHaveLength(1);
  expect(hum[0].start).toBe(0);
  expect(hum[0].end).toBeCloseTo(line.start, 1);
  // Read again, it is told already.
  expect((await post("/radio", { answer: now, before: now })).body).toMatchObject({
    sent: false,
    why: "quiet",
  });
  // The listener's next act, even a refused one, tells first what they heard before it.
  const back = change("returned", "The hum is back.", 8);
  const refusal = { code: "locked", reason: "It is locked." };
  const later = { ...quiet, heard: [HUM], sounds: [HUM.text], heardSince: [stop, back] };
  const refused = await post("/radio", {
    answer: answer(0, "Cave mouth", { ...later, refusal }),
    before: now,
  });
  expect(refused.body.words).toEqual(["The hum is back.", "It is locked."]);
  const own = { ...change("stopped", "The hum dies.", 10), act: "light" };
  const acted = await post("/radio", {
    answer: answer(1, "Cave mouth", { ...later, changes: [own] }),
    before: now,
  });
  expect(acted.body.words).toEqual(["The hum is back.", "The hum dies."]);
});

it("a sound that stops as the visitor moves plays until the line that tells it; one left behind doesn't play", async () => {
  const { post, mixes } = await radioDesk();
  const ringing = { sound: "Ringing", text: "Ringing" };
  const stop = {
    kind: "sound-stopped",
    text: "Quiet.",
    cause: 1,
    act: "move",
    position: 3,
    sound: "Ringing",
  };
  const before = answer(1, "Cave mouth", { heard: [ringing, HUM], sounds: ["Ringing", HUM.text] });
  const now = answer(2, "Dry hall", { heard: [], sounds: [], changes: [stop] });
  const { body } = await post("/radio", { answer: now, before });
  expect(body.words).toEqual(["Dry hall: wet stone.", "Quiet."]);
  const line = body.transcript.find((l: { words?: string }) => l.words === "Quiet.");
  const heard = body.transcript.filter((l: { name?: string }) => l.name === "Ringing");
  expect(heard).toHaveLength(1);
  expect(heard[0].start).toBe(0);
  expect(heard[0].end).toBeCloseTo(line.start, 1);
  // No line tells of the hum: the visitor only walked away from it.
  expect(mixes[0]!.parts.some((p) => "name" in p && p.name === HUM.text)).toBe(false);
});

/** A turn in the shared space at the cave's mouth, as the client's record gives it. */
const mouth = (heard: object[], lines: object[] = []) => ({
  place: { id: "mouth", name: "Cave mouth", description: "Wet stone." },
  things: [],
  carried: [],
  heard,
  lines,
});
const told = (kind: "stopped" | "returned", text: string, exit?: string) => ({
  text,
  change: { kind: `sound-${kind}`, sound: "A low hum", ...(exit && { exit }) },
});

it("speaks every line of a long turn, each checked, one after another in one clip", async () => {
  const { post, calls } = await radioDesk();
  // More than the library speaks in one call.
  const lines = Array.from({ length: 40 }, (_, i) => told("stopped", `Tone ${i} stops.`, "west"));
  const before = mouth(lines.map(() => HUM));
  const { body } = await post("/radio", { world: mouth([], lines), before });
  expect(body.sent).toBe(true);
  expect(body.words).toEqual(lines.map(({ text }) => text));
  const spoken = body.transcript.filter((l: { words?: string }) => l.words !== undefined);
  expect(spoken.map(({ words }: { words: string }) => words)).toEqual(body.words);
  for (const [i, line] of spoken.slice(1).entries())
    expect(line.start).toBeCloseTo(spoken[i].end, 1);
  expect(calls.filter(({ kind }) => kind === "transcribe")).toHaveLength(40);
  // One hum of many alike from the west: it is heard until the last of them stops.
  const hums = body.transcript.filter((l: { name?: string }) => l.name === HUM.text);
  expect(hums).toHaveLength(1);
  expect(hums[0].end).toBeCloseTo(spoken[39].start, 1);
});

it("speaks a description longer than a line's check takes in pieces, each checked, with every word", async () => {
  const { post, calls } = await radioDesk();
  // Over 33 seconds in one voice: the check takes 30. The last sentence alone is over a piece.
  const description = `${"The passage bends and drips. ".repeat(35)}${"Écho ".repeat(32)}fades. Past it${" and on".repeat(60)}.`;
  const look = { ok: true, name: "Cave mouth", description, exits: [], entities: [] };
  const { body } = await post("/radio", { answer: answer(1, "Cave mouth", { look }) });
  expect(body.sent).toBe(true);
  expect(body.words).toEqual([description]);
  const spoken = body.transcript.filter((l: { words?: string }) => l.words !== undefined);
  expect(spoken.map(({ words }: { words: string }) => words).join(" ")).toBe(description);
  expect(spoken[0].words.endsWith("drips.")).toBe(true);
  for (const line of spoken) expect(Buffer.byteLength(line.words) * 30).toBeLessThanOrEqual(5_000);
  expect(calls.filter(({ kind }) => kind === "transcribe")).toHaveLength(spoken.length);
});

it("two sounds alike are each heard from their own side, and one stops without the other", async () => {
  const { post, mixes } = await radioDesk();
  const east = { sound: "A low hum", text: "A low hum comes from the east.", exit: "east" };
  const sides = async (path: string, body: object) => {
    await post(path, body);
    const { parts } = mixes.at(-1)!;
    // A sound is repeated in pieces, all from its one side.
    const hums = parts.flatMap((p) =>
      "name" in p && p.name.includes("hum") ? [[p.name, p.pan] as const] : [],
    );
    return [...new Map(hums)];
  };
  const both = [
    [east.text, 1],
    [HUM.text, -1],
  ];
  const before = mouth([east, HUM]);
  expect(await sides("/ambience", { world: before })).toEqual(both);
  expect(await sides("/ambience", { world: mouth([HUM]) })).toEqual([both[1]]);
  const now = mouth([HUM], [told("stopped", "One hum stops.", "east")]);
  expect((await sides("/radio", { world: now, before })).sort()).toEqual(both);
  const { transcript } = (await post("/radio", { world: now, before })).body;
  const span = (name: string) => transcript.find((l: { name?: string }) => l.name === name);
  const line = transcript.find((l: { words?: string }) => l.words !== undefined);
  expect(span(east.text).end).toBeCloseTo(line.start, 1);
  expect(span(HUM.text).end).toBeGreaterThan(line.end);
});

it("a sound that stops and starts between two looks is heard just while it sounded", async () => {
  const { post } = await radioDesk();
  const spans = async (heard: object[], changes: object[], earlier: object[]) => {
    const { body } = await post("/radio", { world: mouth(heard, changes), before: mouth(earlier) });
    const spoken = body.transcript.filter((l: { words?: string }) => l.words !== undefined);
    const lines = spoken.map(({ start }: { start: number }) => start);
    const hums = body.transcript.filter((l: { name?: string }) => l.name?.includes("hum"));
    const at = (time: number) => lines.findIndex((start: number) => Math.abs(start - time) < 0.06);
    return hums.map(({ start, end }: { start: number; end: number }) => [at(start), at(end)]);
  };
  const [stop, start] = [
    told("stopped", "It stops.", "west"),
    told("returned", "It is back.", "west"),
  ];
  // Heard at both looks: until the first line, then from the second to the end (no line's: -1).
  expect(await spans([HUM], [stop, start], [HUM])).toEqual([
    [-1, 0],
    [1, -1],
  ]);
  // Silent at both looks: from the first line to the second.
  expect(await spans([], [start, stop], [])).toEqual([[0, 1]]);
  // Moved on since it came back: it is followed from where it is heard now.
  const south = { sound: "A low hum", text: "A low hum comes from the south.", exit: "south" };
  expect(await spans([south], [stop, start], [HUM])).toEqual([
    [-1, 0],
    [1, -1],
  ]);
  // Back, and then out of the visitor's reach with no line telling when: not heard again.
  expect(await spans([], [stop, start], [HUM])).toEqual([[-1, 0]]);
});

it("a guest of the shared space hears it where the world's owner grants guests its media", async () => {
  const desk = await radioDesk();
  const world = await visitorWorld(desk, true);
  desk.client.sound(true);
  const turn = {
    look: decodeWorldLook({
      ...{ ok: true, spaceId: "cave.mouth", name: "Cave mouth", description: "Wet stone." },
      ...{ exits: [], entities: [] },
    }),
  };
  // Allowed to visitors alone, and whatever the guest's own token claims: nothing is asked for.
  await world.install(ALL);
  desk.client.useSettings(await world.read(ALL, "sound"));
  expect(await desk.client.worldTurn(turn).play).toBeNull();
  expect(await desk.client.worldPlace(turn)).toBeNull();
  expect(desk.asked).toEqual([]);
  // A grant to guests never widens what the world allows.
  await world.install(["voice", "ambient_sound"], ["voice", "ambient_sound", "picture"]);
  const settings = await world.read([], "both");
  expect(settings.media).toMatchObject({
    voice: { allowed: true },
    ambient_sound: { allowed: true },
    picture: { allowed: false, reason: "world_disallows" },
  });
  desk.client.useSettings({
    ...settings,
    mediaPass: await desk.recorded.worldPass("voice ambient_sound"),
  });
  expect(await desk.client.worldTurn(turn).play).toMatchObject({ madeBy: "ai" });
  expect(await desk.client.worldPlace(turn)).toMatchObject({ type: "audio/mpeg" });
});
