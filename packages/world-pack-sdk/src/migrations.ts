import {
  fail,
  type Report,
  readEach,
  readTogether,
  WorldPackError,
  type WorldPackIssue,
} from "./errors.js";
import { resolveWorldPackLimits } from "./limits.js";
import type {
  MigrationEntry,
  MigrationStep,
  PlannedMigrationStep,
  ResourceEntry,
  WorldPackPorts,
} from "./manifest/types.js";
import {
  type Catalog,
  cloneData,
  deepFreeze,
  plainData,
  readStep,
} from "./validation/collections.js";
import { compareSemver, compareText, exact, isRecord, semver } from "./validation/shape.js";

/** Parses one migration resource document against its manifest entry. */
export function parseMigration(
  decoded: unknown,
  entry: ResourceEntry,
  loc: string,
  manifestVersion: string,
  catalog: Catalog,
  ports: WorldPackPorts,
): MigrationEntry {
  return deepFreeze(
    readTogether<MigrationEntry>((attempt, report) => {
      const record = exact(
        decoded,
        ["id", "version", "fromPackVersion", "toPackVersion", "steps"],
        [],
        loc,
        "MALFORMED_RESOURCE",
        report,
      );
      if (record.id !== entry.id || record.version !== entry.version)
        report("RESOURCE_IDENTITY_MISMATCH", loc, "resource id/version differ from the manifest");
      const at = `${loc}.toPackVersion`;
      const from = attempt(() => semver(record.fromPackVersion, `${loc}.fromPackVersion`));
      const to = attempt(() => semver(record.toPackVersion, at));
      if (from && to && compareSemver(from, to) >= 0)
        report("INVALID_MIGRATION", at, "fromPackVersion must be below toPackVersion");
      if (to && compareSemver(to, semver(manifestVersion, "manifest.version")) > 0)
        report("INVALID_MIGRATION", at, "toPackVersion is above the pack version");
      const steps = attempt(() => readSteps(record.steps, `${loc}#steps`, catalog, ports));
      return {
        ...entry,
        fromPackVersion: record.fromPackVersion as string,
        toPackVersion: record.toPackVersion as string,
        steps,
      };
    }),
  );
}

function readSteps(
  raw: unknown,
  path: string,
  catalog: Catalog,
  ports: WorldPackPorts,
): MigrationStep[] {
  const limits = resolveWorldPackLimits(ports);
  if (!Array.isArray(raw)) return fail("MALFORMED_RESOURCE", path, "expected an array");
  if (raw.length === 0) fail("INVALID_MIGRATION", path, "at least one step is required");
  if (raw.length > limits.migrationSteps)
    fail("LIMIT_EXCEEDED", path, `at most ${limits.migrationSteps} steps`);
  const keys = new Set<string>();
  const read = (payload: unknown, _: unknown, where: string) => {
    if (!isRecord(payload) || !plainData(payload, 0))
      fail("INVALID_MIGRATION", where, "expected a plain data record");
    try {
      ports.canonicalBytes(payload);
    } catch {
      fail("INVALID_MIGRATION", where, "payload cannot be canonically encoded");
    }
    return cloneData(payload) as Readonly<Record<string, unknown>>;
  };
  return readEach(raw, (item, index) =>
    readStep(item, `${path}[${index}]`, keys, catalog, "step", read, "MALFORMED_RESOURCE"),
  );
}

/**
 * Chain rules over migrations in manifest order: one migration per origin version and every
 * destination is the pack version or another migration's origin. Returns them by origin. One that
 * could not be read is undefined, and may be the origin another lacks.
 */
