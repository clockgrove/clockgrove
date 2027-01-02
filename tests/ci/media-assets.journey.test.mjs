// test-tier: 0
// test-seconds: 2
// test-claim: Offline deployment and local startup reject unreadable factory inputs and retain the published asset digest.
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
const unusable = [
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

it("refuses missing references before returning a deployment", async () => {
  for (const [settings, message] of missing)
    await expect(plan(settings)).rejects.toThrow(new Error(message));
});

it("refuses unusable bytes with the factory reason", async () => {
  for (const [settings, message] of unusable)
    await expect(plan(settings)).rejects.toThrow(new Error(message));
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
