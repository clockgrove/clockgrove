import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const world = fileURLToPath(new URL("../", import.meta.url));
const RATE = 48000;
const bitexact = ["-map_metadata", "-1", "-fflags", "+bitexact", "-flags:a", "+bitexact"];
const footstepIds = [1, 2, 3].map((n) => `fixture-footstep-${n}`);
const masterPath = (id) => `assets/source/${id}/master.wav`;

const assets = [
  {
    id: "fixture-soundtrack",
    frames: 144000,
    label: "The fixture soundtrack",
    role: "effect",
    prompt: "Synthetic test tone: 3.0 s two-sine chord (220 Hz + 330 Hz); no world audio.",
    graph:
      "sine=f=220:r=48000,volume=0.25[a];sine=f=330:r=48000,volume=0.15[b];[a][b]amix=inputs=2:normalize=0",
    complex: true,
    loop: { startFrame: 24000, endFrame: 120000, bpm: 120, bars: 1, beatsPerBar: 4 },
  },
  ...[
    ["lowpass=f=600", 0.7, "lowpassed (600 Hz)"],
    ["highpass=f=800,lowpass=f=3000", 0.5, "bandpassed (800-3000 Hz)"],
    ["lowpass=f=1500,highpass=f=200", 0.6, "lowpassed (1500 Hz) and highpassed (200 Hz)"],
  ].map(([filter, vol, desc], i) => ({
    id: footstepIds[i],
    frames: 5760,
    label: "A footstep",
    role: "effect",
    prompt: `Synthetic test tone: 0.12 s ${desc} noise burst; no world audio.`,
    graph: `anoisesrc=r=48000:c=white:seed=${i + 1},${filter},afade=t=out:st=0:d=0.12:curve=exp,volume=${vol}`,
    variantSet: { subject: "fixture-footstep", members: footstepIds.map(masterPath) },
  })),
  {
    id: "fixture-eat",
    frames: 14400,
    label: "Eating",
    role: "effect",
    prompt: "Synthetic test tone: 0.3 s two-tone chirp (440 Hz then 660 Hz); no world audio.",
    graph:
      "sine=f=440:r=48000:d=0.15[a];sine=f=660:r=48000:d=0.15[b];[a][b]concat=n=2:v=0:a=1,afade=t=out:st=0.2:d=0.1,volume=0.4",
    complex: true,
  },
];

const ffmpeg = (args) =>
  execFileSync("ffmpeg", ["-v", "error", "-y", ...args], { stdio: ["ignore", "pipe", "pipe"] });
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const round1 = (n) => Math.round(n * 10) / 10;

function measure(path) {
  // ebur128 prints its summary on stderr.
  const out = spawnSync(
    "ffmpeg",
    ["-hide_banner", "-nostats", "-i", path, "-af", "ebur128=peak=true", "-f", "null", "-"],
    { encoding: "utf8" },
  ).stderr;
  const summary = out.slice(out.lastIndexOf("Summary:"));
  const lufs = /I:\s+(-?[\d.]+|-inf)\s+LUFS/.exec(summary)?.[1];
  const peak = /Peak:\s+(-?[\d.]+|-inf)\s+dBFS/.exec(summary)?.[1];
  const num = (v, fallback) => (v === undefined || v === "-inf" ? fallback : Number(v));
  return { integratedLufs: round1(num(lufs, -70)), truePeakDbtp: round1(num(peak, -70)) };
}

for (const asset of assets) {
  const dir = join(world, "assets/source", asset.id);
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(world, "assets/manifests", asset.id), { recursive: true });
  const master = join(dir, "master.wav");
  const trim = `atrim=end_sample=${asset.frames},asetpts=N/SR/TB`;
  const input = asset.complex
    ? ["-filter_complex", `${asset.graph},${trim}`]
    : ["-f", "lavfi", "-i", asset.graph, "-af", trim];
  ffmpeg([
    ...input,
    "-ac",
    "1",
    "-ar",
    String(RATE),
    "-c:a",
    "pcm_s16le",
    ...bitexact,
    master,
  ]);
  ffmpeg(["-i", master, "-ac", "1", "-ar", "48000", "-c:a", "libopus", "-b:a", "24k", ...bitexact, join(dir, "opus.ogg")]);
  ffmpeg(["-i", master, "-ac", "1", "-ar", "44100", "-c:a", "aac", "-b:a", "48k", ...bitexact, join(dir, "aac.m4a")]);

  const rel = (name) => `assets/source/${asset.id}/${name}`;
  const manifest = {
    kind: "audio",
    assetManifestVersion: 2,
    assetId: asset.id,
    source: {
      kind: "authored",
      path: rel("master.wav"),
      creator: "Clockgrove test fixture",
      tool: "ffmpeg test-tone generator (worlds/fixture/tools/generate-audio.mjs)",
    },
    license: "MIT",
    provenance: { prompt: asset.prompt, references: [] },
    review: {
      status: "approved",
      reviewer: "fixture-reviewer",
      reviewedAt: "2026-11-28T00:00:00Z",
      notes: "Synthetic approval record for a generated test tone; not human audio approval.",
    },
    semantic: { role: asset.role, entity: null, archetype: null },
    accessibilityLabel: asset.label,
    output: {
      path: rel("master.wav"),
      mediaType: "audio/wav",
      sha256: sha256(master),
      sampleRate: RATE,
      channels: 1,
      durationS: asset.frames / RATE,
      loudness: measure(master),
      ...(asset.variantSet ? { variantSet: asset.variantSet } : {}),
      ...(asset.loop ? { loop: asset.loop } : {}),
      renditions: [
        {
          path: rel("opus.ogg"),
          mediaType: "audio/ogg; codecs=opus",
          sha256: sha256(join(dir, "opus.ogg")),
          sampleRate: 48000,
          channels: 1,
          paddingStartFrames: 0,
        },
        {
          path: rel("aac.m4a"),
          mediaType: "audio/mp4; codecs=mp4a.40.2",
          sha256: sha256(join(dir, "aac.m4a")),
          sampleRate: 44100,
          channels: 1,
          paddingStartFrames: 0,
        },
      ],
    },
  };
  writeFileSync(
    join(world, "assets/manifests", asset.id, "audio.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
}
