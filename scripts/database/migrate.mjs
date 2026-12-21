import path from "node:path";
import { parseArgs } from "node:util";
import { applyMigrations, discoverPostgresTools } from "./lib.mjs";

/** The line the staging deploy prints when it recreated the schema; `scripts/ci/deploy.mjs` echoes it. */
export const stagingRecreatedNotice =
  "staging database recreated: it held another clockgrove schema, so every clockgrove schema was dropped and the db/schema baseline applied (staging holds test data only)";

/** The line printed when the database's schema was upgraded in place, kept by `upgradedInPlacePattern`. */
export function upgradedInPlaceNotice(from, to) {
  return `database schema upgraded in place from version ${from} to ${to}`;
}

export const upgradedInPlacePattern =
  /^database schema upgraded in place from version (\d+) to (\d+)$/mu;

const outcomeNotices = {
  created: "the database schema is created from the db/schema baseline",
  claimed: "the database schema was already created from the db/schema baseline",
  unchanged: "the database schema is already at this release's version",
  recreated: stagingRecreatedNotice,
};

// Brings a deployed database's schema to this release's version, keeping its data (db/upgrades/README.md).
// A database that cannot be upgraded in place is refused, except on `--environment=staging`, whose data
// is test data: there it is dropped and created again (docs/runbooks/infrastructure.md). `--db` names
// another release's db/ directory (tests only). Imported only for the notices, it does nothing.
if (import.meta.main) {
  const { values } = parseArgs({
    options: { environment: { type: "string" }, db: { type: "string" } },
  });
  const tools = await discoverPostgresTools();
  let upgraded;
  const outcome = await applyMigrations(tools, process.env, {
    recreateOtherSchema: values.environment === "staging",
    ...(values.db === undefined ? {} : { dbDirectory: path.resolve(values.db) }),
    onUpgrade: (from, to) => {
      upgraded = upgradedInPlaceNotice(from, to);
    },
  });
  console.log(outcome === "upgraded" ? upgraded : outcomeNotices[outcome]);
}
