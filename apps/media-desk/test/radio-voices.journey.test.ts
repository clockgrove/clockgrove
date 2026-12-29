// test-tier: 1 (30s)
// test-reason: Starts a server
// test-seconds: 12
// test-claim: A look file gives its narrator and characters any stock voice Assetgrove takes a delivery
//  for, with words for how lines are said and more for the dark, beside the four styles; any other voice,
//  and a delivery its model takes none of, is refused when the file is read; such lines are checked,
//  labelled, kept and charged as any are, and a changed voice or delivery is a new clip.
import { afterEach, expect, it } from "vitest";
import { answer, closeRadioDesks, lookWith, RADIO, radioDesk } from "./radio-desk.js";

// Opt-in: one line through the real gateway, on the desk's own key. `pnpm test` never sets
// CLOCKGROVE_MODEL_LIVE.
const live = process.env.CLOCKGROVE_MODEL_LIVE === "1";
const GEMINI = "google/gemini-3.8-flash-tts";
const FIRE = "a weathered storyteller by a fire, low and dry";
const DARK = "quiet and close, unhurried, slightly wary";
const CHARON = { model: GEMINI, voice: "Charon", delivery: FIRE, dark: DARK };
const VOICED = {
  ...RADIO,
  narrator: CHARON,
  voices: {
    Mara: { model: GEMINI, voice: "Kore" },
    Finn: { model: GEMINI, voice: "Puck", dark: "a whisper" },
    Wren: { model: GEMINI, voice: "Zephyr", delivery: "shouted over the wind" },
    Tove: { model: "deepgram/aura-2", voice: "apollo" },
    ...Object.fromEntries(["luna", "orion", "thalia"].map((id) => [id, id])),
  },
};
const says = (name: string) => ({
  speaker: { id: name, name, kind: "inhabitant" },
  text: `${name} speaks.`,
});

afterEach(closeRadioDesks);

it("speaks in every stock voice, each with its delivery, and another in the dark", async () => {
  const { calls, post, desk } = await radioDesk({ radio: VOICED });
  const spoken = () =>
    calls
      .splice(0)
      .filter(({ kind }) => kind === "speech")
      .map(({ route, voice, delivery }) => [route.model, voice?.id, voice?.settings, delivery])
      .sort();
  const normal = { speed: 1 };
  const speech = Object.keys(VOICED.voices).map(says);
  const lit = await post("/radio", { answer: answer(1, "Dry hall", { speech }) });
  expect(lit.body).toMatchObject({ sent: true, madeBy: "ai", label: "Made by AI." });
  expect(calls.filter(({ kind }) => kind === "transcribe")).toHaveLength(8);
  // Eight lines of 1,000 µUSD and eight checks of 200, all from the owner's budget.
  expect(desk.counts().spentMicrousd).toBe(9_600);
  expect(spoken()).toEqual([
    ...["apollo", "luna", "orion", "thalia"].map((id) => [
      "deepgram/aura-2",
      id,
      normal,
      undefined,
    ]),
    [GEMINI, "Charon", normal, FIRE],
    [GEMINI, "Kore", normal, undefined],
    [GEMINI, "Puck", normal, undefined],
    [GEMINI, "Zephyr", normal, "shouted over the wind"],
  ]);
  const inDark = [
    [GEMINI, "Charon", normal, `${FIRE}, ${DARK}`],
    [GEMINI, "Puck", normal, "a whisper"],
  ];
  const finn = { speech: [says("Finn")] };
  await post("/radio", { answer: answer(2, "Darkness", { ...finn, light: "dark" }) });
  expect(spoken()).toEqual(inDark);
  // The shared space gives no light: its look at the dark has these words.
  const world = {
    place: { id: "hall", name: "Darkness", description: "It is too dark to see." },
    ...{ things: [], carried: [], heard: [] },
    lines: [{ text: "Finn speaks.", speaker: { name: "Finn", kind: "inhabitant" } }],
  };
  await post("/radio", { world });
  expect(spoken()).toEqual(inDark);
  // A slow delivery stays within the check's 30 seconds: its lines are shorter.
  const description = "The passage bends and drips. ".repeat(10).trim();
  const look = { ok: true, name: "Dry hall", description, exits: [], entities: [] };
  await post("/radio", { answer: answer(3, "Dry hall", { look }) });
  const lines = calls.filter(({ kind }) => kind === "speech").map(({ prompt }) => prompt);
  expect(lines.map(({ length }) => length)).toEqual([173, 115]);
  expect(lines.join(" ")).toBe(description);
});