export function checkMigrationChains(
  migrations: readonly (MigrationEntry | undefined)[],
  manifestVersion: string,
  report: Report,
): MigrationEntry[] {
  const origins = new Set<string>();
  migrations.forEach((item, index) => {
    if (item && origins.has(item.fromPackVersion))
      report("AMBIGUOUS_MIGRATION", `manifest.migrations[${index}]`, "origin version used twice");
    if (item) origins.add(item.fromPackVersion);
  });
  const read = migrations.filter((item) => item !== undefined);
  if (read.length === migrations.length)
    read.forEach((item, index) => {
      if (item.toPackVersion !== manifestVersion && !origins.has(item.toPackVersion))
        report(
          "MIGRATION_GAP",
          `manifest.migrations[${index}].toPackVersion`,
          "destination is neither the pack version nor another migration's origin",
        );
    });
  return read.sort(
    (left, right) =>
      compareSemver(semver(left.fromPackVersion, ""), semver(right.fromPackVersion, "")) ||
      compareText(left.id, right.id),
  );
}

/** The canonical, normalized migration-set entries. */
export const migrationSetEntries = (migrations: readonly MigrationEntry[]) =>
  migrations.map((item) => ({
    id: item.id,
    version: item.version,
    path: item.path,
    sha256: item.sha256,
    fromPackVersion: item.fromPackVersion,
    toPackVersion: item.toPackVersion,
    steps: item.steps.map((step) => ({
      key: step.key,
      type: step.type,
      version: step.version,
      payload: step.payload,
    })),
  }));

export type MigrationPlanResult =
  | { readonly ok: true; readonly value: readonly PlannedMigrationStep[] }
  | { readonly ok: false; readonly error: WorldPackIssue };

function chainOf(pack: unknown, from: string): readonly MigrationEntry[] {
  if (!isRecord(pack) || typeof pack.version !== "string" || !Array.isArray(pack.migrations))
    return fail("MALFORMED_SOURCE", "pack", "expected a validated world pack");
  const migrations = pack.migrations as MigrationEntry[];
  const byOrigin = new Map(migrations.map((item) => [item.fromPackVersion, item]));
  const chain: MigrationEntry[] = [];
  let at = from;
  if (at !== pack.version && !byOrigin.has(at))
    return fail("UNSUPPORTED_MIGRATION", "fromPackVersion", "no migration starts at this version");
  while (at !== pack.version) {
    const next = byOrigin.get(at);
    if (next === undefined || chain.length > migrations.length)
      return fail("UNSUPPORTED_MIGRATION", "fromPackVersion", "the chain does not reach the pack");
    chain.push(next);
    at = next.toPackVersion;
  }
  return chain;
}

/**
 * Pure, total and frozen: the ordered steps still to apply when `completedSteps` of the full
 * chain from `fromPackVersion` to the pack version are already done.
 */
export function planWorldPackMigration(
  pack: unknown,
  fromPackVersion: unknown,
  completedSteps: unknown,
): MigrationPlanResult {
  try {
    if (typeof fromPackVersion !== "string")
      return fail("UNSUPPORTED_MIGRATION", "fromPackVersion", "expected a version string");
    const chain = chainOf(pack, fromPackVersion);
    const all: PlannedMigrationStep[] = chain.flatMap((item) =>
      item.steps.map((step) => ({
        stepId: `${item.id}@${item.version}/${step.key}`,
        fromPackVersion: item.fromPackVersion,
        toPackVersion: item.toPackVersion,
        type: step.type,
        version: step.version,
        payload: cloneData(step.payload) as Readonly<Record<string, unknown>>,
      })),
    );
    if (
      typeof completedSteps !== "number" ||
      !Number.isSafeInteger(completedSteps) ||
      completedSteps < 0 ||
      completedSteps > all.length
    )
      return fail(
        "INVALID_MIGRATION_CURSOR",
        "completedSteps",
        `expected an integer from 0 to ${all.length}`,
      );
    return { ok: true, value: deepFreeze(all.slice(completedSteps)) };
  } catch (error) {
    if (error instanceof WorldPackError)
      return { ok: false, error: { code: error.code, path: error.path, message: error.message } };
    return {
      ok: false,
      error: { code: "MALFORMED_SOURCE", path: "pack", message: "pack could not be read" },
    };
  }
}
