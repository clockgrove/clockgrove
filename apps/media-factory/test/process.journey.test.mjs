// test-tier: 1
// test-seconds: 44
// test-claim: The four media jobs exchange one frame with an isolated caller and enforce its spending limit. The painting command sends the light rules and rejects misread scenes with safe diagnostics.
// test-reason: Each case starts a fresh Node process and some load native codecs and mix audio.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import sharp from "sharp";
import { test } from "vitest";
import wavefile from "wavefile";
import { ambience, answer, art, command, file, files, ink } from "./fixture.mjs";

const making = {
  painter: { model: "openai/gpt-image-2.6-sunburst", maxMicrousd: 300000 },
  reader: { maxMicrousd: 30000 },
  sound: { model: "elevenlabs/eleven-text-to-sound-v3", maxMicrousd: 20000 },
  speech: { maxMicrousd: 5000 },
  check: { maxMicrousd: 20000 },
};
const paid = { making, limitMicrousd: 360000 };
const policy = {
  mode: "open",
  keep: "file",
  filters: { hate: false, violence: false, words: null },
  judge: { model: "recorded", input: 1, output: 2 },
  limitMicrousd: 3000,
};
const photo = {
  ...policy,
  kind: "photo",
  allowUnmatchedPhotos: true,
  describe: { model: "recorded", inputMicrousdPerToken: 1, outputMicrousdPerToken: 2 },
};
const sound = {
  ...policy,
  kind: "sound",
  transcribe: "deepgram/nova-3",
  billing: { kind: "duration", microusdPerMinute: 1000 },
};
async function invoke(job, body, bytes = Buffer.alloc(0), recording, readings) {
  const env = { PATH: process.env.PATH };
  if (recording === "isolated")
    env.NODE_OPTIONS =
      "--permission --allow-fs-read=* --allow-addons --allow-worker --allow-child-process --import=" +
      new URL("no-listen.mjs", import.meta.url).href;
  else if (recording) {
    env.NODE_OPTIONS = "--import=" + new URL("preload.mjs", import.meta.url).href;
    env.RECORDING = recording;
    if (readings)
      env.READINGS = JSON.stringify([
        art.readings.board,
        ...readings.map((value) => JSON.stringify(value)),
      ]);
    env.AI_GATEWAY_API_KEY = randomUUID();
    if (body.kind === "photo")
      Object.assign(env, {
        AWS_ACCESS_KEY_ID: randomUUID(),
        AWS_SECRET_ACCESS_KEY: randomUUID(),
        AWS_REGION: "us-east-1",
        ANTHROPIC_API_KEY: randomUUID(),
      });
  }
  const start = performance.now();
  const task = promisify(execFile)(command, [job], {
    env,
    encoding: "buffer",
    maxBuffer: 16 * 1024 * 1024,
  });
  task.child.stdin.end(Buffer.concat([Buffer.from(JSON.stringify(body) + "\n"), bytes]));
  const { stdout, stderr } = await task;
  const ms = Math.round(performance.now() - start);
  const end = stdout.indexOf(10);
  assert.ok(end > 0);
  const meta = JSON.parse(stdout.subarray(0, end));
  const calls = stderr
    .toString()
    .split("\n")
    .filter((line) => line.startsWith("CALL "))
    .map((line) => line.slice(5));
  return { meta, bytes: stdout.subarray(end + 1), stdout, stderr: stderr.toString(), calls, ms };
}
function fails(name) {
  return (error) => error.code !== 0 && error.stdout.length === 0 && error.stderr.includes(name);
}
test("framing, timing and repeatable drawing", async () => {
  const read = (name) => readFileSync(new URL(name, import.meta.url), "utf8");
  const guide = read("../docs/commands.md");
  for (const job of ["draw", "paint", "sound", "check"])
    assert.ok(guide.includes('"$media" ' + job));
  const docker = read("../Dockerfile");
  assert.match(docker, /^ENTRYPOINT \["\/clockgrove\/apps\/media-factory\/clockgrove-media"\]$/m);
  assert.doesNotMatch(docker, /^(EXPOSE|CMD) /m);
  const start = await invoke("draw", {});
  assert.deepEqual(start.meta, { error: "invalid" });
  const draw = await invoke("draw", { answer });
  console.log("Startup through invalid draw", start.ms, "ms. One PNG", draw.ms, "ms.");
  assert.equal(
    draw.meta.alt,
    "You are in Long cave, in the light. Ways out: north to Bat hall. Here: Coin, Coin, Rope. You carry: Lantern (lit). With you: no one.",
  );
  assert.equal((await sharp(draw.bytes).metadata()).format, "png");
  assert.deepEqual((await invoke("draw", { answer }, undefined, "isolated")).stdout, draw.stdout);
  await assert.rejects(invoke("draw", { answer }, Buffer.from("extra")), fails("file"));
});
test.concurrent("reader distinguishes sky light from a lamp alone", async () => {
  const rules = [
    "daylight: Sky light seen directly or entering through a window or opening, even with lamps or fires.",
    "illuminated: Lamp or fire light only. The lamp may be outside the picture: ground, walls or rock near the viewer show their colours and the rest fades to black.",
    "dark: Neither source gives light, so nothing of the place can be seen.",
    "Daylit window with a lit lantern: daylight.",
    "Daylit window with an unlit lantern: daylight.",
    "Lit lantern alone: illuminated.",
  ];
  const result = await invoke("paint", { answer, ...paid }, undefined, "prompts");
  const prompts = result.stderr.split("\n").filter((line) => line.startsWith("PROMPT "));
  assert.equal(prompts.length, 2);
  for (const line of prompts) assert.ok(JSON.parse(line.slice(7)).includes(rules.join("\n")));
});

