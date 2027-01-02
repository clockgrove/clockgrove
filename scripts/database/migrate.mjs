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

// Only staging and explicitly disposable databases may discard an earlier schema.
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
      : `database schema: ${outcome}`,
  );
}
