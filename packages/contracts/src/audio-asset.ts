import type { AssetManifest, AssetOutputGrant } from "./asset-manifest.js";
import {
  array,
  ContractDecodeError,
  exactKeys,
  literal,
  literalVersion,
  nonNegativeInteger,
  optional,
  record,
  string,
  utcTimestamp,
} from "./validation.js";

/** The master's media types: validated, never shipped. */
export const AUDIO_MASTER_MEDIA_TYPES = ["audio/wav", "audio/flac"] as const;
/** The rendition media types a browser plays: Ogg Opus first, AAC-LC in `.m4a` as the fallback. */
export const AUDIO_RENDITION_MEDIA_TYPES = [
  "audio/ogg; codecs=opus",
  "audio/mp4; codecs=mp4a.40.2",
] as const;
export type AudioRenditionMediaType = (typeof AUDIO_RENDITION_MEDIA_TYPES)[number];
/**
 * What in an actor's committed state fires a pack's audio event, whatever art the world ships:
 * `move` while its movement is active, `arrive` as it comes to stand at its selected action's target.
 */
export const AUDIO_EVENT_TRIGGERS = ["move", "arrive"] as const;
export type AudioEventTrigger = (typeof AUDIO_EVENT_TRIGGERS)[number];
/** The selected-action kinds an audio event may be limited to. */
export const AUDIO_EVENT_ACTIONS = ["stay", "seek-food", "seek-shelter", "seek-water"] as const;
export type AudioEventAction = (typeof AUDIO_EVENT_ACTIONS)[number];
/** Quality tiers whose voice and decoded-memory budgets a world declares. */
export const AUDIO_TIERS = ["low", "medium", "high"] as const;
export type AudioTier = (typeof AUDIO_TIERS)[number];
/**
 * A declared duration may differ from the master's frames by at most 1 ms (decision: under one video
 * frame, and coarser than any declared value rounded to milliseconds).
 */
export const AUDIO_DURATION_TOLERANCE_S = 0.001;
/**
 * A rendition may run past the master by at most this many frames of its own rate, beyond its
 * `paddingStartFrames` (decision: an AAC-LC encoder's 1024-frame priming, which a container
 * reader counts in the media duration, plus at most one 1024-frame final packet's padding; Opus
 * pads less). A rendition shorter than the master is refused: its loop points would fall outside it.
 */
export const AUDIO_RENDITION_TAIL_FRAMES = 2048;

export interface AudioRendition {
  readonly path: string;
  readonly mediaType: AudioRenditionMediaType;
  readonly sha256: string;
  readonly sampleRate: number;
  readonly channels: number;
  /** Frames the decoded rendition carries before the master's frame 0. */
  readonly paddingStartFrames: number;
}
export interface AudioLoop {
  /** In master sample frames; `startFrame < endFrame <= ` the master's frame count. */
  readonly startFrame: number;
  readonly endFrame: number;
  readonly bpm?: number;
  readonly bars?: number;
  readonly beatsPerBar?: number;
}
/** Assetgrove's audio hand-off (clockgrove/assetgrove#553). */
export interface AudioOutput {
  readonly path: string;
  readonly mediaType: (typeof AUDIO_MASTER_MEDIA_TYPES)[number];
  readonly sha256: string;
  readonly sampleRate: number;
  readonly channels: number;
  readonly durationS: number;
  readonly loudness: { readonly integratedLufs: number; readonly truePeakDbtp: number };
  readonly loop?: AudioLoop;
  /** The set this clip belongs to and every member's master path, its own included. */
  readonly variantSet?: { readonly subject: string; readonly members: readonly string[] };
  readonly renditions: readonly AudioRendition[];
}
export interface AudioAssetManifest
  extends Pick<
    AssetManifest,
    | "assetManifestVersion"
    | "assetId"
    | "source"
    | "license"
    | "provenance"
    | "review"
    | "semantic"
    | "accessibilityLabel"
  > {
  readonly kind: "audio";
  readonly output: AudioOutput;
}
export interface AudioTierBudget {
  /** The most sounds playing at once, the soundtrack included. */
  readonly voices: number;
  /** The most decoded PCM bytes held (float32: frames × channels × 4). */
  readonly decodedBytes: number;
}
/** A world's `reference/audio-target.json`: loudness ceilings and per-tier playback budgets. */
export interface AudioTargetProfile {
  readonly version: 1;
  readonly ceilings: { readonly integratedLufs: number; readonly truePeakDbtp: number };
  readonly tiers: Readonly<Record<AudioTier, AudioTierBudget>>;
}

