// The schema baseline, the in-place upgrades and the released schema record (db/upgrades/README.md).
// Pure file reading: `applyMigrations` (lib.mjs), `pnpm check` and `pnpm db:release-schema` share it.
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const defaultDbDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../db");

export const upgradesDirectory = path.join(defaultDbDirectory, "upgrades");
export const releasedDirectory = path.join(defaultDbDirectory, "released");

export const upgradeNamePattern = /^\d{4}-[a-z0-9]+(?:-[a-z0-9]+)*\.sql$/u;
export const noTransactionMarker = "-- clockgrove:upgrade no-transaction";

export function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

/** The `db/schema/*.sql` files in name order. */
export async function baselineFiles(dbDirectory = defaultDbDirectory) {
  const directory = path.join(dbDirectory, "schema");
  return (await readdir(directory))
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => ({ name, path: path.join(directory, name) }));
}

export async function baselineText(dbDirectory = defaultDbDirectory) {
  const parts = [];
  for (const file of await baselineFiles(dbDirectory))
    parts.push(`-- db/schema/${file.name}\n${await readFile(file.path, "utf8")}`);
  return parts.join("\n");
}

/** @returns {Promise<{version: number, name: string, path: string, sha256: string, transaction: boolean}[]>} */
export async function listUpgrades(dbDirectory = defaultDbDirectory) {
  const directory = path.join(dbDirectory, "upgrades");
  let names;
  try {
    names = (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort();
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  const upgrades = [];
  for (const name of names) {
    if (!upgradeNamePattern.test(name))
      throw new Error(`db/upgrades/${name}: an upgrade is named NNNN-slug.sql`);
    const version = Number(name.slice(0, 4));
    if (version !== upgrades.length + 1)
      throw new Error(
        `db/upgrades/${name}: expected upgrade ${String(upgrades.length + 1).padStart(4, "0")}; upgrades are numbered contiguously from 0001`,
      );
    const file = path.join(directory, name);
    const text = await readFile(file, "utf8");
    upgrades.push({
      version,
      name,
      path: file,
      sha256: sha256(text),
      transaction: text.split("\n", 1)[0].trimEnd() !== noTransactionMarker,
    });
  }
  return upgrades;
}

/** The released record's file for schema version `version`: the baseline text that release shipped. */
export function snapshotName(version) {
  return `schema-${String(version).padStart(4, "0")}.sql`;
}

/**
 * The released record: `release.json` (`schemaVersion`, the newest released; `versions`; every
 * released upgrade's digest) and one never-edited baseline snapshot per released version.
 * @returns {Promise<{schemaVersion: number, versions: number[], upgrades: Record<string, string>, snapshot: (version: number) => Promise<string>}>}
 */
export async function releasedSchema(dbDirectory = defaultDbDirectory) {
  const directory = path.join(dbDirectory, "released");
  const record = JSON.parse(await readFile(path.join(directory, "release.json"), "utf8"));
  return {
    ...record,
    snapshot: (version) => readFile(path.join(directory, snapshotName(version)), "utf8"),
  };
}
