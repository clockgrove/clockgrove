// The cloud check of one world environment, reaching no account: its queues, recovery, database and
// limits as the files a deploy publishes declare them. readWorldEnvironment has already held the
// configuration to the schema and the Wrangler file to it and to the runtime entry; this refuses
// what they allow but recovery or a queue cannot do without, and reports the rest.
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  deploymentSurface,
  optionalDurableObjects,
  requiredSecrets,
} from "../../infra/check-configuration.mjs";
import { shownValue } from "../check-secrets.mjs";
import { deployScope, requestLimits } from "../ci/deployment-authority.mjs";
import { root } from "../ci/evidence.mjs";
import { readWorldEnvironment } from "./repository.mjs";

export async function worldCloudCheck(world, environment) {
  const { config, secrets, wrangler } = await readWorldEnvironment(world, environment);
  const refuse = (section, field, rule) => {
    throw new Error(`${world.id} ${environment}: cloud check ${section}: ${field} ${rule}`);
  };
  const { manifest } = deploymentSurface(
    await readFile(path.join(root, "apps/runtime/src/cloudflare-entry.ts"), "utf8"),
  );
  const { resources, retention, budgets } = config;

  const producers = wrangler.queues?.producers ?? [];
  const consumers = wrangler.queues?.consumers ?? [];
  const queues = Object.entries(resources.queues).map(([key, { name, deadLetter }]) => {
    const field = `resources.queues.${shownValue(key)}`;
    const consumer = consumers.find(({ queue }) => queue === name);
    if (consumer === undefined) refuse("queues", field, "has no consumer in the Wrangler file");
    if (consumer.dead_letter_queue !== deadLetter)
      refuse("queues", field, "is consumed without its declared dead-letter queue");
    if (!(consumer.max_retries > 0)) refuse("queues", field, "is consumed with no retry");
    if (!producers.some(({ queue }) => queue === deadLetter))
      refuse("queues", `${field}.deadLetter`, "has no producer binding");
    const binding = producers.find(({ queue }) => queue === name)?.binding;
    if (binding === undefined) refuse("queues", field, "has no producer binding");
    return { name, deadLetter, binding, maxRetries: consumer.max_retries };
  });

  const reconciliation = manifest.crons.recoveries;
  if (!(wrangler.triggers?.crons ?? []).includes(reconciliation))
    refuse("recovery", "triggers.crons", "lacks the runtime's reconciliation cron");
  // Neon restores to a point in time only within the history it keeps.
  if (!(retention.databaseSeconds > 0))
    refuse("recovery", "retention.databaseSeconds", "keeps no history to restore from");

  const runtimeConnection = secrets.secrets.find(({ name }) => name === "DATABASE_URL");
  if (runtimeConnection?.consumer !== requiredSecrets.DATABASE_URL)
    refuse("database", "DATABASE_URL", "is not declared as the Hyperdrive runtime connection");
  const { project, branch, database, roles } = resources.database;

  const { ratelimits } = requestLimits(config, deployScope(world, environment));
  for (const { name } of ratelimits)
    if (!(manifest.rateLimits ?? []).includes(name))
      refuse("limits", name, "is not a rate-limiting binding of the runtime entry");

  return {
    world: { id: world.id, packVersion: world.packVersion },
    clockgroveCommit: world.clockgroveCommit,
    environment,
    queues,
    recovery: {
      reconciliationCron: reconciliation,
      deadLetters: queues.map(({ deadLetter }) => deadLetter),
      databaseHistorySeconds: retention.databaseSeconds,
      backupsBucket: resources.buckets.backups,
    },
    database: {
      hyperdrive: resources.hyperdrive,
      project,
      branch,
      database,
      roles,
      computeUnits: { min: budgets.databaseMinCu, max: budgets.databaseMaxCu },
    },
    limits: {
      requestLimit: ratelimits[0],
      ...(budgets.relay && { relayRequestLimit: ratelimits[1] }),
      ...(budgets.addressRequestsPerMinute && {
        addressRequestLimit: ratelimits.find(({ name }) => name === "ADDRESS_REQUEST_LIMIT"),
      }),
      requestsPerMinute: budgets.requestsPerMinute,
      modelMonthlyUsd: budgets.modelMonthlyUsd,
    },
    // Served only where the Wrangler file binds the private-game Durable Object.
    guests: {
      binding: "GUEST_DO" in optionalDurableObjects(wrangler, manifest) ? "GUEST_DO" : null,
    },
  };
}
