import { parseArgs } from "node:util";
import { applyMigrations, discoverPostgresTools } from "./lib.mjs";

/** The line the staging deploy prints when it recreated the schema; `scripts/ci/deploy.mjs` echoes it. */
export const stagingRecreatedNotice =
  "staging database recreated: it held another clockgrove schema, so every clockgrove schema was dropped and the db/schema baseline applied (staging holds test data only)";

/**
 * The line a deploy to `environment` prints when it recreated the schema: one whose configuration
 * marks its data disposable says so, `staging` included; unmarked staging keeps its own line.
 */
export function recreatedNotice(environment, disposable = false) {
  return environment === "staging" && !disposable
    ? stagingRecreatedNotice
    : `${environment} database recreated: it held another clockgrove schema, so every clockgrove schema was dropped and the db/schema baseline applied (the ${environment} environment's data is disposable)`;
}

// Creates the schema from the baseline in db/schema/ on an empty database. Before 1.0 a deployed
// database is recreated from the baseline: one that already holds another schema is refused, except
// on `--environment=staging`, whose data is test data, or with `--disposable`, given for an
// environment whose configuration marks its data disposable: there it is dropped and created again
// (docs/runbooks/infrastructure.md, docs/runbooks/database.md). Imported only for the notices, it
// does nothing.
if (import.meta.main) {
  const { values } = parseArgs({
    options: { environment: { type: "string" }, disposable: { type: "boolean" } },
  });
  const tools = await discoverPostgresTools();
  const outcome = await applyMigrations(tools, process.env, {
    recreateOtherSchema: values.environment === "staging" || values.disposable === true,
  });
  console.log(
    outcome === "recreated"
      ? recreatedNotice(values.environment, values.disposable === true)
      : "the database schema is created from the db/schema baseline",
  );
}
