import assert from "node:assert/strict";
import path from "node:path";
import { withEnvironmentDatabase } from "../infra-plan.mjs";
import { readWorld } from "../world/repository.mjs";
import { root } from "./evidence.mjs";
import { wave8ScenarioReplays } from "./wave8-scenarios.mjs";

async function localJournal(run) {
  const { applyMigrations, withDisposableDatabase } = await import("../database/lib.mjs");
  return withDisposableDatabase(
    async ({ tools, environment, withLoopbackTransport }) => {
      await applyMigrations(tools, environment);
      return withLoopbackTransport((port) =>
        run({
          host: "127.0.0.1",
          port,
          user: environment.PGUSER,
          database: environment.PGDATABASE,
          password: environment.PGPASSWORD,
          ssl: false,
        }),
      );
    },
    { deadlineMs: 15 * 60_000 },
  );
}

/** Require both deployed replay and the target database's command path for scenario credit. */
export async function wave8Products({ candidate, deploy }) {
  const worker = await wave8ScenarioReplays({ candidate, deploy });
  const { journalReplays } = await import("../../apps/runtime/local/wave8-products.ts");
  // The final entry's first pack is the live world. Use its two other packs for
  // the Journal and keep all three Worker goldens mandatory.
  const runs = [...worker.primary.slice(0, -1), ...worker.additional];
  const run = (config) => journalReplays(config, runs);
  let journal;
  const env = process.env;
  if (env.CLOCKGROVE_CLOUD_ENVIRONMENT === undefined) {
    journal = await localJournal(run);
  } else {
    assert.equal(env.CLOCKGROVE_CLOUD_ENVIRONMENT, "staging");
    const directory = path.resolve(env.CLOCKGROVE_CLOUD_WORLD);
    assert.equal(directory, path.join(root, "worlds/fixture"));
    journal = await withEnvironmentDatabase(
      "staging",
      (connectionString) => run({ connectionString }),
      await readWorld(directory),
    );
  }
  return { ...worker, name: "scenarios", journal };
}
