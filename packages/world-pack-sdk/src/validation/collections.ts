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
import { fail, type Report, readAll, readEach, readTogether } from "../errors.js";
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

/** The structured path of a domain validation error; empty for anything else. */
function domainPath(error: unknown): string {
  return error instanceof DomainValidationError ? error.path : "";
}

/** The domain names a declared surface budget it refused with the stable check `surface.budget@1`. */
function surfaceBudgetRefused(error: unknown): boolean {
  return (
    error instanceof DomainValidationError &&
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
  const record = exact(
    decoded,
    ["id", "version", "frame", "regions", "anchorGraph"],
    ["parent"],
    loc,
    "MALFORMED_RESOURCE",
  );
  let parent = null;
  if (Object.hasOwn(record, "parent")) {
    const raw = exact(record.parent, ["id", "version"], [], `${loc}.parent`, "INVALID_SPACE");
    parent = {
      id: text(raw.id, `${loc}.parent.id`, "INVALID_SPACE"),
      version: positiveVersion(raw.version, `${loc}.parent.version`),
    };
  }
  if (record.id !== entry.id || record.version !== entry.version)
    fail("RESOURCE_IDENTITY_MISMATCH", loc, "resource id/version differ from the manifest");
  try {
    decodeOpaqueId(entry.id, "SpaceId");
  } catch {
    fail("INVALID_IDENTITY", loc, "identity cannot be used as a space id");
  }

  const framePath = `${loc}#frame`;
  exact(
    record.frame,
    ["frameId", "version", "dimensions", "unit", "axes", "origin", "gravity"],
    ["parentFrameId", "parentTransform"],
    framePath,
    "INVALID_SPACE",
  );
  const frame = record.frame as unknown as SpatialFrame;
  try {
    validateSpatialFrame(frame);
  } catch (error) {
    const sub = domainPath(error).replace(/^spatialFrame/u, "");
    fail(
      "INVALID_SPACE",
      `${framePath}${sub}`,
      error instanceof Error ? error.message : "invalid spatial frame",
    );
  }
  if (frame.dimensions !== 2 && frame.dimensions !== 3)
    fail("INVALID_SPACE", `${framePath}.dimensions`, "expected 2 or 3 dimensions");

  const rawRegions = listOf(record.regions, `${loc}#regions`);
  if (rawRegions.length > limits.regions)
    fail("LIMIT_EXCEEDED", `${loc}#regions`, `at most ${limits.regions} regions`);
  const regionIds = new Set<string>();
  const regions: SpatialRegion[] = rawRegions.map((raw, index) => {
    const path = `regions[${index}]`;
    let region: SpatialRegion;
    try {
      region = parseSpatialRegion(raw, path);
    } catch (error) {
      if (!(error instanceof DomainValidationError)) throw error;
      fail("INVALID_SPACE", `${loc}#${domainPath(error) || path}`, error.message);
    }
    if (region.frameId !== frame.frameId || region.frameVersion !== frame.version)
      fail("INVALID_SPACE", `${loc}#${path}.frameId`, "region is not in the space frame");
    if (shapeDimensions(region.shape) !== frame.dimensions)
      fail("INVALID_SPACE", `${loc}#${path}.shape`, "region dimensions differ from the frame");
    if (regionIds.has(region.regionId))
      fail("DUPLICATE_IDENTITY", `${loc}#${path}.regionId`, "duplicate region id");
    regionIds.add(region.regionId);
    return region;
  });

  let anchorGraph = null;
  if (record.anchorGraph !== null) {
    try {
      anchorGraph = parseAnchorGraph(record.anchorGraph, "anchorGraph");
    } catch (error) {
      if (!(error instanceof DomainValidationError)) throw error;
      fail("INVALID_SPACE", `${loc}#${domainPath(error) || "anchorGraph"}`, error.message);
    }
    if (anchorGraph.frameId !== frame.frameId || anchorGraph.frameVersion !== frame.version)
      fail("INVALID_SPACE", `${loc}#anchorGraph.frameId`, "anchor graph is not in the space frame");
  }
  return deepFreeze({ ...entry, frame, regions, anchorGraph, parent });
}

/**
 * The pack's semantic place hierarchy (graph 5): every space `parent` names a space of the pack
 * and every region `parent` a region of the pack (any space), without cycles. Refusals are
 * `UNKNOWN_PARENT` at `<space>.parent` or `<space>#regions[j].parent.regionId|version`, and
 * `PARENT_CYCLE` at the first space or region on a cycle. World and timeline scope is checked
 * against the seeded world (`validateWorldState`), which a pack does not know.
 */
export function checkPlaceHierarchy(spaces: readonly { space: SpaceEntry; loc: string }[]): void {
  const spaceKey = (ref: { id: string; version: number }) => commandKey(ref.id, ref.version);
  const byKey = new Map(spaces.map((item) => [spaceKey(item.space), item.space]));
  for (const { space, loc } of spaces) {
    if (space.parent === null) continue;
    if (!byKey.has(spaceKey(space.parent)))
      fail("UNKNOWN_PARENT", `${loc}.parent`, "parent is not a space of the pack");
    const seen = new Set<string>();
    for (
      let next: SpaceEntry | undefined = space;
      next?.parent;
      next = byKey.get(spaceKey(next.parent))
    ) {
      if (seen.has(spaceKey(next))) {
        if (next === space)
          fail("PARENT_CYCLE", `${loc}.parent`, "the space hierarchy must be acyclic");
        break;
      }
      seen.add(spaceKey(next));
    }
  }
  const located = spaces.flatMap(({ space, loc }) =>
    space.regions.map((region, index) => ({ region, path: `${loc}#regions[${index}]` })),
  );
  const issue = semanticHierarchyIssues(
    located.map((item) => item.region),
    undefined,
    "regions",
  )[0];
  if (issue === undefined) return;
  const [, index, rest] = /^regions\[(\d+)\](.*)$/u.exec(issue.path)!;
  fail(
    issue.code === "parent-cycle" ? "PARENT_CYCLE" : "UNKNOWN_PARENT",
    `${located[Number(index)]!.path}${rest}`,
    issue.message,
  );
}

/** Rules: a domain RuleDefinition checked against the command catalog. */
export function parseRule(
  decoded: unknown,
  entry: ResourceEntry,
  loc: string,
  catalog: WorldPackPorts["commandCatalog"],
): RuleDefinition {
  let rule: RuleDefinition;
  try {
    rule = validateRuleDefinition(decoded, catalog ?? [], "rule");
  } catch (error) {
    if (error instanceof RuleValidationError)
      return fail("INVALID_RULE", `${loc}#${error.path}`, error.message);
    return fail("INVALID_RULE", `${loc}#rule`, "rule could not be read");
  }
  if (rule.id !== entry.id || rule.version !== entry.version)
    fail("RESOURCE_IDENTITY_MISMATCH", loc, "resource id/version differ from the manifest");
  return deepFreeze(rule);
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

/** A world behaviour policy resource: `{ type, policy }` validated by the domain. */
export function parseBehaviorPolicy(
  decoded: Rec,
  packId: string,
  packVersion: string,
  loc: string,
  /** The pack's archetypes, each `id@version`. */
  archetypes: readonly string[],
): WorldBehaviorPolicy {
  const record = exact(decoded, ["type", "policy"], [], loc, "MALFORMED_RESOURCE");
  if (!isRecord(record.policy)) fail("INVALID_POLICY", `${loc}#policy`, "expected a policy record");
  if (Object.hasOwn(record.policy, "resourcePerception"))
    fail("INVALID_POLICY", `${loc}#policy.resourcePerception`, "derived from perception policy");
  const policy = record.policy as unknown as WorldBehaviorPolicy;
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
    fail(
      surfaceBudgetRefused(error) ? "SURFACE_BUDGET_EXCEEDED" : "INVALID_POLICY",
      `${loc}#${domainPath(error) || "policy"}`,
      error instanceof Error ? error.message : "invalid behaviour policy",
    );
  }
  return deepFreeze(policy);
}