const kebab = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
const hashPattern = /^[0-9a-f]{64}$/u;
const safePath = /^[a-zA-Z0-9_./-]+$/u;
function hash(value: unknown, path: string): string {
  const result = string(value, path);
  if (!hashPattern.test(result))
    throw new ContractDecodeError(path, "expected a lowercase SHA-256");
  return result;
}
function finite(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new ContractDecodeError(path, "expected a finite number");
  return value;
}
function positive(value: unknown, path: string): number {
  const result = finite(value, path);
  if (result <= 0) throw new ContractDecodeError(path, "expected a positive number");
  return result;
}
function positiveInteger(value: unknown, path: string): number {
  const result = nonNegativeInteger(value, path);
  if (result === 0) throw new ContractDecodeError(path, "expected a positive integer");
  return result;
}
function worldPath(value: unknown, path: string, extensions: readonly string[]): string {
  const result = string(value, path);
  if (
    !safePath.test(result) ||
    result.split("/").some((part) => !part || part === "." || part === "..") ||
    !extensions.some((extension) => result.endsWith(extension))
  )
    throw new ContractDecodeError(
      path,
      `expected a safe world-relative ${extensions.join(" or ")} path`,
    );
  return result;
}
function nullable<T>(value: unknown, path: string, decode: (v: unknown, p: string) => T): T | null {
  return value === null ? null : decode(value, path);
}
function kebabId(value: unknown, path: string): string {
  const result = string(value, path);
  if (!kebab.test(result)) throw new ContractDecodeError(path, "expected a kebab-case id");
  return result;
}

const masterExtensions = { "audio/wav": ".wav", "audio/flac": ".flac" } as const;
const renditionExtensions = {
  "audio/ogg; codecs=opus": ".ogg",
  "audio/mp4; codecs=mp4a.40.2": ".m4a",
} as const;