test.concurrent("dark and bright paintings cannot substitute for each other", async () => {
  const cave = JSON.parse(art.readings.cave);
  const dark = await invoke(
    "paint",
    { answer: { ...answer, light: "dark" }, ...paid },
    undefined,
    "clear",
  );
  assert.deepEqual([dark.meta.painted, dark.meta.why, dark.calls], [false, "dark", []]);
  const bright = await invoke("paint", { answer, ...paid }, undefined, "clear", [
    { ...cave, light: "dark" },
  ]);
  assert.deepEqual([bright.meta.painted, bright.meta.why], [false, "mismatch"]);
});

test.concurrent("refusal records identify changed facts when pieces move", async () => {
  const cave = JSON.parse(art.readings.cave);
  const way = cave.pieces.find((piece) => piece.kind === "way");
  way.kind = "thing";
  const holders = [
    { id: "a", name: "Arch" },
    { id: "b", name: "Box" },
  ];
  const lamps = holders.map((container, i) => ({
    id: "lamp" + i,
    name: "Lamp",
    container,
    lit: i === 0,
  }));
  const hut = {
    ...answer,
    turn: answer.turn + 1,
    light: "daylight",
    look: {
      ...answer.look,
      name: "Hut",
      exits: [],
      entities: [...holders, ...lamps].map((entity) => ({ ...entity, description: "A thing." })),
    },
  };
  const bothOut = {
    light: "daylight",
    pieces: [
      { kind: "place", words: "Hut" },
      { kind: "thing", words: "Arch" },
      { kind: "thing", words: "Box" },
      { kind: "thing", words: "Lamp", holder: "Arch", lit: false },
      { kind: "thing", words: "Lamp", holder: "Box", lit: false },
    ],
  };
  const mislabelled = JSON.parse(art.readings.cave);
  mislabelled.pieces.find((piece) => piece.kind === "way").words = "Private lettering";
  const result = await invoke(
    "paint",
    { ...paid, limitMicrousd: 1080000, panels: [answer, hut, { ...answer, turn: hut.turn + 1 }] },
    undefined,
    "clear",
    [cave, bothOut, mislabelled],
  );
  assert.deepEqual(
    result.meta.panels.map((panel) => panel.painted),
    [false, false, false],
  );
  assert.deepEqual(
    result.stderr.split("\n").filter((line) => line.startsWith("clockgrove-media:")),
    [
      "clockgrove-media: painting refused fact=kind expected=way read=thing",
      "clockgrove-media: painting refused fact=lit expected=true read=false",
      "clockgrove-media: painting refused fact=words expected=present read=different",
    ],
  );
});