it("refuses any voice that is no stock voice, and a delivery its model takes none of, saying why", async () => {
  const choices =
    "deepgram/aura-2: luna, thalia, orion, apollo; google/gemini-3.8-flash-tts: Charon, Kore, Puck, Zephyr";
  const styles = `must be one of the voice styles of deepgram/aura-2 by name or { "model", "voice" }. Stock voices: ${choices}`;
  const none = `can't be given, because deepgram/aura-2 takes no delivery; ${GEMINI} does`;
  const tts = { model: "deepgram/aura-2", voice: "luna" };
  for (const [narrator, why] of [
    ["unavailable", `: ${styles}`],
    ["Charon", `: ${styles}`],
    [{ sample: "mara.wav" }, ".sample: is not a look file field"],
    [{ ...CHARON, sample: "mara.wav" }, ".sample: is not a look file field"],
    [
      { model: "elevenlabs/clone", voice: "Mara" },
      `.model: must be one of: deepgram/aura-2, ${GEMINI}. Stock voices: ${choices}`,
    ],
    [
      { ...CHARON, voice: "voice_clone_1" },
      `.voice: must be one of the stock voices of ${GEMINI}: Charon, Kore, Puck, Zephyr`,
    ],
    [{ ...tts, delivery: FIRE }, `.delivery: ${none}`],
    [{ ...tts, dark: DARK }, `.dark: ${none}`],
    [{ ...CHARON, delivery: " " }, ".delivery: must be text of 1 to 500 characters"],
  ])
    await expect(lookWith({ ...RADIO, narrator })).rejects.toThrow(
      new Error(`look.json radio.narrator${why}`),
    );
});

it("makes a new clip when a voice or a delivery changes, and keeps each", async () => {
  const now = { answer: answer(1, "Dry hall") };
  const first = await radioDesk({ radio: VOICED });
  const { body } = await first.post("/radio", now);
  const asked = async (narrator: unknown) => {
    const desk = await radioDesk({ kept: first.kept, radio: { ...VOICED, narrator } });
    const again = await desk.post("/radio", now);
    expect(again.body.sent).toBe(true);
    return desk.calls.filter(({ kind }) => kind === "speech").length;
  };
  expect(body.sent).toBe(true);
  expect(await asked(CHARON)).toBe(0);
  expect(await asked({ ...CHARON, voice: "Kore" })).toBe(1);
  expect(await asked({ ...CHARON, delivery: "bright and quick" })).toBe(1);
  expect(await asked({ ...CHARON, delivery: "bright and quick" })).toBe(0);
});

it("sends no clip of a directed line heard as other words, nor one past the budget", async () => {
  const now = { answer: answer(1, "Dry hall") };
  const heard = { "Dry hall: wet stone.": { clear: true, transcript: "Low and dry, wet stone." } };
  const misread = await radioDesk({ radio: VOICED, heard });
  expect((await misread.post("/radio", now)).body).toMatchObject({ sent: false, why: "check" });
  const poor = await radioDesk({ radio: VOICED, budget: 4_000 });
  expect((await poor.post("/radio", now)).body).toMatchObject({ sent: false, why: "budget" });
  expect(poor.calls).toEqual([]);
});

it.runIf(live)("live: one line in Charon's voice with a delivery passes its check", async () => {
  const liveKey = process.env.AI_GATEWAY_API_KEY;
  if (!liveKey) throw new Error("The live line needs AI_GATEWAY_API_KEY");
  const { post, desk } = await radioDesk({ radio: VOICED, liveKey, speechMicrousd: 50_000 });
  const description = "The lantern burns low, and the passage bends to the east.";
  const look = { ok: true, name: "Dry hall", description, exits: [], entities: [] };
  const { body } = await post("/radio", { answer: answer(1, "Dry hall", { look }) });
  const { audio, ...told } = body;
  console.log(JSON.stringify({ ...told, spentMicrousd: desk.counts().spentMicrousd }));
  expect(told).toMatchObject({ sent: true, madeBy: "ai", words: [description] });
  expect(audio.length).toBeGreaterThan(0);
});
