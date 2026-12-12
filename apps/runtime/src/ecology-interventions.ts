import {
  type EcologyControlEvidence,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  type RuntimeAuthorizationContext,
  replayToSequence,
  type WorldCommandResult,
  type WorldPartitionScope,
} from "@clockgrove/application";
import {
  PostgreSqlArtifactStore,
  type PostgreSqlClient,
  PostgreSqlJournalRangeSource,
  PostgreSqlRuleFiringStore,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldOwnerReader,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import {
  decodeResource,
  type EcologyEnvelopePolicy,
  parseEcologyEnvelopePolicy,
} from "@clockgrove/world-pack-sdk";
import {
  type EcologyMeasurementWindow,
  type PhysicalEcologyMeasurements,
  readEcologyMeasurements,
} from "./ecology-measurements.js";
import type { RuntimeScope } from "./types.js";

export interface EcologyInterventionReport {
  /** Operational history cannot currently be read completely at a simulation journal cut. */
  readonly status: "incomplete";
  /** Whether the available physical measurements exceed the supplied declaration. */
  readonly physicalStatus: "inside" | "outside";
  readonly scope: WorldPartitionScope;
  readonly window: EcologyMeasurementWindow;
  readonly throughSimulationTime: bigint;
  /** Caller-supplied analysis declaration; this reader does not assert it is installed. */
  readonly declaration: EcologyEnvelopePolicy;
  readonly measurements: PhysicalEcologyMeasurements;
  readonly missing: readonly ["modelCalls", "dormantActivations"];
  readonly violations: readonly {
    readonly measure: keyof PhysicalEcologyMeasurements;
    readonly value: number;
    readonly min: number;
    readonly max: number;
    readonly ruleId?: string;
    readonly control: "undeclared" | "disabled" | "unavailable";
  }[];
  /** Incomplete analysis never authorizes a corrective command. */
  readonly commands: readonly [];
}

/**
 * Explicit, read-only analysis of an ecology window. Complete intervention evaluation is refused:
 * actor activation history is principal-private and lacks simulation-cut attribution. Missing
 * operational measurements must never be invented, even when the physical window is outside.
 */
export async function readEcologyInterventionReport(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: WorldPartitionScope,
  window: EcologyMeasurementWindow,
  declaration: unknown,
): Promise<EcologyInterventionReport> {
  const policy = parseEcologyEnvelopePolicy(declaration);
  const measurements = await readEcologyMeasurements(client, authorization, scope, window);
  // Use replay's physical time, not an unrelated journal event's metadata timestamp.
  const replay = await replayToSequence(
    authorization,
    scope,
    window.throughSequence,
    window.packHash,
    {
      events: new JournalRangeReader(
        new PostgreSqlJournalRangeSource(client, authorization),
        JOURNAL_EVENT_REGISTRY,
      ),
      snapshots: new PostgreSqlSnapshotStore(client),
      artifacts: new PostgreSqlArtifactStore(client),
      birth: new PostgreSqlWorldProvisioningStore(client),
      decodeResource,
    },
  );
  const throughSimulationTime = replay.state.simulationTime;
  if (throughSimulationTime - window.fromSimulationTime !== BigInt(policy.windowMs))
    throw new RangeError("ecology report duration must equal the declared windowMs");
  const ruleIds = Object.values(policy.controls ?? {});
  const controls = await new PostgreSqlRuleFiringStore(client).controlsAt(
    authorization,
    scope,
    ruleIds,
    undefined,
    window.throughSequence,
  );
  const worldDisabled = controls.some((control) => control.ruleId === null && !control.enabled);
  const disabled = new Set(
    controls.filter((control) => !control.enabled).map((control) => control.ruleId),
  );
  const violations: EcologyInterventionReport["violations"][number][] = [];
  for (const measure of Object.keys(measurements) as (keyof PhysicalEcologyMeasurements)[]) {
    const value = measurements[measure];
    const { min, max } = policy.measures[measure];
    if (value >= min && value <= max) continue;
    const ruleId = policy.controls?.[measure];
    violations.push(
      Object.freeze({
        measure,
        value,
        min,
        max,
        ...(ruleId === undefined ? {} : { ruleId }),
        control:
          ruleId === undefined
            ? "undeclared"
            : worldDisabled || disabled.has(ruleId)
              ? "disabled"
              : "unavailable",
      }),
    );
  }
  return Object.freeze({
    status: "incomplete",
    physicalStatus: violations.length === 0 ? "inside" : "outside",
    scope: Object.freeze({ ...scope }),
    window: Object.freeze({ ...window }),
    throughSimulationTime,
    declaration: policy,
    measurements,
    missing: Object.freeze(["modelCalls", "dormantActivations"] as const),
    violations: Object.freeze(violations),
    commands: Object.freeze([] as const),
  });
}

/** Result of an explicit installed-policy pass; operational measures remain incomplete. */
export interface EcologyInterventionPass {
  readonly report: EcologyInterventionReport;
  readonly controls: readonly WorldCommandResult[];
}

/**
 * Trip independently proven physical controls. An embedding host owns invocation and retries of
 * this immutable window; missing operational history never becomes a zero or an inside claim.
 */
export async function runEcologyInterventionPass(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: WorldPartitionScope & Pick<RuntimeScope, "spaceId">,
  window: EcologyMeasurementWindow,
  submit: (evidence: EcologyControlEvidence) => Promise<WorldCommandResult>,
): Promise<EcologyInterventionPass | undefined> {
  if (
    authorization.tenantId !== scope.tenantId ||
    authorization.principalId !== `system:world:${scope.worldId}`
  )
    throw new TypeError("ecology pass requires the world system principal");
  const installed = await new PostgreSqlWorldOwnerReader(client).installedResources(
    authorization,
    scope,
    "policies",
  );
  if (installed.contentHash !== window.packHash) throw new TypeError("ecology pack hash mismatch");
  const declarations = installed.resources
    .map((resource) => decodeResource(resource.content, resource.path))
    .filter(
      (value): value is Record<string, unknown> =>
        value !== null &&
        typeof value === "object" &&
        "type" in value &&
        value.type === "clockgrove.ecology-envelope-policy",
    );
  if (declarations.length === 0) return undefined;
  if (declarations.length !== 1) throw new TypeError("ecology policy must be unique");
  const report = await readEcologyInterventionReport(
    client,
    authorization,
    scope,
    window,
    declarations[0],
  );
  const ruleIds = [
    ...new Set(
      report.violations
        .filter(
          (violation) => violation.control === "unavailable" && violation.ruleId !== undefined,
        )
        .map((violation) => violation.ruleId!),
    ),
  ];
  const controls: WorldCommandResult[] = [];
  for (const ruleId of ruleIds) {
    controls.push(
      await submit({
        packHash: window.packHash,
        fromSimulationTime: window.fromSimulationTime,
        throughSequence: window.throughSequence,
        throughSimulationTime: report.throughSimulationTime,
        ruleId,
        violations: report.violations
          .filter((violation) => violation.ruleId === ruleId)
          .map(({ measure, value, min, max }) => ({ measure, value, min, max })),
      }),
    );
  }
  return Object.freeze({ report, controls: Object.freeze(controls) });
}
