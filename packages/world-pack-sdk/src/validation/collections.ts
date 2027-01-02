import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  closedWorldRefusal,
  DomainValidationError,
  parseAnchorGraph,
  parseSpatialRegion,
  type RuleDefinition,
  RuleValidationError,
  type SpatialFrame,
  type SpatialRegion,
  semanticHierarchyIssues,
  shapeDimensions,
  validateRuleDefinition,
  validateSpatialFrame,
  validateWorldBehaviorPack,
  type WorldBehaviorPolicy,
} from "@clockgrove/domain";
import {
  checkGroup,
  fail,
  type Report,
  readAll,
  readEach,
  readTogether,
  refuseEach,
} from "../errors.js";
import type { WorldPackLimits } from "../limits.js";
import {
  CAPABILITY_KINDS,
  type CapabilityDefinition,
  type ResourceEntry,
  type SeedCommand,
  type SpaceEntry,
  type WorldPackPorts,
} from "../manifest/types.js";
import {
  array,
  compareText,
  exact,
  identity,
  isRecord,
  positiveVersion,
  type Rec,
  text,
} from "./shape.js";

const MAX_PAYLOAD_DEPTH = 32;

export type Catalog = ReadonlySet<string>;

export const commandKey = (type: string, version: number) => JSON.stringify([type, version]);

export function catalogOf(ports: WorldPackPorts): Catalog {
  return new Set((ports.commandCatalog ?? []).map((item) => commandKey(item.type, item.version)));
}

/** The domain names a declared surface budget it refused with the stable check `surface.budget@1`. */
function surfaceBudgetRefused(error: DomainValidationError): boolean {
  return (
    (error as DomainValidationError & { readonly check?: unknown }).check === "surface.budget@1"
  );
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze((value as Rec)[key]);
  }
  return value;
}

export { deepFreeze };

function listOf(value: unknown, loc: string): unknown[] {
  if (!Array.isArray(value)) return fail("MALFORMED_RESOURCE", loc, "expected an array");
  return value;
}

/** Spaces: frame, regions in that frame and an optional anchor graph, all domain-validated. */
export function parseSpace(
  decoded: unknown,
  entry: ResourceEntry,
  loc: string,
  limits: WorldPackLimits,
): SpaceEntry {
  return deepFreeze(
    readTogether<SpaceEntry>((attempt, report) => {
      const record = exact(
        decoded,
        ["id", "version", "frame", "regions", "anchorGraph"],
        ["parent"],
        loc,
        "MALFORMED_RESOURCE",
        report,
      );
      const readParent = () =>
        readTogether<{ id: string; version: number }>((attempt, report) => {
          const at = `${loc}.parent`;
          const raw = exact(record.parent, ["id", "version"], [], at, "INVALID_SPACE", report);
          return {
            id: attempt(() => text(raw.id, `${at}.id`, "INVALID_SPACE")),
            version: attempt(() => positiveVersion(raw.version, `${at}.version`)),
          };
        });
      const parent = Object.hasOwn(record, "parent") ? attempt(readParent) : null;
      if (record.id !== entry.id || record.version !== entry.version)
        report("RESOURCE_IDENTITY_MISMATCH", loc, "resource id/version differ from the manifest");
      try {
        decodeOpaqueId(entry.id, "SpaceId");
      } catch {
        report("INVALID_IDENTITY", loc, "identity cannot be used as a space id");
      }
      const frame = attempt(() => readFrame(record.frame, `${loc}#frame`));

      const regionIds = new Set<string>();
      const regions = attempt(() => {
        const raw = listOf(record.regions, `${loc}#regions`);
        if (raw.length > limits.regions)
          fail("LIMIT_EXCEEDED", `${loc}#regions`, `at most ${limits.regions} regions`);
        return readEach(raw, (item, index) =>
          readRegion(item, loc, `regions[${index}]`, frame, regionIds),
        );
      });

      const readGraph = () => {
        const path = "anchorGraph";
        const graph = attempt(() =>
          located(loc, path, () => parseAnchorGraph(record.anchorGraph, path)),
        );
        if (outsideFrame(record.anchorGraph, frame))
          report(
            "INVALID_SPACE",
            `${loc}#anchorGraph.frameId`,
            "anchor graph is not in the space frame",
          );
        return graph;
      };
      const anchorGraph = record.anchorGraph === null ? null : attempt(readGraph);
      return { ...entry, frame, regions, anchorGraph, parent };
    }),
  );
}

/** A domain refusal of part of a space, at its path in the pack. */
function located<T>(loc: string, path: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof DomainValidationError)) throw error;
    return refuseEach(error, (fault) => ({
      code: "INVALID_SPACE",
      path: `${loc}#${fault.path || path}`,
      message: fault.message,
    }));
  }
}

