import {
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  type RuntimeAuthorizationContext,
  replayToSequence,
  type WorldPartitionScope,
} from "@clockgrove/application";
import {
  PostgreSqlArtifactStore,
  type PostgreSqlClient,
  PostgreSqlJournalRangeSource,
  PostgreSqlRuleFiringStore,
  PostgreSqlSnapshotStore,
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