export function decodeAudioAssetManifest(value: unknown, path = "manifest"): AudioAssetManifest {
  const v = record(value, path);
  exactKeys(
    v,
    [
      "kind",
      "assetManifestVersion",
      "assetId",
      "source",
      "license",
      "provenance",
      "review",
      "semantic",
      "accessibilityLabel",
      "output",
    ],
    [],
    path,
  );
  literal(v.kind, ["audio"], `${path}.kind`);
  literalVersion(v.assetManifestVersion, 2, `${path}.assetManifestVersion`);
  const assetId = kebabId(v.assetId, `${path}.assetId`);
  const source = record(v.source, `${path}.source`);
  exactKeys(source, ["kind", "path", "creator", "tool"], [], `${path}.source`);
  const kind = literal(source.kind, ["generated", "authored", "imported"], `${path}.source.kind`);
  const generatedFields = ["model", "provider", "route", "providerTermsVersion", "outputGrant"];
  const provenance = record(v.provenance, `${path}.provenance`);
  exactKeys(
    provenance,
    ["prompt", "references"],
    kind === "generated" ? generatedFields : [],
    `${path}.provenance`,
  );
  const prompt = nullable(provenance.prompt, `${path}.provenance.prompt`, string);
  const references = array(
    provenance.references,
    `${path}.provenance.references`,
    kind === "generated" ? hash : string,
  );
  if (kind === "generated" && prompt === null && references.length === 0)
    throw new ContractDecodeError(
      `${path}.provenance`,
      "a generated asset records its prompt or references",
    );
  const metadata = Object.fromEntries(
    generatedFields.slice(0, 4).flatMap((key) => {
      const value = optional(provenance, key, string, `${path}.provenance`);
      return value === undefined ? [] : [[key, value]];
    }),
  );
  const outputGrant = optional(
    provenance,
    "outputGrant",
    (value, p) => {
      const grant = record(value, p);
      exactKeys(grant, [], ["license", "plan", "commercial", "relabel", "attribution"], p);
      const result: Record<string, string | boolean> = {};
      for (const key of ["license", "plan", "attribution"])
        if (key in grant) {
          const text = string(grant[key], `${p}.${key}`);
          if (key === "license" && !/^[A-Za-z0-9.+-]+(?: AND [A-Za-z0-9.+-]+)*$/u.test(text))
            throw new ContractDecodeError(
              `${p}.${key}`,
              "expected an SPDX identifier or AND expression",
            );
          result[key] = text;
        }
      for (const key of ["commercial", "relabel"])
        if (key in grant) {
          if (typeof grant[key] !== "boolean")
            throw new ContractDecodeError(`${p}.${key}`, "expected a boolean");
          result[key] = grant[key];
        }
      return Object.freeze(result) as AssetOutputGrant;
    },
    `${path}.provenance`,
  );
  const review = record(v.review, `${path}.review`);
  exactKeys(review, ["status", "reviewer", "reviewedAt", "notes"], [], `${path}.review`);
  const status = literal(
    review.status,
    ["pending", "approved", "rejected"],
    `${path}.review.status`,
  );
  const reviewer = nullable(review.reviewer, `${path}.review.reviewer`, string);
  const reviewedAt = nullable(review.reviewedAt, `${path}.review.reviewedAt`, utcTimestamp);
  if (
    (status === "pending") !== (reviewer === null) ||
    (reviewer === null) !== (reviewedAt === null)
  )
    throw new ContractDecodeError(
      `${path}.review`,
      "a reviewed asset names its reviewer and time; a pending one names neither",
    );
  if (typeof review.notes !== "string")
    throw new ContractDecodeError(`${path}.review.notes`, "expected a string");
  const semantic = record(v.semantic, `${path}.semantic`);
  exactKeys(semantic, ["role", "entity", "archetype"], [], `${path}.semantic`);
  const license = string(v.license, `${path}.license`);
  if (!/^[A-Za-z0-9.+-]+$/u.test(license))
    throw new ContractDecodeError(`${path}.license`, "expected an SPDX identifier");

  const output = record(v.output, `${path}.output`);
  exactKeys(
    output,
    [
      "path",
      "mediaType",
      "sha256",
      "sampleRate",
      "channels",
      "durationS",
      "loudness",
      "renditions",
    ],
    ["loop", "variantSet"],
    `${path}.output`,
  );
  const mediaType = literal(output.mediaType, AUDIO_MASTER_MEDIA_TYPES, `${path}.output.mediaType`);
  const masterPath = worldPath(output.path, `${path}.output.path`, [masterExtensions[mediaType]]);
  if (string(source.path, `${path}.source.path`) !== masterPath)
    throw new ContractDecodeError(`${path}.source.path`, "must equal output.path");
  const loudness = record(output.loudness, `${path}.output.loudness`);
  exactKeys(loudness, ["integratedLufs", "truePeakDbtp"], [], `${path}.output.loudness`);
  const loop = optional(
    output,
    "loop",
    (value, p) => {
      const loop = record(value, p);
      exactKeys(loop, ["startFrame", "endFrame"], ["bpm", "bars", "beatsPerBar"], p);
      const startFrame = nonNegativeInteger(loop.startFrame, `${p}.startFrame`);
      const endFrame = nonNegativeInteger(loop.endFrame, `${p}.endFrame`);
      if (endFrame <= startFrame)
        throw new ContractDecodeError(`${p}.endFrame`, "must follow startFrame");
      const bpm = optional(loop, "bpm", positive, p);
      const bars = optional(loop, "bars", positiveInteger, p);
      const beatsPerBar = optional(loop, "beatsPerBar", positiveInteger, p);
      return Object.freeze({
        startFrame,
        endFrame,
        ...(bpm === undefined ? {} : { bpm }),
        ...(bars === undefined ? {} : { bars }),
        ...(beatsPerBar === undefined ? {} : { beatsPerBar }),
      });
    },
    `${path}.output`,
  );
  const variantSet = optional(
    output,
    "variantSet",
    (value, p) => {
      const set = record(value, p);
      exactKeys(set, ["subject", "members"], [], p);
      const members = array(set.members, `${p}.members`, (member, q) =>
        worldPath(member, q, Object.values(masterExtensions)),
      );
      if (new Set(members).size !== members.length || !members.includes(masterPath))
        throw new ContractDecodeError(
          `${p}.members`,
          "expected distinct member paths that include this clip's output.path",
        );
      return Object.freeze({
        subject: kebabId(set.subject, `${p}.subject`),
        members: Object.freeze(members),
      });
    },
    `${path}.output`,
  );
  const renditions = array(output.renditions, `${path}.output.renditions`, (value, p) => {
    const rendition = record(value, p);
    exactKeys(
      rendition,
      ["path", "mediaType", "sha256", "sampleRate", "channels", "paddingStartFrames"],
      [],
      p,
    );
    const renditionType = literal(
      rendition.mediaType,
      AUDIO_RENDITION_MEDIA_TYPES,
      `${p}.mediaType`,
    );
    return Object.freeze({
      path: worldPath(rendition.path, `${p}.path`, [renditionExtensions[renditionType]]),
      mediaType: renditionType,
      sha256: hash(rendition.sha256, `${p}.sha256`),
      sampleRate: positiveInteger(rendition.sampleRate, `${p}.sampleRate`),
      channels: positiveInteger(rendition.channels, `${p}.channels`),
      paddingStartFrames: nonNegativeInteger(
        rendition.paddingStartFrames,
        `${p}.paddingStartFrames`,
      ),
    });
  });
  if (
    renditions.length === 0 ||
    new Set(renditions.map((r) => r.mediaType)).size !== renditions.length
  )
    throw new ContractDecodeError(
      `${path}.output.renditions`,
      "expected at least one rendition and at most one per media type",
    );

  return Object.freeze({
    kind: "audio",
    assetManifestVersion: 2,
    assetId,
    source: Object.freeze({
      kind,
      path: masterPath,
      creator: string(source.creator, `${path}.source.creator`),
      tool: nullable(source.tool, `${path}.source.tool`, string),
    }),
    license,
    provenance: Object.freeze({
      prompt,
      references,
      ...metadata,
      ...(outputGrant === undefined ? {} : { outputGrant }),
    }),
    review: Object.freeze({ status, reviewer, reviewedAt, notes: review.notes }),
    semantic: Object.freeze({
      role: literal(
        semantic.role,
        ["actor", "object", "terrain", "effect"],
        `${path}.semantic.role`,
      ),
      entity: nullable(semantic.entity, `${path}.semantic.entity`, string),
      archetype: nullable(semantic.archetype, `${path}.semantic.archetype`, string),
    }),
    accessibilityLabel: string(v.accessibilityLabel, `${path}.accessibilityLabel`),
    output: Object.freeze({
      path: masterPath,
      mediaType,
      sha256: hash(output.sha256, `${path}.output.sha256`),
      sampleRate: positiveInteger(output.sampleRate, `${path}.output.sampleRate`),
      channels: positiveInteger(output.channels, `${path}.output.channels`),
      durationS: positive(output.durationS, `${path}.output.durationS`),
      loudness: Object.freeze({
        integratedLufs: finite(loudness.integratedLufs, `${path}.output.loudness.integratedLufs`),
        truePeakDbtp: finite(loudness.truePeakDbtp, `${path}.output.loudness.truePeakDbtp`),
      }),
      ...(loop === undefined ? {} : { loop }),
      ...(variantSet === undefined ? {} : { variantSet }),
      renditions: Object.freeze(renditions),
    }),
  });
}