function readFrame(value: unknown, path: string): SpatialFrame {
  return readTogether<SpatialFrame>((_, report) => {
    exact(
      value,
      ["frameId", "version", "dimensions", "unit", "axes", "origin", "gravity"],
      ["parentFrameId", "parentTransform"],
      path,
      "INVALID_SPACE",
      report,
    );
    const frame = value as SpatialFrame;
    const { origin } = value as Rec;
    const sound = frame.dimensions === 2 || frame.dimensions === 3;
    if (!sound) report("INVALID_SPACE", `${path}.dimensions`, "expected 2 or 3 dimensions");
    // Dimensions at fault are taken from the origin, so that nothing sound is blamed for them.
    const dimensions = Array.isArray(origin) && origin.length === 3 ? 3 : 2;
    try {
      validateSpatialFrame(sound ? frame : { ...frame, dimensions });
    } catch (error) {
      if (error instanceof DomainValidationError)
        refuseEach(error, (fault) => ({
          code: "INVALID_SPACE",
          path: `${path}${fault.path.replace(/^spatialFrame/u, "")}`,
          message: fault.message,
        }));
      fail("INVALID_SPACE", path, error instanceof Error ? error.message : "invalid spatial frame");
    }
    return frame;
  });
}

/** Whether a region or graph names another frame than its space's, as far as both can be read. */
function outsideFrame(value: unknown, frame: SpatialFrame | undefined): boolean {
  if (!frame || !isRecord(value)) return false;
  const { frameId, frameVersion } = value;
  return (
    (typeof frameId === "string" && frameId !== frame.frameId) ||
    (typeof frameVersion === "number" && frameVersion !== frame.version)
  );
}

function readRegion(
  raw: unknown,
  loc: string,
  path: string,
  /** Absent when it could not be read: no region is held to it. */
  frame: SpatialFrame | undefined,
  ids: Set<string>,
): SpatialRegion {
  return readTogether<SpatialRegion>((attempt, report) => {
    const region = attempt(() => located(loc, path, () => parseSpatialRegion(raw, path)));
    const at = `${loc}#${path}`;
    if (outsideFrame(raw, frame))
      report("INVALID_SPACE", `${at}.frameId`, "region is not in the space frame");
    if (frame && region && shapeDimensions(region.shape) !== frame.dimensions)
      report("INVALID_SPACE", `${at}.shape`, "region dimensions differ from the frame");
    const regionId = isRecord(raw) ? raw.regionId : undefined;
    if (typeof regionId === "string") {
      if (ids.has(regionId)) report("DUPLICATE_IDENTITY", `${at}.regionId`, "duplicate region id");
      ids.add(regionId);
    }
    return region!;
  });
}

/**
 * The pack's semantic place hierarchy (graph 5): every space `parent` names a space of the pack
 * and every region `parent` a region of the pack (any space), without cycles. Refusals are
 * `UNKNOWN_PARENT` at `<space>.parent` or `<space>#regions[j].parent.regionId|version`, and
 * `PARENT_CYCLE` at each space or region on a cycle. World and timeline scope is checked
 * against the seeded world (`validateWorldState`), which a pack does not know.
 */
export function checkPlaceHierarchy(
  spaces: readonly { space: SpaceEntry; loc: string }[],
  /** Every space the manifest lists: one that could not be read is no unknown parent. */
  listed: readonly { readonly id: string; readonly version: number }[],
  report: Report,
): void {
  const spaceKey = (ref: { id: string; version: number }) => commandKey(ref.id, ref.version);
  const byKey = new Map(spaces.map((item) => [spaceKey(item.space), item.space]));
  const known = new Set(listed.map(spaceKey));
  for (const { space, loc } of spaces) {
    if (space.parent === null) continue;
    if (!known.has(spaceKey(space.parent)))
      report("UNKNOWN_PARENT", `${loc}.parent`, "parent is not a space of the pack");
    const seen = new Set<string>();
    for (
      let next: SpaceEntry | undefined = space;
      next?.parent;
      next = byKey.get(spaceKey(next.parent))
    ) {
      if (seen.has(spaceKey(next))) {
        if (next === space)
          report("PARENT_CYCLE", `${loc}.parent`, "the space hierarchy must be acyclic");
        break;
      }
      seen.add(spaceKey(next));
    }
  }
  const regions = spaces.flatMap(({ space, loc }) =>
    space.regions.map((region, index) => ({ region, path: `${loc}#regions[${index}]` })),
  );
  const issues = semanticHierarchyIssues(
    regions.map((item) => item.region),
    undefined,
    "regions",
  );
  for (const { code, path, message } of issues) {
    const cycle = code === "parent-cycle";
    // The region may be one of a space that could not be read.
    if (!cycle && spaces.length < listed.length) continue;
    const [, index, rest] = /^regions\[(\d+)\](.*)$/u.exec(path)!;
    report(
      cycle ? "PARENT_CYCLE" : "UNKNOWN_PARENT",
      `${regions[Number(index)]!.path}${rest}`,
      message,
    );
  }
}

