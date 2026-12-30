// test-tier: 1 (30s)
// test-reason: Makes a whole comic and radio play
// test-seconds: 4
// test-claim: No image or speech model is sent a player's name: comics and radio plays call players visitors, while captions and transcripts keep their names.
import { fitCaption } from "@clockgrove/contracts";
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
import { ambience, answer, art, files } from "./fixture.mjs";

const look = await parseLook(ambience.look, async (path) => Buffer.from(files[path], "base64"));
const holder = { world: "w", holder: "v" };
const { signal } = new AbortController();
const shelf = { read: async () => undefined, put: async () => undefined };
const making = {
  painter: { model: "openai/gpt-image-2.6-sunburst", maxMicrousd: 300000 },
  reader: { maxMicrousd: 30000 },
  sound: { model: "elevenlabs/eleven-text-to-sound-v3", maxMicrousd: 20000 },
  speech: { maxMicrousd: 5000 },
  check: { maxMicrousd: 20000 },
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

test("labels a living world's visitors in its strip and keeps its residents' names", async () => {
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

test("letters a private game's chain with a visitor and keeps the name in its captions", async () => {
  const [Chair, Hammer, Ada] = ["Chair", "Hammer", "Ada"];
  const hit = (outcome) => ({
    kind: "change",
    thing: Chair,
    act: "Ada hit the Chair with the Hammer.",
    before: "The Chair was whole.",
    outcome,
    things: [Hammer, Chair],
    people: [Ada],
  });
  const now = "The board is here. It is whole.";
  const chain = {
    gameId: "g",
    guestId: "v",
    thing: "board",
    steps: [
      hit("The Chair cracked."),
      hit("The Chair broke."),
      { kind: "now", thing: "board", text: now },
    ],
  };
  const captions = [
    "Ada hit the Chair with the Hammer. The Chair cracked.",
    "Ada hit the Chair with the Hammer. The Chair broke.",
    now,
  ];
  const blow = [
    { kind: "person", words: "visitor" },
    { kind: "thing", words: Hammer },
    { kind: "thing", words: Chair },
  ];
  const panels = captions.map((caption, index) => ({
    caption: caption.replace(Ada, "visitor"),
    mystery: false,
    pieces: index < 2 ? blow : [{ kind: "thing", words: "board" }],
  }));
  const { calls, factory } = recordedMakers([{ panels: board }, { panels }]);
  const strips = createWhyStrips({ factory, look, shelf });
  expect(await strips.strip(holder, chain, signal)).toMatchObject({ painted: true, captions });
  expect(calls[1].prompt).toContain('caption "visitor hit the Chair with the Hammer.');
  expect(JSON.stringify(calls)).not.toMatch(/\bAda\b/u);
});

/** The words a turn's transcript tells, and what its voices were asked to say. */
async function spoken(body) {
  const { calls, factory } = recordedMakers();
  const mixes = [];
  const mixer = localMixer();
  const radio = createRadio({
    factory: {
      ...factory,
      checkLine: async ({ words }) => ({
        ok: true,
        value: words === "visitor opens Gate." ? "mismatch" : "pass",
      }),
      async reread(line, options) {
        expect(line).not.toHaveProperty("shown");
        const retry = await factory.speak([line], options);
        return retry.ok ? { ok: true, value: retry.value[0] } : retry;
      },
    },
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
  expect(await radio.play(holder, body, signal)).toMatchObject({ sent: true });
  return {
    calls,
    told: mixes.flatMap(({ words }) => words ?? []),
    asked: calls.map(({ prompt }) => prompt),
  };
}

test("still paints a caption that its visitors' labels make too long", async () => {
  const long = "Bo waves. " + "Bo hums. ".repeat(20) + "Bo sits.";
  expect(long.length).toBeLessThanOrEqual(200);
  const moments = [{ caption: long }, { caption: "Two." }, { caption: "Three." }];
  const lettered = "visitor waves. " + "visitor hums. ".repeat(13).trim() + "…";
  expect(lettered.length).toBeLessThanOrEqual(200);
  const { calls, factory } = recordedMakers([
    { panels: board },
    { panels: [seen(lettered), seen("Two."), seen("Three.")] },
  ]);
  const made = await createWhyStrips({ factory, look, shelf }).strip(
    holder,
    { world: "w", visitor: "v", moments, visitors: ["Bo"] },
    signal,
  );
  expect(made).toMatchObject({ painted: true, captions: [long, "Two.", "Three."] });
  expect(JSON.stringify(calls)).not.toMatch(/\bBo\b/u);
});

test("cuts a caption before a name it would divide", () => {
  const words = "tide ".repeat(39);
  expect(fitCaption(`${words}Ada Lovelace waves.`, ["Ada  Lovelace"])).toBe(words.trim() + "…");
  expect(fitCaption(`${words}Ada Lovelace waves.`)).toBe(`${words}Ada…`);
  expect(fitCaption("字".repeat(300))).toBe("字".repeat(199) + "…");
});

test("gives no voice a player's name, there or not, and keeps it in the transcript", async () => {
  const speaker = { name: "Ada", kind: "visitor" };
  const world = {
    place: { id: "hall", name: "Dry hall", description: "A dry hall." },
    things: [{ id: "key", name: "Key" }],
    carried: [],
    people: ["Ada"],
    heard: [],
    lines: [{ text: "Ada opens Gate." }, { text: "Take Key, Ada's friend.", speaker }],
  };
  const { calls, told, asked } = await spoken({ world });
  expect(told).toEqual([
    "A dry hall.",
    "Here: Ada, Key.",
    "Ada opens Gate.",
    "Take Key, Ada's friend.",
  ]);
  expect(asked).toEqual([
    "A dry hall.",
    "Here: visitor, Key.",
    "visitor opens Gate.",
    "Take Key, visitor's friend.",
    "visitor opens Gate.",
  ]);
  expect(JSON.stringify(calls)).not.toMatch(/\bAda\b/u);
  // Ada has left the hall, and a resident there still names her.
  const warning = "Keeper calls out. “Ada took the hammer. Watch them.”";
  const left = { world: { ...world, people: [], lines: [{ text: warning }] }, visitors: ["Ada"] };
  const warned = await spoken(left);
  expect(warned.told.at(-1)).toBe(warning);
  expect(warned.asked.at(-1)).toBe(warning.replace("Ada", "visitor"));
});

test("gives no voice a player's name from a private game's answer", async () => {
  const ada = { id: "ada", name: "Ada", kind: "visitor" };
  const { told, asked } = await spoken({
    answer: { ...answer, people: [ada], observation: "Ada points at Key. Bo is away." },
    visitors: ["Bo"],
  });
  expect(told).toContain("Ada points at Key. Bo is away.");
  expect(asked).toContain("visitor 1 points at Key. visitor 2 is away.");
  expect(asked.join()).not.toMatch(/\b(?:Ada|Bo)\b/u);
});