export function decodeAudioTargetProfile(value: unknown, path = "audioTarget"): AudioTargetProfile {
  const v = record(value, path);
  exactKeys(v, ["version", "ceilings", "tiers"], [], path);
  literalVersion(v.version, 1, `${path}.version`);
  const ceilings = record(v.ceilings, `${path}.ceilings`);
  exactKeys(ceilings, ["integratedLufs", "truePeakDbtp"], [], `${path}.ceilings`);
  const tiers = record(v.tiers, `${path}.tiers`);
  exactKeys(tiers, AUDIO_TIERS, [], `${path}.tiers`);
  return Object.freeze({
    version: 1,
    ceilings: Object.freeze({
      integratedLufs: finite(ceilings.integratedLufs, `${path}.ceilings.integratedLufs`),
      truePeakDbtp: finite(ceilings.truePeakDbtp, `${path}.ceilings.truePeakDbtp`),
    }),
    tiers: Object.freeze(
      Object.fromEntries(
        AUDIO_TIERS.map((tier) => {
          const p = `${path}.tiers.${tier}`;
          const budget = record(tiers[tier], p);
          exactKeys(budget, ["voices", "decodedBytes"], [], p);
          return [
            tier,
            Object.freeze({
              voices: positiveInteger(budget.voices, `${p}.voices`),
              decodedBytes: positiveInteger(budget.decodedBytes, `${p}.decodedBytes`),
            }),
          ];
        }),
      ),
    ) as Readonly<Record<AudioTier, AudioTierBudget>>,
  });
}

