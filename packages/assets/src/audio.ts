import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { extname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type AudioAssetManifest,
  type AudioTargetProfile,
  assetDeployRefusals,
  audioAssetRefusals,
  audioVariantSetRefusals,
  type InspectedAudio,
} from "@clockgrove/contracts";
import type { PackPresentation } from "./presentation.js";

export interface AudioManifestFile {
  /** Repository- or world-relative path of the manifest JSON. */
  readonly path: string;
  readonly manifest: AudioAssetManifest;
}
/** The reviewed output's audio index, which the browser reads beside `atlases.json`. */
export const AUDIO_INDEX = "audio.json";

/**
 * The inspection child's output allowance per file (decision: one entry is a 64-character hash, a
 * media type the child caps at 64 characters and three integers, well under 1 KiB), so the
 * allowance grows with the world's audio instead of capping how many files a world may ship.
 */
const INSPECTION_ENTRY_BYTES = 1024;

const declaredPaths = (manifest: AudioAssetManifest) => [
  manifest.output.path,
  ...manifest.output.renditions.map((rendition) => rendition.path),
];

/**
 * Reads every declared master and rendition of `files` in one child process with music-metadata
 * (and mp4box.js for an MP4's codec),
 * under the same 60-second deadline as model inspection. A path outside the world is refused.
 */
export function inspectAudioFiles(
  worldRoot: string,
  files: readonly AudioManifestFile[],
): Map<string, InspectedAudio> {
  const paths = [...new Set(files.flatMap((f) => declaredPaths(f.manifest)))];
  const absolute = paths.map((path) => {
    const full = resolve(worldRoot, path);
    if (
      relative(worldRoot, full).startsWith("..") ||
      (existsSync(full) && relative(realpathSync(worldRoot), realpathSync(full)).startsWith(".."))
    )
      throw new Error(`ASSET_PATH_INVALID: audio file ${path} is outside the world`);
    return full;
  });
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./inspect-audio.mjs", import.meta.url))],
    {
      input: JSON.stringify(absolute),
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: INSPECTION_ENTRY_BYTES * (absolute.length + 1),
    },
  );
  if (result.error)
    throw new Error(
      `AUDIO_DECODE_FAILED: audio inspection did not finish: ${result.error.message}`,
    );
  if (result.status !== 0)
    throw new Error(`AUDIO_DECODE_FAILED: audio inspection failed: ${result.stderr}`);
  const facts = JSON.parse(result.stdout) as (InspectedAudio | null)[];
  return new Map(
    paths.flatMap((path, index) => {
      const fact = facts[index];
      return fact ? [[path, fact] as const] : [];
    }),
  );
}

const line = (r: { code: string; asset: string; field?: string; detail: string }) =>
  `${r.code} ${r.asset}${r.field ? ` ${r.field}` : ""}: ${r.detail}`;

/** Every audio refusal of a world's manifests against their files and the world's profile. */
export function validateAudio(
  worldRoot: string,
  files: readonly AudioManifestFile[],
  target: AudioTargetProfile,
): string[] {
  const inspected = inspectAudioFiles(worldRoot, files);
  return [
    ...files.flatMap((f) => audioAssetRefusals(f.manifest, inspected, target).map(line)),
    ...audioVariantSetRefusals(files.map((f) => f.manifest)).map(line),
  ];
}

/** Presentation audio bindings that name no shipped sound or variant set. */
export function audioBindingProblems(
  presentations: readonly PackPresentation[],
  shipped: readonly AudioAssetManifest[],
): string[] {
  const assets = new Set(shipped.map((m) => m.assetId));
  const sets = new Set(shipped.flatMap((m) => m.output.variantSet?.subject ?? []));
  const problems: string[] = [];
  for (const presentation of presentations) {
    const audio = presentation.audio;
    if (!audio) continue;
    const where = `${presentation.pack.id}@${presentation.pack.version}`;
    if (audio.soundtrack && !assets.has(audio.soundtrack.assetId))
      problems.push(
        `AUDIO_BINDING_UNKNOWN ${where} audio.soundtrack: no deployable audio asset ${audio.soundtrack.assetId}`,
      );
    for (const event of audio.events)
      if (event.assetId !== undefined ? !assets.has(event.assetId) : !sets.has(event.variantSet!))
        problems.push(
          `AUDIO_BINDING_UNKNOWN ${where} audio.events.${event.event}: no deployable ${
            event.assetId !== undefined
              ? `audio asset ${event.assetId}`
              : `variant set ${event.variantSet}`
          }`,
        );
  }
  return problems;
}

/**
 * The reviewed audio output: each deployable manifest's renditions, content-named
 * `<assetId>.<sha256>.<ogg|m4a>` (masters never ship), and the `audio.json` index of their playback
 * facts, the variant sets, the presentations' bindings and the profile's tier budgets.
 */
export function reviewedAudio(
  worldRoot: string,
  files: readonly AudioManifestFile[],
  presentations: readonly PackPresentation[],
  target: AudioTargetProfile | undefined,
): Map<string, Uint8Array> {
  const result = new Map<string, Uint8Array>();
  const shipped = files.map((f) => f.manifest).filter((m) => !assetDeployRefusals(m).length);
  const bound = presentations.filter((p) => p.audio);
  if (!shipped.length && !bound.length) return result;
  const problems = audioBindingProblems(bound, shipped);
  if (problems.length) throw new Error(problems.join("\n"));
  const byMaster = new Map(shipped.map((m) => [m.output.path, m.assetId]));
  const assets: Record<string, unknown> = {};
  const variantSets: Record<string, string[]> = {};
  for (const manifest of shipped) {
    const { output } = manifest;
    const renditions = output.renditions.map((rendition) => {
      const name = `${manifest.assetId}.${rendition.sha256}${extname(rendition.path)}`;
      result.set(name, readFileSync(resolve(worldRoot, rendition.path)));
      return { ...rendition, path: name };
    });
    assets[manifest.assetId] = {
      sampleRate: output.sampleRate,
      channels: output.channels,
      durationS: output.durationS,
      loudness: output.loudness,
      ...(output.loop === undefined ? {} : { loop: output.loop }),
      ...(output.variantSet === undefined ? {} : { variantSet: output.variantSet.subject }),
      renditions,
      accessibilityLabel: manifest.accessibilityLabel,
    };
    if (output.variantSet && !variantSets[output.variantSet.subject])
      variantSets[output.variantSet.subject] = output.variantSet.members.flatMap(
        (member) => byMaster.get(member) ?? [],
      );
  }
  const index = {
    version: 1,
    ...(target === undefined ? {} : { tiers: target.tiers }),
    assets,
    variantSets,
    presentations: bound.map((p) => ({ pack: p.pack, ...p.audio })),
  };
  result.set(AUDIO_INDEX, Buffer.from(`${JSON.stringify(index)}\n`));
  return result;
}
