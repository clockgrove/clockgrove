import {
  ASSET_ANIMATION_FAMILIES,
  ASSET_MANIFEST_VERSION,
  type AssetAnimationFamily,
  array,
  ContractDecodeError,
  decodeMaterialChannels,
  decodeOpaqueId,
  exactKeys,
  integer,
  literal,
  literalVersion,
  MAX_SURFACE_DECALS,
  type MaterialChannels,
  nonNegativeInteger,
  type ObjectId,
  optional,
  record,
  SceneCompatibilityError,
  string,
} from "@clockgrove/contracts";

/**
 * A world pack's presentation file (`presentation.json`) and its reader: how a client draws the
 * pack's objects, effects, graded surfaces and sounds. World tooling, not the engine (issue 648):
 * the asset pipeline reads it to build a world's assets and the web client validates it on load.
 * Browser-safe; it imports only contracts.
 */

function nullable<T>(value: unknown, path: string, decode: (v: unknown, p: string) => T): T | null {
  return value === null ? null : decode(value, path);
}
function pattern(value: unknown, expression: RegExp, path: string, what: string): string {
  const decoded = string(value, path);
  if (!expression.test(decoded)) throw new ContractDecodeError(path, `expected ${what}`);
  return decoded;
}
const kebab = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
function kebabId(value: unknown, path: string): string {
  return pattern(value, kebab, path, "a kebab-case id");
}
function positiveInteger(value: unknown, path: string): number {
  const result = nonNegativeInteger(value, path);
  if (result === 0) throw new ContractDecodeError(path, "expected a positive integer");
  return result;
}

/** The pack presentation-metadata version. */
export const PACK_PRESENTATION_VERSION = 1;

/**
 * Material delivery version. Version 2 delivers compressed pages as KTX2 (`ktx2-uastc`); version 1
 * delivered BC3 DDS and is refused with `unsupported_material_version`.
 */