/** What the asset pipeline read from one file's bytes and container header. */
export interface InspectedAudio {
  readonly sha256: string;
  /** The container's codec, normalized to one of the declared media types; null when unreadable. */
  readonly mediaType: string | null;
  readonly sampleRate: number;
  readonly channels: number;
  /**
   * The file's sample frames at its own rate, as its container reports them (a header count, else
   * its duration at its rate); null when the container gives neither, which is refused.
   */
  readonly frames: number | null;
}

export type AudioAssetRefusalCode =
  | "AUDIO_SOURCE_REQUIRED"
  | "AUDIO_DECODE_FAILED"
  | "AUDIO_HASH_MISMATCH"
  | "AUDIO_FORMAT_MISMATCH"
  | "AUDIO_DURATION_MISMATCH"
  | "AUDIO_LOOP_OUT_OF_RANGE"
  | "AUDIO_LOUDNESS_EXCEEDED"
  | "AUDIO_TRUE_PEAK_EXCEEDED"
  | "AUDIO_VARIANT_SET_MISMATCH"
  | "AUDIO_PROFILE_REQUIRED"
  | "AUDIO_PROFILE_INVALID"
  | "AUDIO_MANIFEST_PATH"
  | "AUDIO_BINDING_UNKNOWN";
export interface AudioAssetRefusal {
  readonly code: AudioAssetRefusalCode;
  readonly asset: string;
  /** The manifest field the refusal concerns, e.g. `output.renditions.1.sha256`. */
  readonly field: string;
  readonly detail: string;
}

/**
 * Why one decoded audio manifest disagrees with its files or the world's ceilings; empty when it
 * agrees. `files` maps each declared path (master and renditions) to what was read from it, and
 * omits a missing file.
 */