const cases = [
  [
    "style, strip and notebook",
    async () => {
      const styled = await invoke("draw", {
        answer: JSON.parse(file("pictures/answers.json")).ada[0],
        look: ink,
        files,
        format: "jpeg",
      });
      const info = await sharp(styled.bytes).metadata();
      assert.deepEqual([info.width, info.height, info.format], [640, 488, "jpeg"]);
      const strip = await invoke("draw", {
        panels: Array.from({ length: 6 }, (_, turn) => ({ ...answer, turn })),
        format: "webp",
      });
      assert.equal(strip.meta.panels.length, 6);
      let offset = 0;
      for (const panel of strip.meta.panels) {
        assert.equal(
          (await sharp(strip.bytes.subarray(offset, offset + panel.length)).metadata()).format,
          "webp",
        );
        offset += panel.length;
      }
      assert.equal(offset, strip.bytes.length);
      const board = await invoke("draw", {
        notebook: {
          version: 1,
          entries: [
            { kind: "perceived", heard: true, eventId: "b", at: "2", about: [], text: "Steps." },
          ],
        },
      });
      assert.equal(board.meta.alt, "Notebook\nHeard · Steps.");
      assert.equal((await sharp(board.bytes).metadata()).format, "png");
    },
  ],
  [
    "painting, qualification and fallback",
    async () => {
      const good = await invoke("paint", { answer, ...paid }, undefined, "clear");
      assert.equal(good.meta.qualifiedReader, "google/gemini-3-flash");
      assert.equal(good.meta.spentMicrousd, 44000);
      assert.ok(good.meta.painted && good.bytes.includes("trainedAlgorithmicMedia"));
      const skip = await invoke(
        "paint",
        { answer, ...paid, qualifiedReader: good.meta.reader },
        undefined,
        "skip",
      );
      assert.equal(skip.meta.spentMicrousd, 42000);
      assert.equal(skip.meta.painted, true);
      const strip = await invoke(
        "paint",
        { ...paid, limitMicrousd: 720000, panels: [answer, { ...answer, turn: answer.turn + 1 }] },
        undefined,
        "clear",
      );
      assert.deepEqual(
        strip.meta.panels.map((p) => p.painted),
        [true, true],
      );
      assert.equal(strip.meta.spentMicrousd, 86000);
      const chain = {
        world: "w",
        visitor: "v",
        moments: Array.from({ length: 3 }, () => ({ caption: "tide ".repeat(60) })),
      };
      const long = await invoke("paint", { chain, ...paid }, undefined, "clear");
      assert.deepEqual([long.meta.why, long.meta.spentMicrousd, long.calls], ["failed", 0, []]);
      const wrong = await invoke("paint", { answer, ...paid }, undefined, "wrong");
      assert.equal(wrong.meta.painted, false);
      assert.ok(wrong.meta.why);
      assert.deepEqual(
        wrong.stderr.split("\n").filter((line) => line.startsWith("clockgrove-media:")),
        ["clockgrove-media: painting refused fact=number expected=2 read=3"],
      );
      assert.deepEqual(wrong.bytes, (await invoke("draw", { answer })).bytes);
    },
  ],
  [
    "preflight, lost answers and named settings",
    async () => {
      const low = await invoke(
        "paint",
        { answer, ...paid, limitMicrousd: 301999 },
        undefined,
        "clear",
      );
      assert.equal(low.meta.why, "budget");
      assert.equal(low.meta.spentMicrousd, 2000);
      assert.deepEqual(low.calls, ["vision"]);
      const lost = await invoke("paint", { answer, ...paid }, undefined, "lost");
      assert.equal(lost.meta.spentMicrousd, "unknown");
      await assert.rejects(invoke("paint", { answer, ...paid }), fails("AI_GATEWAY_API_KEY"));
      await assert.rejects(
        invoke("paint", { answer, ...paid, making: { ...making, check: { maxMicrousd: 1 } } }),
        fails("making check"),
      );
    },
  ],
  [
    "place, ambience, play and checked line",
    async () => {
      const wav = new wavefile.WaveFile();
      wav.fromScratch(
        1,
        24000,
        "16",
        Int16Array.from({ length: 240000 }, (_, i) => Math.round(8000 * Math.sin(i / 10))),
      );
      const sounds = Object.fromEntries(
        ["dark", "daylight", "illuminated"].map((light) => ["light." + light, light + ".wav"]),
      );
      const clip = await invoke("sound", {
        kind: "clip",
        answer,
        look: { ...ink, sounds },
        files: {
          ...files,
          ...Object.fromEntries(
            Object.values(sounds).map((name) => [
              name,
              Buffer.from(wav.toBuffer()).toString("base64"),
            ]),
          ),
        },
      });
      assert.equal(clip.meta.transcript[0].words, "You are in Long cave, in the light.");
      assert.ok(clip.bytes.length);
      const bed = await invoke("sound", ambience);
      assert.equal(bed.meta.transcript[0].name, "Long cave: wind.");
      assert.deepEqual(bed.stdout, (await invoke("sound", ambience)).stdout);
      const play = await invoke(
        "sound",
        { ...ambience, ...paid, kind: "play" },
        undefined,
        "clear",
      );
      assert.ok(
        play.meta.sent &&
          play.bytes.length &&
          JSON.stringify(play.meta.transcript).includes("Rock."),
        JSON.stringify(play.meta),
      );
      const line = await invoke(
        "sound",
        { kind: "line", words: "Rock.", voice: "luna", ...paid },
        undefined,
        "clear",
      );
      assert.ok(line.meta.checked && line.bytes.includes("WAVE"));
      assert.equal(line.meta.spentMicrousd, 1200);
    },
  ],
  [
    "photo checks and opt-in",
    async () => {
      const image = await sharp({
        create: { width: 64, height: 64, channels: 3, background: "red" },
      })
        .png()
        .toBuffer();
      const off = await invoke("check", { ...photo, allowUnmatchedPhotos: false }, image);
      assert.equal(off.meta.category, "photos-off");
      const refused = await invoke("check", photo, image, "bank-card");
      assert.equal(refused.meta.category, "bank-card");
      assert.deepEqual(refused.calls, ["classify"]);
      const result = await invoke("check", photo, image, "clear");
      assert.deepEqual(result.calls, ["classify", "describe", "judge"]);
      assert.equal(
        result.meta.words,
        "A red bicycle leans against a stone wall beside a pot of yellow flowers.",
      );
      assert.equal((await sharp(result.bytes).metadata()).format, "jpeg");
    },
  ],
  [
    "recording, words alone and author report",
    async () => {
      const input = file("voice-memo.m4a");
      const result = await invoke("check", sound, input, "clear");
      assert.deepEqual(result.calls, ["transcribe", "judge"]);
      assert.equal(result.meta.words, "Meet me by the old mill when the bell rings.");
      assert.ok(result.bytes.includes("ftyp"));
      const words = await invoke("check", { ...sound, keep: "words" }, input, "clear");
      assert.equal(words.bytes.length, 0);
      assert.equal(words.meta.spentMicrousd, 830);
      const unbilled = await invoke("check", sound, input, "unbilled");
      assert.equal(unbilled.meta.spentMicrousd, "unknown");
      assert.equal(words.meta.words, result.meta.words);
      const report = await invoke("check", { ...policy, kind: "filters" }, undefined, "clear");
      assert.ok(report.meta.report.violence.examples > 0);
      assert.deepEqual(report.meta.report.violence.unjudged, []);
    },
  ],
];
for (const [name, run] of cases) test.concurrent(name, run);
