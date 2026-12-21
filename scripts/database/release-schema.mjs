// Records this tree's schema version as released in db/released/ (db/upgrades/README.md): a new,
// never-edited baseline snapshot for it, the version, and its upgrades' digests. It only appends:
// it first refuses a tree `pnpm check` refuses, checked against the record as HEAD and the base
// commit hold it, so an edited released upgrade or a baseline change without an upgrade is never
// recorded as released. `pnpm test:db` keeps comparing the previous release plus its upgrades.
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { releasedAtCommit, schemaUpgradeProblems } from "../check-boundaries.mjs";
import { baseCommit } from "../check-test-budget.mjs";
import { repositoryRoot } from "./lib.mjs";
import {
  baselineText,
  listUpgrades,
  releasedDirectory,
  releasedSchema,
  snapshotName,
} from "./upgrades.mjs";

const problems = [];
for (const commit of new Set(["HEAD", baseCommit(repositoryRoot)]))
  problems.push(
    ...(await schemaUpgradeProblems(undefined, releasedAtCommit(repositoryRoot, commit))),
  );
if (problems.length > 0) {
  console.error(`db/released is unchanged; fix these first:\n${[...new Set(problems)].join("\n")}`);
  process.exit(1);
}
const upgrades = await listUpgrades();
const head = upgrades.length;
const released = await releasedSchema();
if (released.versions.includes(head)) {
  console.log(`db/released already records schema version ${head}`);
  process.exit(0);
}
const versions = [...released.versions, head];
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
await writeFile(path.join(releasedDirectory, snapshotName(head)), await baselineText(), {
  flag: "wx",
});
await writeFile(path.join(releasedDirectory, "release.json"), record);
console.log(
  `db/released records schema version ${head} (released versions ${versions.join(", ")})`,
);