export function audioAssetRefusals(
  manifest: AudioAssetManifest,
  files: ReadonlyMap<string, InspectedAudio>,
  target: AudioTargetProfile,
): readonly AudioAssetRefusal[] {
  const asset = `${manifest.assetId}/audio`;
  const refusals: AudioAssetRefusal[] = [];
  const refuse = (code: AudioAssetRefusalCode, field: string, detail: string) =>
    refusals.push({ code, asset, field, detail });
  const { output } = manifest;
  const declared = [
    { field: "output", file: output, master: true },
    ...output.renditions.map((file, index) => ({
      field: `output.renditions.${index}`,
      file,
      master: false,
    })),
  ];
  for (const { field, file, master } of declared) {
    const inspected = files.get(file.path);
    if (!inspected) {
      refuse("AUDIO_SOURCE_REQUIRED", `${field}.path`, `${file.path} is missing`);
      continue;
    }
    if (inspected.mediaType === null) {
      refuse("AUDIO_DECODE_FAILED", `${field}.path`, `${file.path} is not readable audio`);
      continue;
    }
    if (inspected.sha256 !== file.sha256)
      refuse(
        "AUDIO_HASH_MISMATCH",
        `${field}.sha256`,
        `${file.path} hashes to ${inspected.sha256}, declared ${file.sha256}`,
      );
    for (const key of ["mediaType", "sampleRate", "channels"] as const)
      if (inspected[key] !== file[key])
        refuse(
          "AUDIO_FORMAT_MISMATCH",
          `${field}.${key}`,
          `${file.path} has ${key} ${inspected[key]}, declared ${file[key]}`,
        );
    if (inspected.frames === null) {
      refuse("AUDIO_DECODE_FAILED", `${field}.path`, `${file.path} has no known frame count`);
      continue;
    }
    if (master) {
      const seconds = inspected.frames / inspected.sampleRate;
      if (Math.abs(seconds - output.durationS) > AUDIO_DURATION_TOLERANCE_S)
        refuse(
          "AUDIO_DURATION_MISMATCH",
          "output.durationS",
          `${file.path} lasts ${seconds} s (${inspected.frames} frames), declared ${output.durationS} s`,
        );
      if (output.loop && output.loop.endFrame > inspected.frames)
        refuse(
          "AUDIO_LOOP_OUT_OF_RANGE",
          "output.loop.endFrame",
          `loop ends at frame ${output.loop.endFrame}, past the master's ${inspected.frames} frames`,
        );
      continue;
    }
    // A rendition holds the master's duration at its own rate after its start padding.
    const padding = "paddingStartFrames" in file ? file.paddingStartFrames : 0;
    const rate = inspected.sampleRate;
    const expected = output.durationS * rate + padding;
    const tolerance = AUDIO_DURATION_TOLERANCE_S * rate;
    if (
      inspected.frames < expected - tolerance ||
      inspected.frames > expected + tolerance + AUDIO_RENDITION_TAIL_FRAMES
    )
      refuse(
        "AUDIO_DURATION_MISMATCH",
        `${field}.path`,
        `${file.path} holds ${inspected.frames} frames at ${rate} Hz, where the master's ${output.durationS} s and ${padding} padding frames need ${Math.round(expected)}`,
      );
    if (output.loop) {
      const end = Math.round((output.loop.endFrame * rate) / output.sampleRate) + padding;
      if (end > inspected.frames)
        refuse(
          "AUDIO_LOOP_OUT_OF_RANGE",
          `${field}.path`,
          `loop ends at the rendition's frame ${end}, past its ${inspected.frames} frames`,
        );
    }
  }
  if (output.loudness.integratedLufs > target.ceilings.integratedLufs)
    refuse(
      "AUDIO_LOUDNESS_EXCEEDED",
      "output.loudness.integratedLufs",
      `${output.loudness.integratedLufs} LUFS is above the world's ${target.ceilings.integratedLufs} LUFS ceiling`,
    );
  if (output.loudness.truePeakDbtp > target.ceilings.truePeakDbtp)
    refuse(
      "AUDIO_TRUE_PEAK_EXCEEDED",
      "output.loudness.truePeakDbtp",
      `${output.loudness.truePeakDbtp} dBTP is above the world's ${target.ceilings.truePeakDbtp} dBTP ceiling`,
    );
  return Object.freeze(refusals);
}

/**
 * Variant-set refusals across a world's audio manifests: every member path a set lists is the
 * master of a manifest declaring that same set with the same members.
 */
export function audioVariantSetRefusals(
  manifests: readonly AudioAssetManifest[],
): readonly AudioAssetRefusal[] {
  const byPath = new Map(manifests.map((m) => [m.output.path, m]));
  const refusals: AudioAssetRefusal[] = [];
  for (const manifest of manifests) {
    const set = manifest.output.variantSet;
    if (!set) continue;
    for (const member of set.members) {
      const other = byPath.get(member)?.output.variantSet;
      if (
        !other ||
        other.subject !== set.subject ||
        other.members.length !== set.members.length ||
        other.members.some((path) => !set.members.includes(path))
      )
        refusals.push({
          code: "AUDIO_VARIANT_SET_MISMATCH",
          asset: `${manifest.assetId}/audio`,
          field: "output.variantSet.members",
          detail: `${member} is not a manifest declaring variant set ${set.subject} with the same members`,
        });
    }
  }
  return Object.freeze(refusals);
}