export const SCENE_MATERIAL_VERSION = 2;
export interface SceneMaterialTexture {
  readonly encoding?: "srgb" | "linear";
  readonly pages?: readonly {
    readonly atlasId: string;
    readonly image: SceneMaterialTexture["image"];
    readonly compressed: SceneMaterialTexture["compressed"];
  }[];
  readonly image: {
    readonly sha256: string;
    readonly width: number;
    readonly height: number;
    readonly bytes: number;
  };
  readonly compressed: {
    readonly sha256: string;
    readonly format: "ktx2-uastc";
    readonly bytes: number;
  };
  readonly frames: readonly {
    readonly atlasId?: string;
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  }[];
}
export interface SceneMaterialDelivery {
  readonly materialVersion: typeof SCENE_MATERIAL_VERSION;
  readonly renditions: readonly {
    readonly density: 1 | 2 | 4;
    readonly channels: MaterialChannels<SceneMaterialTexture>;
  }[];
}
export function decodeSceneMaterialDelivery(
  value: unknown,
  path = "material",
): SceneMaterialDelivery {
  const atlasId = (value: unknown, p: string): string => {
    const id = string(value, p);
    if (!/^[a-z0-9-]+$/u.test(id)) throw new ContractDecodeError(p, "expected atlas basename");
    return id;
  };
  const v = record(value, path);
  // Checked before shape, as projection versions are, so another version gets its stable code.
  if ("materialVersion" in v && v.materialVersion !== SCENE_MATERIAL_VERSION)
    throw new SceneCompatibilityError(
      "unsupported_material_version",
      v.materialVersion,
      SCENE_MATERIAL_VERSION,
      `${path}.materialVersion`,
    );
  exactKeys(v, ["materialVersion", "renditions"], [], path);
  const renditions = array(v.renditions, `${path}.renditions`, (value, p) => {
    const r = record(value, p);
    exactKeys(r, ["density", "channels"], [], p);
    const density = integer(r.density, `${p}.density`);
    if (density !== 1 && density !== 2 && density !== 4)
      throw new ContractDecodeError(`${p}.density`, "expected density 1, 2 or 4");
    const channels = decodeMaterialChannels(
      r.channels,
      `${p}.channels`,
      (value, p): SceneMaterialTexture => {
        const t = record(value, p);
        exactKeys(t, ["image", "compressed", "frames"], ["pages", "encoding"], p);
        const image = record(t.image, `${p}.image`),
          compressed = record(t.compressed, `${p}.compressed`);
        exactKeys(image, ["sha256", "width", "height", "bytes"], [], `${p}.image`);
        exactKeys(compressed, ["sha256", "format", "bytes"], [], `${p}.compressed`);
        const hash = (value: unknown, p: string): string => {
          const h = string(value, p);
          if (!/^[0-9a-f]{64}$/u.test(h)) throw new ContractDecodeError(p, "expected SHA-256");
          return h;
        };
        const positive = (value: unknown, p: string): number => {
          const n = nonNegativeInteger(value, p);
          if (n === 0) throw new ContractDecodeError(p, "expected positive integer");
          return n;
        };
        const width = positive(image.width, `${p}.image.width`),
          height = positive(image.height, `${p}.image.height`);
        const pages =
          t.pages === undefined
            ? undefined
            : array(t.pages, `${p}.pages`, (value, p) => {
                const page = record(value, p);
                exactKeys(page, ["atlasId", "image", "compressed"], [], p);
                const image = record(page.image, `${p}.image`),
                  compressed = record(page.compressed, `${p}.compressed`);
                exactKeys(image, ["sha256", "width", "height", "bytes"], [], `${p}.image`);
                exactKeys(compressed, ["sha256", "format", "bytes"], [], `${p}.compressed`);
                return {
                  atlasId: atlasId(page.atlasId, `${p}.atlasId`),
                  image: {
                    sha256: hash(image.sha256, `${p}.image.sha256`),
                    width: positive(image.width, `${p}.image.width`),
                    height: positive(image.height, `${p}.image.height`),
                    bytes: positive(image.bytes, `${p}.image.bytes`),
                  },
                  compressed: {
                    sha256: hash(compressed.sha256, `${p}.compressed.sha256`),
                    format: literal(compressed.format, ["ktx2-uastc"], `${p}.compressed.format`),
                    bytes: positive(compressed.bytes, `${p}.compressed.bytes`),
                  },
                };
              });
        if (pages && new Set(pages.map((page) => page.atlasId)).size !== pages.length)
          throw new ContractDecodeError(p, "duplicate texture page");
        return {
          ...(pages === undefined ? {} : { pages }),
          ...(t.encoding === undefined
            ? {}
            : { encoding: literal(t.encoding, ["srgb", "linear"], `${p}.encoding`) }),
          image: {
            sha256: hash(image.sha256, `${p}.image.sha256`),
            width,
            height,
            bytes: positive(image.bytes, `${p}.image.bytes`),
          },
          compressed: {
            sha256: hash(compressed.sha256, `${p}.compressed.sha256`),
            format: literal(compressed.format, ["ktx2-uastc"], `${p}.compressed.format`),
            bytes: positive(compressed.bytes, `${p}.compressed.bytes`),
          },
          frames: array(t.frames, `${p}.frames`, (value, p) => {
            const f = record(value, p);
            exactKeys(f, ["x", "y", "width", "height"], ["atlasId"], p);
            const x = nonNegativeInteger(f.x, `${p}.x`),
              y = nonNegativeInteger(f.y, `${p}.y`);
            const fw = positive(f.width, `${p}.width`),
              fh = positive(f.height, `${p}.height`);
            if (t.pages === undefined && (x + fw > width || y + fh > height))
              throw new ContractDecodeError(p, "frame exceeds texture bounds");
            return {
              x,
              y,
              width: fw,
              height: fh,
              ...(f.atlasId === undefined ? {} : { atlasId: atlasId(f.atlasId, `${p}.atlasId`) }),
            };
          }),
        };
      },
    );
    return { density: density as 1 | 2 | 4, channels };
  });
  if (
    renditions[0]?.density !== 1 ||
    renditions[1]?.density !== 2 ||
    renditions.some((r, i) => i > 0 && r.density <= renditions[i - 1]!.density)
  )
    throw new ContractDecodeError(path, "expected sorted unique densities 1, 2 and optional 4");
  for (const rendition of renditions)
    for (const texture of Object.values(rendition.channels)) {
      if (!texture.pages) continue;
      for (const frame of texture.frames) {
        const page = texture.pages.find((page) => page.atlasId === frame.atlasId);
        if (
          !page ||
          frame.x + frame.width > page.image.width ||
          frame.y + frame.height > page.image.height
        )
          throw new ContractDecodeError(path, "frame exceeds texture page bounds");
      }
    }
  const keys = Object.keys(renditions[0]!.channels).join(",");
  const count = renditions[0]!.channels.albedo.frames.length;
  if (
    !count ||
    renditions.some(
      (r) =>
        Object.keys(r.channels).join(",") !== keys ||
        Object.values(r.channels).some((t) => t.frames.length !== count),
    )
  )
    throw new ContractDecodeError(path, "expected matching channels and frame counts");
  for (const rendition of renditions) {
    const albedo = rendition.channels.albedo;
    for (const texture of Object.values(rendition.channels))
      texture.frames.forEach((frame, index) => {
        const reference = albedo.frames[index]!;
        if (frame.width !== reference.width || frame.height !== reference.height)
          throw new ContractDecodeError(path, "channels must share frame dimensions");
        const base = renditions[0]!.channels.albedo.frames[index]!;
        if (
          frame.width !== base.width * rendition.density ||
          frame.height !== base.height * rendition.density
        )
          throw new ContractDecodeError(path, "rendition frame dimensions must scale by density");
      });
  }
  return { materialVersion: SCENE_MATERIAL_VERSION, renditions };
}

