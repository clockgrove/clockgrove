import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runAssetsCli } from "../src/cli.js";
import { repositoryRoot } from "../src/index.js";

const FLAC_MASTER = join(import.meta.dirname, "fixtures/eat.flac");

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
          on: "move",
          everyMs: 400,
          variantSet: "fixture-footstep",
          priority: 10,
        },
        {
          event: "eat",
          on: "arrive",
          actions: ["seek-food"],
          assetId: "fixture-eat",
          priority: 20,
        },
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

// Every refusal code and field of one asset's validation, in order.
const refusals = (assetId: string) =>
  run("validate", manifestPath(assetId))
    .stderr.split("\n")
    .filter(Boolean)
    .map((line) => line.split(":")[0]);

it("reads a FLAC master's frames and refuses its duration and loop when they disagree", () => {
  // The fixture's eat sound, its master swapped for the same 14 400 frames as FLAC.
  const flac = join(world, "assets/source/fixture-eat/master.flac");
  cpSync(FLAC_MASTER, flac);
  const eat = manifestPath("fixture-eat");
  edit(eat, (json) => {
    json.source.path = json.output.path = "assets/source/fixture-eat/master.flac";
    json.output.mediaType = "audio/flac";
    json.output.sha256 = sha256(flac);
  });
  expect(run("validate", eat)).toMatchObject({ status: 0, stderr: "" });
  edit(eat, (json) => {
    json.output.durationS = 99;
    json.output.loop = { startFrame: 0, endFrame: 9000000 };
  });
  expect(refusals("fixture-eat")).toEqual(
    expect.arrayContaining([
      "AUDIO_DURATION_MISMATCH fixture-eat/audio output.durationS",
      "AUDIO_LOOP_OUT_OF_RANGE fixture-eat/audio output.loop.endFrame",
    ]),
  );
  expect(run("build").status).toBe(1);
});

it("refuses a rendition shorter than the master its loop points fall outside", () => {
  // Cut the soundtrack's 3 s Opus rendition to its first third: its last page then ends near 1 s.
  const opus = join(world, "assets/source/fixture-soundtrack/opus.ogg");
  const bytes = readFileSync(opus);
  const cut = bytes.subarray(0, bytes.indexOf("OggS", Math.floor(bytes.length / 3)));
  writeFileSync(opus, cut);
  edit(manifestPath("fixture-soundtrack"), (json) => {
    json.output.renditions[0].sha256 = sha256(opus);
  });
  expect(refusals("fixture-soundtrack")).toEqual([
    "AUDIO_DURATION_MISMATCH fixture-soundtrack/audio output.renditions.0.path",
    "AUDIO_LOOP_OUT_OF_RANGE fixture-soundtrack/audio output.renditions.0.path",
  ]);
});

it("refuses an .m4a rendition whose MPEG-4 audio is not AAC-LC", () => {
  // Rewrite the AudioSpecificConfig's object type from 2 (AAC-LC) to 1 (AAC Main).
  const m4a = join(world, "assets/source/fixture-soundtrack/aac.m4a");
  const bytes = readFileSync(m4a);
  const config = bytes.indexOf(
    Buffer.from([0x05, 0x80, 0x80, 0x80, 0x05, 0x12]),
    bytes.indexOf("esds"),
  );
  expect(config).toBeGreaterThan(0);
  bytes.writeUInt8(0x0a, config + 5);
  writeFileSync(m4a, bytes);
  edit(manifestPath("fixture-soundtrack"), (json) => {
    json.output.renditions[1].sha256 = sha256(m4a);
  });
  expect(refusals("fixture-soundtrack")).toEqual([
    "AUDIO_FORMAT_MISMATCH fixture-soundtrack/audio output.renditions.1.mediaType",
  ]);
});

it("accepts an Opus rendition whose header records a 44.1 kHz input rate", () => {
  // Opus counts frames in 48 kHz granules whatever input rate its OpusHead records, so a rendition
  // encoded from a 44.1 kHz master is still a 48 kHz rendition.
  const opus = join(world, "assets/source/fixture-soundtrack/opus.ogg");
  const bytes = readFileSync(opus);
  const head = bytes.indexOf("OpusHead");
  expect(bytes.readUInt32LE(head + 12)).toBe(48000);
  bytes.writeUInt32LE(44100, head + 12);
  writeFileSync(opus, bytes);
  edit(manifestPath("fixture-soundtrack"), (json) => {
    json.output.renditions[0].sha256 = sha256(opus);
  });
  expect(refusals("fixture-soundtrack")).toEqual([]);
});
