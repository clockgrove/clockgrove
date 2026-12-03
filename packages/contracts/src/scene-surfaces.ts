import { decodeOpaqueId, type ObjectId } from "./ids.js";
import {
  array,
  ContractDecodeError,
  exactKeys,
  integer,
  literal,
  record,
  string,
  unsignedDecimal,
} from "./validation.js";

/** The most marks a zone keeps, and the most close-range mark decals a world draws per tier. */
export const MAX_SURFACE_DECALS = 256;

function text(value: unknown, path: string): string {
  const s = string(value, path);
  if (s.trim() === "" || s.trim() !== s)
    throw new ContractDecodeError(path, "expected non-empty text without surrounding whitespace");
  return s;
}
function boundedInteger(value: unknown, path: string, min: number, max: number): number {
  const n = integer(value, path);
  if (n < min || n > max) throw new ContractDecodeError(path, `expected ${min} to ${max}`);
  return n;
}

/** Where a projected zone is: on a projected object, or a region's rectangle bounds in its frame. */
export type SceneSurfaceHost =
  | { readonly kind: "object"; readonly objectId: ObjectId }
  | {
      readonly kind: "region";
      readonly regionId: string;
      readonly frameId: string;
      readonly frameVersion: number;
      readonly min: readonly string[];
      readonly max: readonly string[];
    };
export interface SceneSurfaceMark {
  /** The marking actor; null when the scene does not project it (it is never named there). */
  readonly actorId: ObjectId | null;
  readonly at: bigint;
  readonly intensity: number;
  readonly point: { readonly u: number; readonly v: number };
}
/**
 * One projected zone's facts: where it is, its channels settled at the scene's time under the
 * world's rain hold with the bands they are in, how many marks it keeps and its recent marks. How
 * it looks (labels, treatments, sentences, decal budgets) is the client's to derive.
 */
export interface SceneSurfaceZone {
  readonly zoneId: string;
  readonly host: SceneSurfaceHost;
  readonly channels: readonly {
    readonly channel: string;
    readonly value: number;
    readonly max: number;
    readonly bands: readonly string[];
  }[];
  /** The most marks the zone's ring keeps. */
  readonly markCapacity: number;
  /** The zone's ring of recent marks, oldest first. */
  readonly marks: readonly SceneSurfaceMark[];
}
/** The rain the world holds against its schedule until a weather boundary (simulated). */
export interface SceneSurfaceRainHold {
  readonly rainIntensity: number;
  readonly until: bigint;
}
export interface SceneSurfaces {
  /** The rain hold the channels settled under; absent when the weather follows its schedule. */
  readonly hold?: SceneSurfaceRainHold;
  readonly zones: readonly SceneSurfaceZone[];
}

function decimal(value: unknown, path: string): string {
  const s = string(value, path);
  if (!/^-?(0|[1-9][0-9]*)$/u.test(s)) throw new ContractDecodeError(path, "expected a decimal");
  return s;
}

function decodeHost(value: unknown, path: string): SceneSurfaceHost {
  const v = record(value, path);
  const kind = literal(v.kind, ["object", "region"], `${path}.kind`);
  if (kind === "object") {
    exactKeys(v, ["kind", "objectId"], [], path);
    return { kind, objectId: decodeOpaqueId(v.objectId, "ObjectId", `${path}.objectId`) };
  }
  exactKeys(v, ["kind", "regionId", "frameId", "frameVersion", "min", "max"], [], path);
  const corner = (c: unknown, p: string) => {
    const list = array(c, p, decimal);
    if (list.length !== 2) throw new ContractDecodeError(p, "expected two coordinates");
    return list;
  };
  return {
    kind,
    regionId: text(v.regionId, `${path}.regionId`),
    frameId: text(v.frameId, `${path}.frameId`),
    frameVersion: boundedInteger(v.frameVersion, `${path}.frameVersion`, 1, 2 ** 31 - 1),
    min: corner(v.min, `${path}.min`),
    max: corner(v.max, `${path}.max`),
  };
}

function decodeSceneSurfaceZone(value: unknown, path: string): SceneSurfaceZone {
  const v = record(value, path);
  exactKeys(v, ["zoneId", "host", "channels", "markCapacity", "marks"], [], path);
  return {
    zoneId: text(v.zoneId, `${path}.zoneId`),
    host: decodeHost(v.host, `${path}.host`),
    channels: array(v.channels, `${path}.channels`, (item, p) => {
      const c = record(item, p);
      exactKeys(c, ["channel", "value", "max", "bands"], [], p);
      const max = boundedInteger(c.max, `${p}.max`, 1, 1_000_000);
      return {
        channel: text(c.channel, `${p}.channel`),
        value: boundedInteger(c.value, `${p}.value`, 0, max),
        max,
        bands: array(c.bands, `${p}.bands`, text),
      };
    }),
    markCapacity: boundedInteger(v.markCapacity, `${path}.markCapacity`, 0, MAX_SURFACE_DECALS),
    marks: array(v.marks, `${path}.marks`, (item, p) => {
      const m = record(item, p);
      exactKeys(m, ["actorId", "at", "intensity", "point"], [], p);
      const point = record(m.point, `${p}.point`);
      exactKeys(point, ["u", "v"], [], `${p}.point`);
      return {
        actorId: m.actorId === null ? null : decodeOpaqueId(m.actorId, "ObjectId", `${p}.actorId`),
        at: unsignedDecimal(m.at, `${p}.at`),
        intensity: boundedInteger(m.intensity, `${p}.intensity`, 1, 10_000),
        point: {
          u: boundedInteger(point.u, `${p}.point.u`, 0, 10_000),
          v: boundedInteger(point.v, `${p}.point.v`, 0, 10_000),
        },
      };
    }),
  };
}

/**
 * Distinct zones; given the projected entities, an object host and a named mark actor must be among
 * them, never a hidden one (a patch's surfaces are checked where the patch is applied).
 */
export function decodeSceneSurfaces(
  value: unknown,
  path = "surfaces",
  projected?: ReadonlySet<ObjectId>,
): SceneSurfaces {
  const v = record(value, path);
  exactKeys(v, ["zones"], ["hold"], path);
  const seen = new Set<string>();
  const zones = array(v.zones, `${path}.zones`, (item, p) => {
    const zone = decodeSceneSurfaceZone(item, p);
    if (seen.has(zone.zoneId)) throw new ContractDecodeError(`${p}.zoneId`, "duplicate zone");
    seen.add(zone.zoneId);
    if (zone.host.kind === "object" && projected && !projected.has(zone.host.objectId))
      throw new ContractDecodeError(`${p}.host.objectId`, "entity is not projected");
    zone.marks.forEach((mark, i) => {
      if (mark.actorId !== null && projected && !projected.has(mark.actorId))
        throw new ContractDecodeError(`${p}.marks[${i}].actorId`, "entity is not projected");
    });
    return zone;
  });
  if (v.hold === undefined) return { zones };
  const hold = record(v.hold, `${path}.hold`);
  exactKeys(hold, ["rainIntensity", "until"], [], `${path}.hold`);
  return {
    hold: {
      rainIntensity: boundedInteger(hold.rainIntensity, `${path}.hold.rainIntensity`, 0, 10_000),
      until: unsignedDecimal(hold.until, `${path}.hold.until`),
    },
    zones,
  };
}