/** One pack-declared actor event bound to a sound (`assetId`) or a variant set (`variantSet`). */
export interface PackAudioEvent {
  /** The pack's name for the event, unique in the presentation. */
  readonly event: string;
  /**
   * What fires it, from the actor's committed state and never from the art: `move` while the
   * actor's movement is active, `arrive` once as it comes to stand at its selected action's target.
   */
  readonly on: AudioEventTrigger;
  /** Only while the actor's selected action is one of these kinds; any action when absent. */
  readonly actions?: readonly AudioEventAction[];
  /** For `move` only: repeat interval in simulated milliseconds, from the movement's start. */
  readonly everyMs?: number;
  readonly assetId?: string;
  readonly variantSet?: string;
  /** Higher survives: over a budget, the lowest-priority sound is the one dropped. */
  readonly priority: number;
}
/** A pack presentation's audio: its soundtrack and the sounds its actor events make. */
export interface PackAudioPresentation {
  readonly soundtrack?: { readonly assetId: string };
  readonly events: readonly PackAudioEvent[];
}
/**
 * The highest event priority; the soundtrack ranks above every event (decision: a closed 0–100
 * range keeps a pack's priorities comparable with another pack's and leaves the soundtrack a rank
 * no event can take; 101 levels are more than any world's handful of event kinds needs).
 */
export const MAX_AUDIO_EVENT_PRIORITY = 100;
/** The fastest repeat (decision: 50 ms, twenty steps a second, faster than any gait). */
export const MIN_AUDIO_EVENT_EVERY_MS = 50;

export function decodePackAudioPresentation(value: unknown, path = "audio"): PackAudioPresentation {
  const v = record(value, path);
  exactKeys(v, ["events"], ["soundtrack"], path);
  const soundtrack = optional(
    v,
    "soundtrack",
    (value, p) => {
      const track = record(value, p);
      exactKeys(track, ["assetId"], [], p);
      return Object.freeze({ assetId: kebabId(track.assetId, `${p}.assetId`) });
    },
    path,
  );
  const names = new Set<string>();
  const events = array(v.events, `${path}.events`, (item, p) => {
    const e = record(item, p);
    exactKeys(e, ["event", "on", "priority"], ["actions", "everyMs", "assetId", "variantSet"], p);
    const event = kebabId(e.event, `${p}.event`);
    if (names.has(event)) throw new ContractDecodeError(`${p}.event`, "duplicate event");
    names.add(event);
    if ((e.assetId === undefined) === (e.variantSet === undefined))
      throw new ContractDecodeError(p, "expected exactly one of assetId and variantSet");
    const on = literal(e.on, AUDIO_EVENT_TRIGGERS, `${p}.on`);
    const actions = optional(
      e,
      "actions",
      (value, q) => {
        const kinds = array(value, q, (kind, r) => literal(kind, AUDIO_EVENT_ACTIONS, r));
        if (kinds.length === 0) throw new ContractDecodeError(q, "expected at least one action");
        if (new Set(kinds).size !== kinds.length)
          throw new ContractDecodeError(q, "duplicate action");
        return kinds;
      },
      p,
    );
    const everyMs = optional(e, "everyMs", positiveInteger, p);
    if (everyMs !== undefined && on !== "move")
      throw new ContractDecodeError(`${p}.everyMs`, "expected only on a move event");
    if (everyMs !== undefined && everyMs < MIN_AUDIO_EVENT_EVERY_MS)
      throw new ContractDecodeError(
        `${p}.everyMs`,
        `expected at least ${MIN_AUDIO_EVENT_EVERY_MS}`,
      );
    const priority = nonNegativeInteger(e.priority, `${p}.priority`);
    if (priority > MAX_AUDIO_EVENT_PRIORITY)
      throw new ContractDecodeError(
        `${p}.priority`,
        `expected at most ${MAX_AUDIO_EVENT_PRIORITY}`,
      );
    const assetId = optional(e, "assetId", kebabId, p);
    const variantSet = optional(e, "variantSet", kebabId, p);
    return Object.freeze({
      event,
      on,
      ...(actions === undefined ? {} : { actions }),
      ...(everyMs === undefined ? {} : { everyMs }),
      ...(assetId === undefined ? {} : { assetId }),
      ...(variantSet === undefined ? {} : { variantSet }),
      priority,
    });
  });
  return Object.freeze({ ...(soundtrack === undefined ? {} : { soundtrack }), events });
}
