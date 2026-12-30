// test-tier: 0
// test-seconds: 4
// test-claim: No image or speech model is sent a player's name: comics and radio plays call players visitors, while captions and transcripts keep their names.
import { expect, test } from "vitest";
import wavefile from "wavefile";
import { assetgroveMaker, localMixer } from "../src/adapters/assetgrove.ts";
import { budget } from "../src/budget.ts";
import { makingJobs } from "../src/making.ts";
import { parseLook } from "../src/picture/look.ts";
import { createWhyStrips } from "../src/picture/why-strip.ts";
import { createRadio } from "../src/radio/play.ts";
import { readySet, soundSource } from "../src/radio/set.ts";
import { readMaking } from "../src/settings.ts";
import { ambience, art, files } from "./fixture.mjs";

const look = await parseLook(ambience.look, async (path) => Buffer.from(files[path], "base64"));
const holder = { world: "w", holder: "v" };
const { signal } = new AbortController();
const shelf = { read: async () => undefined, put: async () => undefined };
const making = {
  painter: { model: "openai/gpt-image-2.6-sunburst", maxMicrousd: 300000 },
  reader: { maxMicrousd: 30000 },
  sound: { model: "elevenlabs/eleven-text-to-sound-v3", maxMicrousd: 20000 },
  speech: { maxMicrousd: 5000 },
  check: { maxMicrousd: 544 },
};
const wav = new wavefile.WaveFile();
wav.fromScratch(
  1,
  24000,
  "32f",
  Float32Array.from(
    { length: 24000 },
    (_, i) => Math.sin(i / 10) * (0.5 + 0.4 * Math.sin(i / 900)),
  ),
);

/** The factory on Assetgrove's own library, with recorded answers in place of its paid provider. */
function recordedMakers(readings = []) {
  const calls = [];
  const account = budget(1000000);
  const maker = assetgroveMaker({
    ...readMaking(JSON.stringify(making)),
    bill: account.bill,
    apiKey: "offline-key",
    provider: async (call) => {
      calls.push(call);
      const requestId = "recording";
      if (call.kind === "vision")
        return { requestId, costUsd: 0.002, text: JSON.stringify(readings.shift()) };
      if (call.kind === "speech")
        return {
          requestId,
          costUsd: 0.001,
          media: { mediaType: "audio/wav", bytes: wav.toBuffer() },
        };
      return {
        requestId,
        costUsd: 0.04,
        media: { mediaType: "image/png", bytes: Buffer.from(art.painting.media.base64, "base64") },
      };
    },
  });
  const jobs = makingJobs(
    maker,
    account.paid,
    () => false,
    () => false,
    new Set(),
  );
  const factory = {
    ...jobs,
    maxSpeechBytes: maker.maxSpeechBytes,
    makers: () => ({ painter: making.painter.model, reader: "reader", speaks: true }),
    countPainting: () => undefined,
  };
  return { calls, factory };
}

test("labels a living world's visitors in its strip and keeps its residents' names", async () => {
  const person = (words) => ({ kind: "person", words });
  const thing = (words) => ({ kind: "thing", words });
  const seen = (caption, ...pieces) => ({
    caption,
    mystery: false,
    pieces: pieces.length ? pieces : "nothing",
  });
  const board = [
    seen("Ann hit the Jar with the Spoon.", person("Ann"), thing("Jar"), thing("Spoon")),
    { caption: "Something happened that you didn't see.", mystery: true, pieces: "nothing" },
    seen("The Lid is here. It is marked.", thing("Lid")),
  ];
  const moments = [
    { caption: "Hello, Mara.", speaker: "Ada", kind: "visitor" },
    { caption: "Mind the step, Ada.", speaker: "Mara", kind: "inhabitant" },
    { caption: "Bo rings Adam's bell." },
  ];
  const { calls, factory } = recordedMakers([
    { panels: board },
    {
      panels: [
        seen("Hello, Mara.", person("visitor 1")),
        seen("Mind the step, visitor 1.", person("Mara")),
        seen("visitor 2 rings Adam's bell."),
      ],
    },
  ]);
  const made = await createWhyStrips({ factory, look, shelf }).strip(
    holder,
    { world: "w", visitor: "v", moments, visitors: ["Ada", "Bo"] },
    signal,
  );
  expect(made).toMatchObject({ painted: true, captions: moments.map(({ caption }) => caption) });
  expect(calls.map(({ kind }) => kind)).toEqual(["vision", "image", "vision"]);
  expect(JSON.stringify(calls[1])).toContain("Mind the step, visitor 1.");
  expect(JSON.stringify(calls)).not.toMatch(/\b(?:Ada|Bo)\b/u);
});

test("gives no voice a player's name and keeps it in the transcript", async () => {
  const { calls, factory } = recordedMakers();
  const speaker = { name: "Ada", kind: "visitor" };
  const world = {
    place: { id: "hall", name: "Dry hall", description: "A dry hall." },
    things: [{ id: "key", name: "Key" }],
    carried: [],
    people: ["Ada"],
    heard: [],
    lines: [{ text: "Ada opens Gate." }, { text: "Take Key, Ada's friend.", speaker }],
  };
  const mixes = [];
  const mixer = localMixer();
  const radio = createRadio({
    factory: { ...factory, checkLine: async () => ({ ok: true, value: "pass" }) },
    look,
    mixer: {
      ...mixer,
      mix(parts, ...rest) {
        mixes.push(...parts);
        return mixer.mix(parts, ...rest);
      },
    },
    sounds: soundSource(readySet(), factory, shelf),
    shelf,
  });
  const played = await radio.play(holder, { world }, signal);
  expect(played).toMatchObject({ sent: true });
  expect(mixes.flatMap(({ words }) => words ?? [])).toEqual([
    "A dry hall.",
    "Here: Ada, Key.",
    "Ada opens Gate.",
    "Take Key, Ada's friend.",
  ]);
  expect(calls.map(({ prompt }) => prompt)).toEqual([
    "A dry hall.",
    "Here: visitor, Key.",
    "visitor opens Gate.",
    "Take Key, visitor's friend.",
  ]);
  expect(JSON.stringify(calls)).not.toMatch(/\bAda\b/u);
});