/**
 * Surface presentation (issue 267): how a world draws the graded surface state its pack declares.
 * The look is derived from state and these records, never stored.
 */
export const SURFACE_TIERS = ["low", "medium", "high"] as const;
export type SurfaceTier = (typeof SURFACE_TIERS)[number];

/** One tier's renderer-neutral treatment of a band: a tint over the zone and whether marks show. */
export interface SurfaceTierTreatment {
  readonly tint: string;
  readonly opacity: number;
  readonly marks: boolean;
}
export type SurfaceTierTreatments = Readonly<Record<SurfaceTier, SurfaceTierTreatment>>;
export type SurfaceDecalBudgets = Readonly<Record<SurfaceTier, number>>;

/** A pack presentation's surface bindings: zone labels, band treatments and decal budgets. */
export interface PackSurfacePresentation {
  readonly decals: SurfaceDecalBudgets;
  readonly zones: readonly { readonly zoneId: string; readonly label: string }[];
  readonly treatments: readonly {
    readonly channel: string;
    readonly band: string;
    /** Plain text completing the zone's label into the text path's sentence ("is scratched"). */
    readonly phrase: string;
    readonly tiers: SurfaceTierTreatments;
  }[];
}

function text(value: unknown, path: string): string {
  const s = string(value, path);
  if (s.trim() === "" || s.trim() !== s)
    throw new ContractDecodeError(path, "expected non-empty text without surrounding whitespace");
  return s;
}
function tint(value: unknown, path: string): string {
  const c = string(value, path);
  if (!/^#[0-9a-f]{6}$/u.test(c)) throw new ContractDecodeError(path, "expected RGB hex colour");
  return c;
}
function boundedInteger(value: unknown, path: string, min: number, max: number): number {
  const n = integer(value, path);
  if (n < min || n > max) throw new ContractDecodeError(path, `expected ${min} to ${max}`);
  return n;
}

export function decodeSurfaceTierTreatments(value: unknown, path: string): SurfaceTierTreatments {
  const v = record(value, path);
  exactKeys(v, SURFACE_TIERS, [], path);
  const tier = (key: SurfaceTier): SurfaceTierTreatment => {
    const p = `${path}.${key}`;
    const t = record(v[key], p);
    exactKeys(t, ["tint", "opacity", "marks"], [], p);
    if (typeof t.opacity !== "number" || !Number.isFinite(t.opacity))
      throw new ContractDecodeError(`${p}.opacity`, "expected a number from 0 to 1");
    if (t.opacity < 0 || t.opacity > 1)
      throw new ContractDecodeError(`${p}.opacity`, "expected a number from 0 to 1");
    if (typeof t.marks !== "boolean")
      throw new ContractDecodeError(`${p}.marks`, "expected a boolean");
    return { tint: tint(t.tint, `${p}.tint`), opacity: t.opacity, marks: t.marks };
  };
  return { low: tier("low"), medium: tier("medium"), high: tier("high") };
}

function decodeDecalBudgets(value: unknown, path: string): SurfaceDecalBudgets {
  const v = record(value, path);
  exactKeys(v, SURFACE_TIERS, [], path);
  const budget = (key: SurfaceTier) =>
    boundedInteger(v[key], `${path}.${key}`, 0, MAX_SURFACE_DECALS);
  return { low: budget("low"), medium: budget("medium"), high: budget("high") };
}

export function decodePackSurfacePresentation(
  value: unknown,
  path = "surfaces",
): PackSurfacePresentation {
  const v = record(value, path);
  exactKeys(v, ["decals", "zones", "treatments"], [], path);
  const zoneIds = new Set<string>();
  const zones = array(v.zones, `${path}.zones`, (item, p) => {
    const zone = record(item, p);
    exactKeys(zone, ["zoneId", "label"], [], p);
    const zoneId = text(zone.zoneId, `${p}.zoneId`);
    if (zoneIds.has(zoneId)) throw new ContractDecodeError(`${p}.zoneId`, "duplicate zone");
    zoneIds.add(zoneId);
    return { zoneId, label: text(zone.label, `${p}.label`) };
  });
  const bands = new Set<string>();
  const treatments = array(v.treatments, `${path}.treatments`, (item, p) => {
    const t = record(item, p);
    exactKeys(t, ["channel", "band", "phrase", "tiers"], [], p);
    const channel = text(t.channel, `${p}.channel`);
    const band = text(t.band, `${p}.band`);
    const key = JSON.stringify([channel, band]);
    if (bands.has(key)) throw new ContractDecodeError(p, "duplicate channel band");
    bands.add(key);
    return {
      channel,
      band,
      phrase: text(t.phrase, `${p}.phrase`),
      tiers: decodeSurfaceTierTreatments(t.tiers, `${p}.tiers`),
    };
  });
  return { decals: decodeDecalBudgets(v.decals, `${path}.decals`), zones, treatments };
}

export interface SurfaceDecalRefusal {
  readonly code: "SURFACE_DECAL_BUDGET_EXCEEDED";
  readonly tier: SurfaceTier;
  readonly required: number;
  readonly budget: number;
}

/**
 * Whether a presentation's decal budget holds every mark its pack can keep: at each tier, the summed
 * mark capacity of the labelled zones with a channel whose band treatment draws marks at that tier
 * must fit that tier's budget, so a renderer never has to drop a mark. `undefined` when it fits.
 */
export function surfaceDecalRefusal(
  surfaces: PackSurfacePresentation,
  zones: readonly {
    readonly zoneId: string;
    readonly channels: readonly string[];
    readonly markCapacity: number;
  }[],
): SurfaceDecalRefusal | undefined {
  const labelled = new Set(surfaces.zones.map((zone) => zone.zoneId));
  for (const tier of SURFACE_TIERS) {
    const marked = new Set(
      surfaces.treatments.filter((t) => t.tiers[tier].marks).map((t) => t.channel),
    );
    const required = zones
      .filter((zone) => labelled.has(zone.zoneId) && zone.channels.some((c) => marked.has(c)))
      .reduce((sum, zone) => sum + zone.markCapacity, 0);
    const budget = surfaces.decals[tier];
    if (required > budget) return { code: "SURFACE_DECAL_BUDGET_EXCEEDED", tier, required, budget };
  }
  return undefined;
}

/**
 * What in an actor's committed state fires a pack's audio event, whatever art the world ships:
 * `move` while its movement is active, `arrive` as it comes to stand at its selected action's target.
 */
export const AUDIO_EVENT_TRIGGERS = ["move", "arrive"] as const;
export type AudioEventTrigger = (typeof AUDIO_EVENT_TRIGGERS)[number];
/** The selected-action kinds an audio event may be limited to. */
export const AUDIO_EVENT_ACTIONS = ["stay", "seek-food", "seek-shelter", "seek-water"] as const;
export type AudioEventAction = (typeof AUDIO_EVENT_ACTIONS)[number];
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

export type PackPresentationEffectRole =
  | "path"
  | "rain"
  | "puddle"
  | "lantern"
  | "window"
  | "selection";
export interface PackPresentationEffect {
  readonly role: PackPresentationEffectRole;
  readonly assetId: string;
  readonly animationFamily: AssetAnimationFamily;
  /** Where a placed effect sits (lantern, window); null for scene-wide effects. */
  readonly objectId: ObjectId | null;
}
/** A pack presentation's binding of one object to its asset and default family. */
export interface PackPresentationBinding {
  readonly objectId: ObjectId;
  readonly assetId: string;
  readonly animationFamily: string;
  readonly accessibilityLabel: string;
  /** The pack declares that this object sways in the wind; absent, it stands still. */
  readonly sway?: true;
  /** The default family's material. */
  readonly material?: SceneMaterialDelivery;
}
/** A world pack's versioned presentation metadata: its stable IDs bound to asset manifests. */
export interface PackPresentation {
  readonly presentationVersion: 1;
  readonly assetManifestVersion: 3;
  readonly pack: { readonly id: string; readonly version: string };
  /** `animationFamily` is each binding's default. */
  readonly bindings: readonly PackPresentationBinding[];
  readonly effects: readonly PackPresentationEffect[];
  /** How the pack's graded surfaces look (issue 267); absent when the pack binds none. */
  readonly surfaces?: PackSurfacePresentation;
  /** The pack's soundtrack and actor-event sounds (issue 474); absent when the pack plays none. */
  readonly audio?: PackAudioPresentation;
}

export function decodePackPresentation(value: unknown, path = "presentation"): PackPresentation {
  const v = record(value, path);
  exactKeys(
    v,
    ["presentationVersion", "assetManifestVersion", "pack", "bindings", "effects"],
    ["surfaces", "audio"],
    path,
  );
  literalVersion(v.presentationVersion, PACK_PRESENTATION_VERSION, `${path}.presentationVersion`);
  literalVersion(v.assetManifestVersion, ASSET_MANIFEST_VERSION, `${path}.assetManifestVersion`);
  const pack = record(v.pack, `${path}.pack`);
  exactKeys(pack, ["id", "version"], [], `${path}.pack`);
  const seen = new Set<string>();
  const bindings = array(v.bindings, `${path}.bindings`, (item, p) => {
    const v = record(item, p);
    exactKeys(
      v,
      ["objectId", "assetId", "animationFamily", "accessibilityLabel"],
      ["sway", "material"],
      p,
    );
    if (v.sway !== undefined && v.sway !== true)
      throw new ContractDecodeError(`${p}.sway`, "expected true when present");
    const binding: PackPresentationBinding = {
      objectId: decodeOpaqueId(v.objectId, "ObjectId", `${p}.objectId`),
      assetId: string(v.assetId, `${p}.assetId`),
      animationFamily: string(v.animationFamily, `${p}.animationFamily`),
      accessibilityLabel: string(v.accessibilityLabel, `${p}.accessibilityLabel`),
      ...(v.sway === true ? { sway: true as const } : {}),
      ...(v.material === undefined
        ? {}
        : { material: decodeSceneMaterialDelivery(v.material, `${p}.material`) }),
    };
    if (seen.has(binding.objectId)) throw new ContractDecodeError(p, "duplicate object");
    seen.add(binding.objectId);
    pattern(binding.assetId, kebab, `${p}.assetId`, "a kebab-case id");
    literal(binding.animationFamily, ASSET_ANIMATION_FAMILIES, `${p}.animationFamily`);
    return Object.freeze(binding);
  });
  const effects = array(v.effects, `${path}.effects`, (item, p) => {
    const effect = record(item, p);
    exactKeys(effect, ["role", "assetId", "animationFamily", "objectId"], [], p);
    return Object.freeze({
      role: literal(
        effect.role,
        ["path", "rain", "puddle", "lantern", "window", "selection"],
        `${p}.role`,
      ),
      assetId: pattern(effect.assetId, kebab, `${p}.assetId`, "a kebab-case id"),
      animationFamily: literal(
        effect.animationFamily,
        ASSET_ANIMATION_FAMILIES,
        `${p}.animationFamily`,
      ),
      objectId: nullable(effect.objectId, `${p}.objectId`, (o, q) =>
        decodeOpaqueId(o, "ObjectId", q),
      ),
    });
  });
  return Object.freeze({
    presentationVersion: 1,
    assetManifestVersion: 3,
    pack: Object.freeze({
      id: string(pack.id, `${path}.pack.id`),
      version: string(pack.version, `${path}.pack.version`),
    }),
    bindings,
    effects,
    ...(v.surfaces === undefined
      ? {}
      : { surfaces: deepFreeze(decodePackSurfacePresentation(v.surfaces, `${path}.surfaces`)) }),
    ...(v.audio === undefined
      ? {}
      : { audio: decodePackAudioPresentation(v.audio, `${path}.audio`) }),
  });
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) deepFreeze(item);
  }
  return value;
}
