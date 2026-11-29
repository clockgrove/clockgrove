import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runAssetsCli } from "../src/cli.js";
import { repositoryRoot } from "../src/index.js";

// Issue 474: the fixture world's audio entries pass the asset checks, ship only browser renditions,
// and a tampered entry is refused with a stable code.
let world: string;
const run = (...args: string[]) => runAssetsCli([...args, "--world", world]);
const manifestPath = (assetId: string) => join(world, `assets/manifests/${assetId}/audio.json`);
// biome-ignore lint/suspicious/noExplicitAny: the test edits manifest JSON structurally
const edit = (path: string, change: (json: Record<string, any>) => void) => {
  const json = JSON.parse(readFileSync(path, "utf8"));
  change(json);
  writeFileSync(path, JSON.stringify(json));
};
const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

beforeEach(() => {
  world = mkdtempSync(join(tmpdir(), "audio-assets-"));
  for (const dir of ["assets/manifests", "assets/source", "reference"])
    cpSync(join(repositoryRoot, "worlds/fixture", dir), join(world, dir), { recursive: true });
});
afterEach(() => rmSync(world, { recursive: true, force: true }));

it("accepts the fixture world's audio and ships its renditions with the binding", () => {
  for (const assetId of ["fixture-soundtrack", "fixture-footstep-2", "fixture-eat"])
    expect(run("validate", manifestPath(assetId))).toMatchObject({ status: 0, stderr: "" });
  expect(run("build")).toMatchObject({ status: 0, stderr: "" });
  const reviewed = readdirSync(join(world, "assets/reviewed"));
  const ogg = sha256(join(world, "assets/source/fixture-soundtrack/opus.ogg"));
  const m4a = sha256(join(world, "assets/source/fixture-soundtrack/aac.m4a"));
  expect(reviewed).toContain(`fixture-soundtrack.${ogg}.ogg`);
  expect(reviewed).toContain(`fixture-soundtrack.${m4a}.m4a`);
  // A world needs no WAV at runtime: masters are validated, never shipped.
  expect(reviewed.filter((name) => /\.(wav|flac)$/u.test(name))).toEqual([]);
  expect(reviewed.filter((name) => /\.(ogg|m4a)$/u.test(name))).toHaveLength(10);
  const index = JSON.parse(readFileSync(join(world, "assets/reviewed/audio.json"), "utf8"));
  expect(index.tiers.low).toEqual({ voices: 4, decodedBytes: 4194304 });
  expect(index.assets["fixture-soundtrack"]).toMatchObject({
    sampleRate: 48000,
    durationS: 3,
    loop: { startFrame: 24000, endFrame: 120000, bpm: 120, bars: 1, beatsPerBar: 4 },
    renditions: [
      {
        path: `fixture-soundtrack.${ogg}.ogg`,
        mediaType: "audio/ogg; codecs=opus",
        sampleRate: 48000,
      },
      {
        path: `fixture-soundtrack.${m4a}.m4a`,
        mediaType: "audio/mp4; codecs=mp4a.40.2",
        sampleRate: 44100,
      },
    ],
  });
  expect(index.variantSets).toEqual({
    "fixture-footstep": ["fixture-footstep-1", "fixture-footstep-2", "fixture-footstep-3"],
  });
  expect(index.presentations).toEqual([
    {
      pack: { id: "clockgrove.fixture-hall", version: "1.6.0" },
      soundtrack: { assetId: "fixture-soundtrack" },
      events: [
        {
          event: "step",
          family: "walk",
          everyMs: 400,
          variantSet: "fixture-footstep",
          priority: 10,
        },
        { event: "eat", family: "eat", assetId: "fixture-eat", priority: 20 },
      ],
    },
  ]);
});

it("refuses a tampered audio entry with a stable code", () => {
  const refusal = (assetId: string) => {
    const result = run("validate", manifestPath(assetId));
    return [result.status, result.stderr.split("\n")[0]?.split(":")[0]];
  };
  const tampered = join(world, "assets/source/fixture-footstep-2/opus.ogg");
  const bytes = readFileSync(tampered);
  bytes.writeUInt8(bytes.readUInt8(bytes.length - 1) ^ 0xff, bytes.length - 1);
  writeFileSync(tampered, bytes);
  expect(refusal("fixture-footstep-2")).toEqual([
    1,
    "AUDIO_HASH_MISMATCH fixture-footstep-2/audio output.renditions.0.sha256",
  ]);
  // The world's build refuses it the same way, before writing any reviewed output.
  const build = run("build");
  expect([build.status, build.stderr.split(":")[0]]).toEqual([
    1,
    "AUDIO_HASH_MISMATCH fixture-footstep-2/audio output.renditions.0.sha256",
  ]);

  const soundtrack = manifestPath("fixture-soundtrack");
  edit(soundtrack, (json) => {
    json.output.loop.endFrame = 144001;
  });
  expect(refusal("fixture-soundtrack")).toEqual([
    1,
    "AUDIO_LOOP_OUT_OF_RANGE fixture-soundtrack/audio output.loop.endFrame",
  ]);
  edit(soundtrack, (json) => {
    json.output.loop.endFrame = 120000;
    json.output.durationS = 3.5;
  });
  expect(refusal("fixture-soundtrack")).toEqual([
    1,
    "AUDIO_DURATION_MISMATCH fixture-soundtrack/audio output.durationS",
  ]);
  edit(soundtrack, (json) => {
    json.output.durationS = 3;
    json.output.loudness.integratedLufs = -10;
  });
  expect(refusal("fixture-soundtrack")).toEqual([
    1,
    "AUDIO_LOUDNESS_EXCEEDED fixture-soundtrack/audio output.loudness.integratedLufs",
  ]);
  edit(soundtrack, (json) => {
    json.output.loudness = { integratedLufs: -20, truePeakDbtp: -0.5 };
  });
  expect(refusal("fixture-soundtrack")).toEqual([
    1,
    "AUDIO_TRUE_PEAK_EXCEEDED fixture-soundtrack/audio output.loudness.truePeakDbtp",
  ]);
});
