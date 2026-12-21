// Records the schema this tree releases in db/released/ (db/upgrades/README.md): the baseline text,
// this build's schema version, every released version and every upgrade's digest. `pnpm check`
// compares the tree with this record; the release runbook runs it before a release is cut.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { baselineText, listUpgrades, releasedDirectory } from "./upgrades.mjs";

const upgrades = await listUpgrades();
const head = upgrades.length;
const recordPath = path.join(releasedDirectory, "release.json");
let versions = [];
try {
  versions = JSON.parse(await readFile(recordPath, "utf8")).versions;
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
}
versions = [...new Set([...versions, head])].sort((a, b) => a - b);
const digests = upgrades.map(
  (upgrade) => `    ${JSON.stringify(upgrade.name)}: "${upgrade.sha256}"`,
);
// Written as Biome formats it, so `pnpm check` accepts the file unchanged.
const record = [
  "{",
  `  "schemaVersion": ${head},`,
  `  "versions": [${versions.join(", ")}],`,
  digests.length === 0 ? `  "upgrades": {}` : `  "upgrades": {\n${digests.join(",\n")}\n  }`,
  "}",
  "",
].join("\n");
await mkdir(releasedDirectory, { recursive: true });
await writeFile(path.join(releasedDirectory, "schema.sql"), await baselineText());
await writeFile(recordPath, record);
console.log(
  `db/released records schema version ${head} (released versions ${versions.join(", ")})`,
);
