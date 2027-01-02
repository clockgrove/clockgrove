// test-tier: 0
// test-seconds: 2
// test-claim: Offline deployment and local startup reject unreadable factory inputs and retain the published asset digest.
import { AssertionError } from "node:assert";
import { createRequire } from "node:module";
import { expect, it } from "vitest";
import { file, files, ink } from "../../apps/media-factory/test/fixture.mjs";
import { localFactory } from "../../infra/media-factory.ts";
import { factoryDeployment } from "../../scripts/ci/media-factory-deploy.mjs";

const font = "fonts/Regular.ttf";
const missing = [
  [
    { look: { ...ink, pieces: { ...ink.pieces, new: "stamp.svg" } }, files },
    'look.json pieces.new: cannot read picture file "stamp.svg"',
  ],
  [
    { look: { ...ink, font }, files },
    'look.json font "fonts/Regular.ttf": cannot read a single outline font',
  ],
  [
    { look: { ...ink, sounds: { "light.dark": "night.wav" } }, files },
    'look.json sounds.light.dark: cannot read sound file "night.wav"',
  ],
  [{ set: { bell: "bell.wav" } }, 'set.json entry[0]: cannot read sound file "bell.wav"'],
];
const { WaveFile } = createRequire(
  new URL("../../apps/media-factory/package.json", import.meta.url),
)("wavefile");
function recording(seconds) {
  const wav = new WaveFile();
  wav.fromScratch(1, 24000, "16", new Int16Array(seconds * 24000));
  return wav.toBase64();
}
function night(data, effects = {}) {
  const sounds = {
    "light.dark": "night.wav",
    "light.daylight": "night.wav",
    "light.illuminated": "night.wav",
    ...effects,
  };
  return { look: { ...ink, sounds }, files: { ...files, "night.wav": data } };
}
const unusable = [
  [night("YWJj"), 'look.json sounds.light.dark: cannot read sound file "night.wav"'],
  [night(recording(4)), 'look.json sounds.light.dark: must play for 10 seconds "night.wav"'],
  [
    night(recording(10), { new: "night.wav" }),
    'look.json sounds.new: must play for at most 2 seconds "night.wav"',
  ],
  [
    { look: { ...ink, font }, files: { ...files, [font]: "YWJj" } },
    'look.json font "fonts/Regular.ttf": cannot read a single outline font',
  ],
  [
    { look: ink, files: { ...files, [ink.pieces.new]: "YWJj" } },
    `look.json pieces.new: must be a PNG or SVG file named for its type "${ink.pieces.new}"`,
  ],
];

async function plan(settings) {
  return factoryDeployment({ mediaFactory: { maxInstances: 1, ...settings } }, {}, {});
}

it("keeps asset refusals visible through the deployment assertion filter", async () => {
  for (const [settings] of [...missing, ...unusable])
    await expect(plan(settings)).rejects.toBeInstanceOf(AssertionError);
});

it("refuses missing references before returning a deployment", async () => {
  for (const [settings, message] of missing)
    await expect(plan(settings)).rejects.toMatchObject({ message });
});

it("refuses unusable bytes with the factory reason", async () => {
  for (const [settings, message] of unusable)
    await expect(plan(settings)).rejects.toMatchObject({ message });
});

it("gives the same reasons at local world startup", async () => {
  for (const [settings, message] of [...missing, ...unusable])
    await expect(localFactory(JSON.stringify(settings), undefined)).rejects.toThrow(
      new Error(message),
    );
});

it("retains the published digest of a look and sound set", async () => {
  const deployment = await plan({
    look: ink,
    set: { voice: "voice.m4a" },
    files: { ...files, "voice.m4a": file("voice-memo.m4a").toString("base64") },
  });
  expect(deployment.plan.digest).toBe(
    "160ed1f2a21a238f8cec95edd4211ed2ef0adacfcac44c8eafe22a767695b99b",
  );
});
