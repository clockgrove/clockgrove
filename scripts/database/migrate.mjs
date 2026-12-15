import { parseArgs } from "node:util";
import { applyMigrations, discoverPostgresTools } from "./lib.mjs";

/** The line the staging deploy prints when it recreated the schema; `scripts/ci/deploy.mjs` echoes it. */
export const stagingRecreatedNotice =
  "staging database recreated: it held another clockgrove schema, so every clockgrove schema was dropped and the db/schema baseline applied (staging holds test data only)";

// Creates the schema from the baseline in db/schema/ on an empty database. Before 1.0 a deployed
// database is recreated from the baseline: one that already holds another schema is refused, except
// on `--environment=staging`, whose data is test data: there it is dropped and created again
// (docs/runbooks/infrastructure.md). Imported only for the notice, it does nothing.
if (import.meta.main) {
  const { values } = parseArgs({ options: { environment: { type: "string" } } });
  const tools = await discoverPostgresTools();
  const outcome = await applyMigrations(tools, process.env, {
    recreateOtherSchema: values.environment === "staging",
  });
  console.log(
    outcome === "recreated"
      ? stagingRecreatedNotice
      : "the database schema is created from the db/schema baseline",
  );
}