/** Rules: a domain RuleDefinition checked against the command catalog. */
export function parseRule(
  decoded: unknown,
  entry: ResourceEntry,
  loc: string,
  catalog: WorldPackPorts["commandCatalog"],
  settings: ReadonlySet<string> | undefined,
): RuleDefinition {
  return readTogether<RuleDefinition>((attempt, report) => {
    const rule = attempt(() => {
      try {
        return deepFreeze(validateRuleDefinition(decoded, catalog ?? [], "rule", settings));
      } catch (error) {
        if (error instanceof RuleValidationError)
          return refuseEach<DomainValidationError>(error, ({ path, message }) => ({
            code: "INVALID_RULE",
            path: `${loc}#${path}`,
            message,
          }));
        return fail("INVALID_RULE", `${loc}#rule`, "rule could not be read");
      }
    });
    if (isRecord(decoded) && (decoded.id !== entry.id || decoded.version !== entry.version))
      report("RESOURCE_IDENTITY_MISMATCH", loc, "resource id/version differ from the manifest");
    return rule!;
  });
}

export function parseCapabilities(
  value: unknown,
  catalog: Catalog,
  limits: WorldPackLimits,
  report: Report,
): CapabilityDefinition[] {
  const items = array(value, "manifest.capabilities");
  if (items.length > limits.capabilities)
    fail("LIMIT_EXCEEDED", "manifest.capabilities", `at most ${limits.capabilities} capabilities`);
  const seen = new Set<string>();
  const result = readAll(report, items, (raw, index) => {
    const loc = `manifest.capabilities[${index}]`;
    const capability = readTogether<CapabilityDefinition>((attempt, tell) => {
      const record = exact(raw, ["id", "version", "kind", "commands"], [], loc, undefined, tell);
      const kind = CAPABILITY_KINDS.find((one) => one === record.kind);
      const id = attempt(() => identity(record.id, `${loc}.id`));
      const version = attempt(() => positiveVersion(record.version, `${loc}.version`));
      if (!kind)
        tell("INVALID_CAPABILITY", `${loc}.kind`, `expected one of ${CAPABILITY_KINDS.join(", ")}`);
      const readCommands = () => {
        const list = array(record.commands, `${loc}.commands`);
        if (list.length > limits.capabilityCommands)
          fail("LIMIT_EXCEEDED", `${loc}.commands`, "too many commands");
        const keys = new Set<string>();
        return readEach(list, (item, position) =>
          readCommand(item, `${loc}.commands[${position}]`, keys, catalog, report),
        ).sort((left, right) => compareText(left.type, right.type) || left.version - right.version);
      };
      return { id, version, kind, commands: attempt(readCommands) };
    });
    const key = commandKey(capability.id, capability.version);
    if (seen.has(key)) report("DUPLICATE_IDENTITY", loc, "duplicate identity and version");
    seen.add(key);
    return capability;
  });
  result.sort((left, right) => compareText(left.id, right.id) || left.version - right.version);
  return deepFreeze(result);
}

function readCommand(
  item: unknown,
  at: string,
  keys: Set<string>,
  catalog: Catalog,
  report: Report,
): CapabilityDefinition["commands"][number] {
  const command = readTogether<CapabilityDefinition["commands"][number]>((attempt, tell) => {
    const raw = exact(item, ["type", "version"], ["actorField"], at, undefined, tell);
    const actorField =
      raw.actorField === undefined
        ? undefined
        : attempt(() => text(raw.actorField, `${at}.actorField`));
    return {
      type: attempt(() => text(raw.type, `${at}.type`)),
      version: attempt(() => positiveVersion(raw.version, `${at}.version`)),
      ...(actorField === undefined ? {} : { actorField }),
    };
  });
  const key = commandKey(command.type, command.version);
  if (!catalog.has(key)) report("UNKNOWN_COMMAND", at, "command is not in the command catalog");
  if (keys.has(key)) report("DUPLICATE_IDENTITY", at, "duplicate capability command");
  keys.add(key);
  return command;
}

export function plainData(value: unknown, depth: number): boolean {
  if (depth > MAX_PAYLOAD_DEPTH) return false;
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isSafeInteger(value) && !Object.is(value, -0);
  if (typeof value === "bigint") return true;
  if (Array.isArray(value)) return value.every((item) => plainData(item, depth + 1));
  if (typeof value === "object") {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    return Object.keys(value).every((key) => plainData((value as Rec)[key], depth + 1));
  }
  return false;
}

