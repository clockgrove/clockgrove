import assert from "node:assert/strict";
import {
  allowDecision,
  continueWorldCommand,
  type DueWorkPorts,
  executeWorldCommand,
  plainValue,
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
  installAuthorization,
  type PostgreSqlClient,
  PostgreSqlDueWorkReader,
  PostgreSqlWorldCommandJournal,
  PostgreSqlWorldProvisioningStore,
  WORLD_COMMAND_TIMEOUTS,
} from "@clockgrove/persistence";
import {
  behaviorPackOf,
  createSimulatorPackPorts,
  runScenario,
  type ScenarioKernelDriver,
} from "@clockgrove/simulator";
import {
  decodeResource,
  validateWorldPack,
  type WorldPackArtifactRef,
} from "@clockgrove/world-pack-sdk";
import { seedProvisioningBirth } from "./provisioning-birth.js";
import { QualificationJournal } from "./qualification-journal.js";

const valueHash = (value: unknown) => sha256Hex(canonicalBytes(plainValue(value)));
const sha256 = async (bytes: Uint8Array) => sha256Hex(bytes);
// Match journal-parity-long-run.ts for the pack-authored kernel budgets.
const timeouts = {
  ...WORLD_COMMAND_TIMEOUTS,
  statementTimeoutMs: 600_000,
  idleInTransactionTimeoutMs: 600_000,
};

export async function journalScenario(
  db: PostgreSqlClient,
  {
    source,
    artifact,
    scenario,
  }: { source: unknown; artifact: WorldPackArtifactRef; scenario: unknown },
  liveTenant: string,
) {
  const seeded = await seedProvisioningBirth(artifact, source);
  assert(seeded.ok);
  const { birth } = seeded;
  assert.notEqual(birth.world.tenantId, liveTenant);
  const firstSpace = birth.spaces[0]?.spaceId;
  assert(firstSpace);
  const validated = await validateWorldPack(source, createSimulatorPackPorts({ sha256 }));
  assert(validated.ok);
  const behavior = behaviorPackOf(validated.value, artifact);
  assert(behavior);
  const installed = { behaviorFor: async () => behavior };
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
      // Birth checks the decision's xmin against the top-level transaction ID.
      // Savepoints assign subtransaction IDs, so join the plan transaction directly.
      if (/^BEGIN\b/u.test(text) || text === "COMMIT" || text === "ROLLBACK")
        return Promise.resolve({ rows: [] });
      return db.query(text, values);
    },
  };
  let active = false;
  const plans: {
    name: string;
    kernelCalls: number;
    finalStateHash: string;
    events: string;
    receipts: number;
  }[] = [];
  let current: { name: string; kernelCalls: number; journal: QualificationJournal } | undefined;
  async function finishPlan() {
    if (!current) return;
    const { name, kernelCalls, journal } = current;
    const stored = await journal.verify(
      client,
      authorization,
      { ...target, partitionId: route.partitionId },
      route.streamId,
    );
    plans.push({ name, kernelCalls, ...stored });
    await db.query("ROLLBACK");
    active = false;
    current = undefined;
  }
  async function startPlan() {
    await finishPlan();
    await db.query("BEGIN");
    active = true;
    await installAuthorization(db, authorization);
    await db.query("SELECT set_config('lock_timeout', $1, true)", [String(timeouts.lockTimeoutMs)]);
    // RLS requires the qualification principal and the job's isolated bootstrap tenant.
    const tenant = await db.query(
      "SELECT 1 FROM clockgrove.tenants WHERE tenant_id = $1 AND display_name = 'wave8-qualification' FOR UPDATE",
      [target.tenantId],
    );
    assert.equal(tenant.rows.length, 1);
    await provisionWorld(
      { authorization, caseId: "wave8-qualification", source, artifact },
      {
        store: new PostgreSqlWorldProvisioningStore(client),
        genesis: { seed: async () => ({ ok: true, birth }) },
        decodeResource,
      },
    );
  }

  function driver(name: string): ScenarioKernelDriver {
    const plan = { name, kernelCalls: 0, journal: new QualificationJournal() };
    let started = false;
    return {
      async call(input) {
        if (!started) {
          await startPlan();
          current = plan;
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
          const result = await continueWorldCommand({ authorization, target, route }, ports);
          assert(result);
          plan.journal.receipt(result, captured);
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
          const result = await executeWorldCommand(
            {
              authorization,
              route,
              command,
              commandBytes: canonicalBytes(command),
              authorityDecision,
            },
            ports,
          );
          plan.journal.receipt(result, captured, command.commandId);
        }
        return captured;
      },
    };
  }
  try {
    const result = await runScenario({ source, artifact, scenario }, { sha256, driver });
    assert(result.ok);
    await finishPlan();
    const { runs } = result.value.bundle;
    assert(plans.length > 0 && plans.length === runs.length);
    return runs.map((run, index) => {
      const plan = plans[index];
      assert(plan && plan.name === run.name && plan.kernelCalls > 0);
      assert.equal(plan.finalStateHash, run.finalStateHash);
      // Match the simulator CLI's referenceSteps without importing its filesystem helpers.
      const steps = run.commands.map(({ step, role, chunk, commandId, outcome }) => ({
        identity: valueHash({ step, role, chunk, commandId }),
        outcome: valueHash(outcome),
        ...(role === "retry"
          ? { retryConflict: (outcome as { code?: unknown }).code === "revision-conflict" }
          : {}),
      }));
      return {
        ...plan,
        randomState: valueHash(run.randomState.after),
        schedules: valueHash(run.schedule.remaining),
        stepsHash: valueHash(steps),
      };
    });
  } finally {
    if (active) await db.query("ROLLBACK");
  }
}
