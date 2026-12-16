import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  allowDecision,
  continueWorldCommand,
  type DueWorkPorts,
  executeWorldCommand,
  provisionWorld,
} from "@clockgrove/application";
import { decodeOpaqueId, decodePrivacyCeiling } from "@clockgrove/contracts";
import {
  canonicalBytes,
  executeWorldKernel,
  sha256Hex,
  type WorldKernelOutcome,
} from "@clockgrove/kernel";
import {
  type PostgreSqlClient,
  PostgreSqlDueWorkReader,
  PostgreSqlWorldCommandJournal,
  PostgreSqlWorldProvisioningStore,
  WORLD_COMMAND_TIMEOUTS,
} from "@clockgrove/persistence";
import {
  createSimulatorPackPorts,
  runScenario,
  type ScenarioKernelDriver,
} from "@clockgrove/simulator";
import { decodeResource, validateWorldPack } from "@clockgrove/world-pack-sdk";
import { Client, type ClientConfig } from "pg";
import {
  parseReference,
  scenarioReference,
  valueHash,
} from "../../../packages/simulator/cli/reference.js";
import { behaviorPackOf } from "../../../packages/simulator/src/genesis.js";
import type { hostedScenarioReplays } from "./wave8-scenarios.js";
import { packWorld } from "./world-pack.js";

type Replay = Awaited<ReturnType<typeof hostedScenarioReplays>>["primary"][number];
const sha256 = async (bytes: Uint8Array) => sha256Hex(bytes);
// Match journal-parity-long-run.ts for the pack-authored kernel budgets.
const timeouts = {
  ...WORLD_COMMAND_TIMEOUTS,
  statementTimeoutMs: 600_000,
  idleInTransactionTimeoutMs: 600_000,
};

