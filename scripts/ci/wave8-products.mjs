import assert from "node:assert/strict";
import path from "node:path";
import { withEnvironmentDatabase } from "../infra-plan.mjs";
import { readWorld } from "../world/repository.mjs";
import { root } from "./evidence.mjs";
import { wave8ScenarioReplays } from "./wave8-scenarios.mjs";

/** Require the deployed Worker to execute the application commands and read back its Journal. */
export async function wave8Products({ candidate, deploy }) {
  const run = () => wave8ScenarioReplays({ candidate, deploy }, true);
  const env = process.env;
  if (env.CLOCKGROVE_CLOUD_ENVIRONMENT === undefined) return run();
  assert.equal(env.CLOCKGROVE_CLOUD_ENVIRONMENT, "staging");
  const directory = path.resolve(env.CLOCKGROVE_CLOUD_WORLD);
  assert.equal(directory, path.join(root, "worlds/fixture"));
  await import("../../packages/simulator/cli/typescript-hooks.mjs");
  const { withQualificationTenants } = await import("../../apps/runtime/local/wave8-products.ts");
  return withEnvironmentDatabase(
    "staging",
    (connectionString) => withQualificationTenants(connectionString, run),
    await readWorld(directory),
  );
}
