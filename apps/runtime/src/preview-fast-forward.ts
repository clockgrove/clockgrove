import {
  AuthorizationRefusedError,
  BranchRefusedError,
  decodeCanonicalNode,
  type PreviewRunFence,
  pairedPreviewFence,
  previewStepCommandId,
  TRUSTED_COMMAND_ISSUED_AT,
  type WorldCommandResult,
} from "@clockgrove/application";
import {
  type BrowserScope,
  type CommandId,
  decodeOpaqueId,
  type PairedFixtureAdmission,
  type PairedPreviewAdvanceRequest,
  type PairedPreviewAdvanceResult,
  type PreviewMaterialTarget,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { materialWorldEvent } from "@clockgrove/domain";
import type { PostgreSqlPreviewComparison } from "./preview-comparison.js";
import type {
  PreparedBuiltCommand,
  PreparedCommandFields,
  WorldCommandInput,
} from "./world-commands.js";

export type RunPairedFixture = (
  role: "control" | "preview",
  runKey: string,
) => Promise<PairedFixtureAdmission>;
interface PairPorts {
  runFixture?: RunPairedFixture;
  control(
    input: PairedPreviewAdvanceRequest,
    parent: TrustedExecutionContext,
    preview: TrustedExecutionContext,
    fence: PreviewRunFence,
    opening?: { controlRevision: string; previewRevision: string; simulationTime: string },
  ): ReturnType<typeof import("@clockgrove/persistence").controlPreviewRun>;
  materialTarget(
    input: PairedPreviewAdvanceRequest,
    parent: TrustedExecutionContext,
    preview: TrustedExecutionContext,
    fence: PreviewRunFence,
    proposal?: PreviewMaterialTarget,
  ): Promise<PreviewMaterialTarget | null>;
  firstMaterial(input: WorldCommandInput, context: TrustedExecutionContext): Promise<string | null>;
  preparePair: PostgreSqlPreviewComparison["prepare"];
  prepareCommand(
    scope: BrowserScope,
    context: TrustedExecutionContext,
    id: CommandId,
    build: (fields: PreparedCommandFields) => WorldCommandInput,
  ): Promise<PreparedBuiltCommand>;
  submit(input: WorldCommandInput, context: TrustedExecutionContext): Promise<WorldCommandResult>;
}

/** Repeating the request resumes a pair interrupted between its two independent journal commits. */
export async function fastForwardPreviewPair(
  input: PairedPreviewAdvanceRequest,
  parent: TrustedExecutionContext,
  participants: readonly [TrustedExecutionContext, TrustedExecutionContext],
  ports: PairPorts,
): Promise<PairedPreviewAdvanceResult> {
  const pair = await ports.preparePair(input, parent);
  if (pair.status === "withheld")
    throw new AuthorizationRefusedError("scoped private fork access required");
  if (pair.status !== "ready") throw new BranchRefusedError("branch_base_mismatch");
  const start = BigInt(pair.startTime);
  const last = (1n << 63n) - 1n;
  const cap = start + input.maxSpanMs > last ? last : start + input.maxSpanMs;
  const target = input.through === undefined ? cap : BigInt(input.through);
  if (target < start) throw new BranchRefusedError("branch_base_mismatch");
  let through = target > cap ? cap : target;
  let targetStop: PreviewMaterialTarget["stop"] | "horizon" =
    target > cap ? "span_limit" : "horizon";
  const { action } = input;
  const fence = pairedPreviewFence(input, parent.principalId);
  const registration = await ports.control(
    input,
    parent,
    participants[1],
    fence,
    input.fixtureTurn
      ? {
          controlRevision: pair.controlRevision,
          previewRevision: pair.previewRevision,
          simulationTime: pair.startTime,
        }
      : undefined,
  );
  if (action !== "advance")
    return {
      version: 1,
      runId: input.runId,
      controlVersion: registration.controlVersion,
      state: registration.state,
      commandId: registration.commandId,
    };
  let fixtureAdmission;
  if (input.fixtureTurn) {
    if (!ports.runFixture)
      throw new AuthorizationRefusedError("both scoped conversations required");
    const control = await ports.runFixture("control", fence.runKey);
    const preview = await ports.runFixture("preview", fence.runKey);
    fixtureAdmission = { control, preview };
    if (control !== "admitted" || preview !== "admitted")
      return {
        version: 1,
        runId: input.runId,
        through: start.toString(),
        stop: "model_budget",
        fixtureAdmission,
        modelCalls: control === "admitted" || preview === "admitted" ? 1 : 0,
      };
  }
  const prepare = async (
    timelineId: BrowserScope["timelineId"],
    context: TrustedExecutionContext,
    revision: string,
  ) => {
    const scope = { ...input.scope, timelineId };
    const id = previewStepCommandId(fence, timelineId);
    return ports.prepareCommand(scope, context, id, ({ epochs }) => ({
      scope,
      epochs,
      previewStep: fence,
      command: {
        schemaVersion: 1,
        type: "world.advance",
        commandId: id,
        target: {
          version: 1,
          tenantId: scope.tenantId,
          worldId: scope.worldId,
          timelineId,
          kind: "world",
          id: scope.worldId,
        },
        expected: { partitionRevision: BigInt(revision) },
        issuedAt: TRUSTED_COMMAND_ISSUED_AT,
        context: { version: 1, correlationId: decodeOpaqueId(id, "CorrelationId"), requestId: id },
        attribution: {
          effectiveActorId: context.principalId,
          causalRootActionId: decodeOpaqueId("action:" + id, "ActionId"),
        },
        payload: {
          schemaVersion: 1,
          targetTime: through,
          maxInputs: input.maxInputs,
          maxEvents: input.maxEvents,
        },
      },
    }));
  };
  if (input.target === "next_material_event") {
    const readTarget = (proposal?: PreviewMaterialTarget) =>
      ports.materialTarget(input, parent, participants[1], fence, proposal);
    let pinned = await readTarget();
    if (!pinned) {
      try {
        const times = await Promise.all(
          participants.map(async (context, index) => {
            const side = await prepare(
              index === 0 ? input.controlTimelineId : input.previewTimelineId,
              context,
              index === 0 ? pair.controlRevision : pair.previewRevision,
            );
            if (!side.tenantMember || !side.ready || !side.input)
              throw new AuthorizationRefusedError("ready preview required");
            if (side.mode?.mode === "read_only" || side.mode?.mode === "paused")
              throw new BranchRefusedError("branch_run_mode_refused");
            return ports.firstMaterial(side.input, context);
          }),
        );
        const first = times.reduce<bigint | null>(
          (earliest, time) =>
            time !== null && (earliest === null || BigInt(time) < earliest)
              ? BigInt(time)
              : earliest,
          null,
        );
        pinned = await readTarget({
          through: (first ?? cap).toString(),
          stop: first === null ? "span_limit" : "material_event",
        });
      } catch (error) {
        // A concurrent request can finish the plan and advance a sibling during our probe.
        pinned = await readTarget();
        if (!pinned) throw error;
      }
    }
    if (!pinned) throw new BranchRefusedError("branch_run_conflict");
    through = BigInt(pinned.through);
    targetStop = pinned.stop;
  }
  const control = await prepare(input.controlTimelineId, participants[0], pair.controlRevision);
  const preview = await prepare(input.previewTimelineId, participants[1], pair.previewRevision);
  for (const prepared of [control, preview]) {
    if (!prepared.tenantMember || !prepared.ready || !prepared.input)
      throw new AuthorizationRefusedError("ready preview required");
    if (prepared.mode?.mode === "read_only" || prepared.mode?.mode === "paused")
      throw new BranchRefusedError("branch_run_mode_refused");
  }
  const materialTimes: bigint[] = [];
  const execute = async (prepared: PreparedBuiltCommand, context: TrustedExecutionContext) => {
    const command = prepared.stored ?? (await ports.submit(prepared.input!, context));
    const { value, commandId } = command;
    if (value.status === "committed") {
      if (input.target === "next_material_event") {
        const first = command.events.find((event) => {
          // The journal envelope retains the typed kernel event; integration quantities live inside it.
          if (
            !event.payload ||
            typeof event.payload !== "object" ||
            !("kernelEvent" in event.payload)
          )
            throw new BranchRefusedError("branch_run_conflict");
          const decoded = decodeCanonicalNode(event.payload.kernelEvent) as {
            type: string;
            payload: unknown;
          };
          return materialWorldEvent(decoded);
        });
        if (first) materialTimes.push(BigInt(first.simulationTime));
      }
      return {
        commandId,
        stop: "horizon" as const,
        simulationTime: value.simulationTime,
        eventCount: value.eventCount,
      };
    }
    if (
      value.status === "refused" &&
      (value.refusal.code === "preview_step_budget" || value.refusal.path === "payload.maxEvents")
    )
      return { commandId, stop: "kernel_budget" as const, eventCount: 0 };
    return { commandId, stop: "command_refused" as const, eventCount: 0 };
  };
  const unchanged = await execute(control, participants[0]);
  const changed = await execute(preview, participants[1]);
  const stop = [unchanged, changed].find((run) => run.stop !== "horizon")?.stop ?? targetStop;
  if (
    input.target === "next_material_event" &&
    unchanged.stop === "horizon" &&
    changed.stop === "horizon"
  ) {
    // The ordinary committed journal on both siblings is the evidence for the typed stop.
    if (
      materialTimes.some((time) => time < through) ||
      (targetStop === "material_event") !== materialTimes.some((time) => time === through)
    )
      throw new BranchRefusedError("branch_run_conflict");
  }
  return {
    version: 1,
    runId: input.runId,
    through: through.toString(),
    stop,
    control: unchanged,
    preview: changed,
    modelCalls: fixtureAdmission ? 2 : 0,
    ...(fixtureAdmission ? { fixtureAdmission } : {}),
  };
}