async function journalScenario(db: Client, replay: Replay) {
  const directory = path.resolve(import.meta.dirname, "../../..", replay.pack);
  const { source, artifact, birth, firstSpace } = await packWorld(directory);
  const validated = await validateWorldPack(source, createSimulatorPackPorts({ sha256 }));
  assert(validated.ok);
  const behavior = behaviorPackOf(validated.value, artifact);
  assert(behavior);
  const installed = { behaviorFor: async () => behavior };
  const reference = parseReference(
    await readFile(path.join(directory, "goldens", `${replay.scenario}.json`)),
  );
  assert(reference);
  assert.equal(reference.bundleHash, replay.bundleHash);
  assert.equal(reference.sha256, replay.sha256);
  const scenario = decodeResource(
    await readFile(path.join(directory, "scenarios", `${replay.scenario}.json`)),
    "scenario",
  );
  const authorization = {
    tenantId: decodeOpaqueId(birth.world.tenantId, "TenantId"),
    principalId: decodeOpaqueId("principal-wave8-qualification", "PrincipalId"),
    privacyCeiling: decodePrivacyCeiling({ version: 1, allowedCategories: ["public_scene"] }),
  };
  const target = {
    tenantId: authorization.tenantId,
    worldId: decodeOpaqueId(birth.world.worldId, "WorldId"),
    timelineId: decodeOpaqueId(birth.world.timelineId, "TimelineId"),
  };
  const partition = `${birth.world.partitionId}:${firstSpace}`;
  const route = {
    partitionId: decodeOpaqueId(partition, "PartitionId"),
    spaceId: decodeOpaqueId(firstSpace, "SpaceId"),
    streamId: decodeOpaqueId(`${partition}:stream`, "StreamId"),
  };

  // Adapter transactions are nested inside a rollback-only plan transaction. No command
  // can publish its provisioning, receipts, dispatches or events to another session.
  const client: PostgreSqlClient = {
    query(text, values = []) {
      if (text === "BEGIN") return db.query("SAVEPOINT command");
      if (text === "COMMIT") return db.query("RELEASE SAVEPOINT command");
      if (text === "ROLLBACK") return db.query("ROLLBACK TO SAVEPOINT command");
      return db.query(text, [...values]);
    },
  };
  let active = false;
  async function startPlan() {
    if (active) await db.query("ROLLBACK");
    await db.query("BEGIN");
    active = true;
    await db.query("SELECT set_config('lock_timeout', $1, true)", [String(timeouts.lockTimeoutMs)]);
    await db.query(
      "INSERT INTO clockgrove.tenants (tenant_id, display_name) VALUES ($1, 'qualification')",
      [target.tenantId],
    );
    await db.query(
      "INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES ($1, $2)",
      [target.tenantId, authorization.principalId],
    );
    await provisionWorld(
      { authorization, caseId: "wave8-qualification", source, artifact },
      {
        store: new PostgreSqlWorldProvisioningStore(client),
        genesis: { seed: async () => ({ ok: true, birth }) },
        decodeResource,
      },
    );
  }

  const plans: { name: string; kernelCalls: number }[] = [];
  function driver(name: string): ScenarioKernelDriver {
    const plan = { name, kernelCalls: 0 };
    plans.push(plan);
    let started = false;
    return {
      async call(input) {
        if (!started) {
          await startPlan();
          started = true;
        }
        let captured: WorldKernelOutcome | undefined;
        const ports: DueWorkPorts = {
          journal: new PostgreSqlWorldCommandJournal(client, undefined, undefined, timeouts),
          behavior: installed,
          dueWork: new PostgreSqlDueWorkReader(client),
          kernel(locked) {
            // The simulator settles cognition between steps outside the physical journal.
            captured = executeWorldKernel(
              input.learnedCognition === undefined
                ? locked
                : { ...locked, learnedCognition: input.learnedCognition },
            );
            plan.kernelCalls++;
            return captured;
          },
        };
        if (input.continuation !== undefined) {
          assert(await continueWorldCommand({ authorization, target, route }, ports));
        } else {
          assert(input.input.kind === "command");
          const { command } = input.input;
          const authorityDecision = allowDecision({
            ...target,
            commandId: command.commandId,
            attribution: command.attribution,
            inputs: {
              principalId: authorization.principalId,
              roles: [],
              grants: [],
              privacyCeiling: authorization.privacyCeiling,
            },
          });
          await executeWorldCommand(
            {
              authorization,
              route,
              command,
              commandBytes: canonicalBytes(command),
              authorityDecision,
            },
            ports,
          );
        }
        return captured;
      },
    };
  }
  try {
    const result = await runScenario({ source, artifact, scenario }, { sha256, driver });
    assert(result.ok);
    assert(plans.length > 0 && plans.every((plan) => plan.kernelCalls > 0));
    const actual = scenarioReference(result.value.bytes);
    assert.deepEqual(
      actual.runs.map(({ name }) => name),
      reference.runs.map(({ name }) => name),
    );
    for (const [index, expected] of reference.runs.entries()) {
      const run = actual.runs[index];
      assert(expected.parity && run);
      assert.equal(run.finalStateHash, expected.finalStateHash);
      // An exact retry is a revision conflict in the pure simulator. The Journal
      // must answer from the receipt without another kernel call or event.
      const steps = expected.parity.steps.map((step) =>
        step.retryConflict === true
          ? {
              identity: step.identity,
              retryConflict: false,
              outcome: valueHash({ status: "stored", calls: 0, events: 0 }),
            }
          : step,
      );
      assert.deepEqual(run.parity, { ...expected.parity, steps });
    }
    return { ...replay, plans };
  } finally {
    if (active) await db.query("ROLLBACK");
    const remaining = await db.query("SELECT 1 FROM clockgrove.tenants WHERE tenant_id = $1", [
      target.tenantId,
    ]);
    assert.equal(remaining.rowCount, 0);
  }
}

/** Verify each golden’s Journal parity hashes through application commands on PostgreSQL. */
export async function journalReplays(config: ClientConfig, replays: Replay[]) {
  const db = new Client({
    ...config,
    connectionTimeoutMillis: 30_000,
    query_timeout: timeouts.statementTimeoutMs,
  });
  db.on("error", () => {}); // Never log connection details on a disconnect.
  try {
    await db.connect();
    if (!config.connectionString) await db.query("SET ROLE clockgrove_migrator");
    const results = [];
    for (const replay of replays) results.push(await journalScenario(db, replay));
    return results;
  } finally {
    await db.end();
  }
}