export function cloneData(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneData);
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(
      Object.keys(value).map((key) => [key, cloneData((value as Rec)[key])]),
    );
  return value;
}

export function parseSeedCommands(
  value: unknown,
  catalog: Catalog,
  ports: WorldPackPorts,
  limits: WorldPackLimits,
  report: Report,
): SeedCommand[] {
  const items = array(value, "manifest.seedCommands");
  if (items.length > limits.seedCommands)
    fail("LIMIT_EXCEEDED", "manifest.seedCommands", `at most ${limits.seedCommands} seed commands`);
  const keys = new Set<string>();
  const result = readAll(report, items, (raw, index) => {
    const loc = `manifest.seedCommands[${index}]`;
    return readStep(raw, loc, keys, catalog, "seed command", (payload, type, at) => {
      if (!isRecord(payload) || !plainData(payload, 0))
        fail("INVALID_SEED_COMMAND", at, "expected a plain data record");
      if (type !== undefined && closedWorldRefusal({ type, payload }) !== undefined)
        fail(
          "INVALID_SEED_COMMAND",
          at,
          "closed worlds declare initial inventory in actor components",
        );
      try {
        ports.canonicalBytes(payload);
      } catch {
        fail("INVALID_SEED_COMMAND", at, "payload cannot be canonically encoded");
      }
      return deepFreeze(cloneData(payload)) as Rec;
    });
  });
  return deepFreeze(result);
}

/** One command of a seed or a migration, under a key of its own. */
export function readStep(
  raw: unknown,
  loc: string,
  keys: Set<string>,
  catalog: Catalog,
  what: string,
  read: (payload: unknown, type: string | undefined, at: string) => Rec,
  code?: string,
): SeedCommand {
  return readTogether<SeedCommand>((attempt, report) => {
    const record = exact(raw, ["key", "type", "version", "payload"], [], loc, code, report);
    const key = attempt(() => identity(record.key, `${loc}.key`));
    if (key !== undefined && keys.has(key))
      report("DUPLICATE_IDENTITY", `${loc}.key`, `duplicate ${what} key`);
    if (key !== undefined) keys.add(key);
    const type = attempt(() => text(record.type, `${loc}.type`));
    const version = attempt(() => positiveVersion(record.version, `${loc}.version`));
    if (type !== undefined && version !== undefined && !catalog.has(commandKey(type, version)))
      report("UNKNOWN_COMMAND", `${loc}.type`, "command is not in the command catalog");
    const payload = attempt(() => read(record.payload, type, `${loc}.payload`));
    return { key, type, version, payload };
  });
}

/**
 * A world behaviour policy resource: `{ type, policy }` validated by the domain. The policy is
 * given with the sections refused, so that the names in all of it can still be held to the pack.
 */
export function parseBehaviorPolicy(
  decoded: Rec,
  packId: string,
  packVersion: string,
  loc: string,
  /** The pack's archetypes, each `id@version`. */
  archetypes: readonly string[],
  report: Report,
): { readonly policy: WorldBehaviorPolicy; readonly unread: ReadonlySet<string> } {
  const unread = new Set<string>();
  const record = exact(decoded, ["type", "policy"], [], loc, "MALFORMED_RESOURCE", (...issue) => {
    unread.add("");
    report(...issue);
  });
  if (!isRecord(record.policy)) fail("INVALID_POLICY", `${loc}#policy`, "expected a policy record");
  const { resourcePerception, ...declared } = record.policy;
  if (Object.hasOwn(record.policy, "resourcePerception")) {
    unread.add("resourcePerception");
    report("INVALID_POLICY", `${loc}#policy.resourcePerception`, "derived from perception policy");
  }
  const policy = declared as unknown as WorldBehaviorPolicy;
  try {
    validateWorldBehaviorPack({
      schemaVersion: 1,
      packId,
      packVersion,
      contentHash: "0".repeat(64),
      archetypes: archetypes.length ? archetypes : [packId],
      policy,
    });
  } catch (error) {
    if (!(error instanceof DomainValidationError))
      fail(
        "INVALID_POLICY",
        `${loc}#policy`,
        error instanceof Error ? error.message : "invalid behaviour policy",
      );
    checkGroup(report, () =>
      refuseEach(error, (fault) => {
        unread.add(/^policy\.(\w+)/u.exec(fault.path)?.[1] ?? "");
        return {
          code: surfaceBudgetRefused(fault) ? "SURFACE_BUDGET_EXCEEDED" : "INVALID_POLICY",
          path: `${loc}#${fault.path || "policy"}`,
          message: fault.message,
        };
      }),
    );
  }
  return { policy: deepFreeze(policy), unread };
}
