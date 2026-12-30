import { MAX_ID_OCTETS } from "../bounded-id.js";
import {
  type BrowserScope,
  decodeBrowserScope,
  type SelectionAction,
} from "../browser-protocol.js";
import type {
  AuthoringRisk,
  AuthoringSource,
  ChangesetAction,
  ChangesetAssumption,
  ChangesetRef,
  ChangesetTarget,
  ExpectedEffect,
} from "../changesets.js";
import {
  type ChangesetId,
  type CommandId,
  decodeOpaqueId,
  type ObjectId,
  type TimelineId,
} from "../ids.js";

import {
  ContractDecodeError,
  exactKeys,
  integer,
  literal,
  literalVersion,
  nonNegativeInteger,
  record,
  string,
} from "../validation.js";

import type { ComparedCausalEvents } from "./causal-events.js";

export type {
  ComparedCausalEvents,
  ComparedEventIdentity,
  ComparedEventSource,
} from "./causal-events.js";

export type PreviewDispatchIntents = Readonly<
  Record<import("../protocol.js").QueueChannel, number>
>;
export interface ComparedExecutionEvidence {
  readonly label: "consequence";
  readonly section: "execution-evidence";
  readonly status: "recorded";
  readonly through: string;
  readonly control: {
    readonly committedEvents: number;
    readonly retainedRoutineDecisions: number | null;
  };
  readonly preview: ComparedExecutionEvidence["control"];
  readonly forkRandomness: { readonly namedStreams: number; readonly previousDraws: string } | null;
  readonly windowRandomDraws: {
    readonly control: string | null;
    readonly preview: string | null;
  } | null;
  readonly dispatchIntents:
    | { readonly status: "withheld" | "unavailable" }
    | {
        readonly status: "recorded";
        readonly control: PreviewDispatchIntents | null;
        readonly preview: PreviewDispatchIntents | null;
      };
  readonly simulationCostMicrousd:
    | { readonly status: "withheld" | "unavailable" }
    | {
        readonly status: "recorded";
        readonly control: string | null;
        readonly preview: string | null;
      };
  readonly simulatedEffects:
    | { readonly status: "withheld" | "unavailable" }
    | {
        readonly status: "recorded";
        readonly control: number;
        readonly preview: number;
      };
  readonly authoringPreparation:
    | { readonly status: "withheld" | "unavailable" }
    | {
        readonly status: "recorded";
        readonly modelCalls: number;
        readonly costMicrousd: string | null;
      };
}

export interface CreatePreviewPair {
  readonly modelCallLimit?: number;
  readonly pairId: string;
  readonly scope: BrowserScope;
}

export interface PreviewPairHandles {
  readonly version: 1;
  readonly pairId: string;
  readonly previewTimelineId: TimelineId;
  readonly controlTimelineId: TimelineId;
}

export function decodeCreatePreviewPair(value: unknown): CreatePreviewPair {
  const { version, pairId, modelCallLimit, ...scope } = record(value, "previewPair");
  literalVersion(version, 1, "previewPair.version");
  const id = string(pairId, "previewPair.pairId");
  boundedComparisonIds([id]);
  return {
    pairId: id,
    scope: decodeBrowserScope(scope),
    ...(modelCallLimit === undefined
      ? {}
      : { modelCallLimit: nonNegativeInteger(modelCallLimit, "previewPair.modelCallLimit") }),
  };
}

/** An independent run of a signed newer version of an originally authored rule. */
export interface PreviewRuleExperiment {
  readonly base?: "retained";
  readonly scope: BrowserScope;
  readonly originalRunId: string;
  readonly previewTimelineId: TimelineId;
  readonly controlTimelineId: TimelineId;
  readonly changesetId: ChangesetId;
  readonly ruleId: string;
  readonly ruleVersion: number;
}

export function decodePreviewRuleExperiment(value: unknown): PreviewRuleExperiment {
  const {
    version,
    originalRunId,
    base,
    previewTimelineId,
    controlTimelineId,
    changesetId,
    ruleId,
    ruleVersion,
    ...scope
  } = record(value, "experiment");
  literalVersion(version, 1, "experiment.version");
  if (base !== undefined && base !== "retained")
    throw new ContractDecodeError("experiment.base", "expected retained");
  const result: PreviewRuleExperiment = {
    ...(base === undefined ? {} : { base }),
    scope: decodeBrowserScope(scope),
    originalRunId: string(originalRunId, "experiment.originalRunId"),
    previewTimelineId: decodeOpaqueId(previewTimelineId, "TimelineId"),
    controlTimelineId: decodeOpaqueId(controlTimelineId, "TimelineId"),
    changesetId: decodeOpaqueId(changesetId, "ChangesetId"),
    ruleId: string(ruleId, "experiment.ruleId"),
    ruleVersion: integer(ruleVersion, "experiment.ruleVersion"),
  };
  boundedComparisonIds([
    ...Object.values(result.scope),
    result.originalRunId,
    result.previewTimelineId,
    result.controlTimelineId,
    result.changesetId,
    result.ruleId,
  ]);
  if (!result.ruleId.length || !result.originalRunId.length || result.ruleVersion < 1)
    throw new ContractDecodeError(
      "experiment",
      "a rule, positive version and original run are required",
    );
  return result;
}

export interface PreviewIntentSummary {
  readonly intended: {
    readonly label: "intended";
    readonly changesetId: string;
    readonly changesetHash: string;
    readonly summary: string;
    readonly operations: readonly {
      readonly opId: string;
      readonly action: ChangesetAction;
      readonly target: ChangesetTarget | "resource" | "environment";
      readonly subject: ChangesetRef;
    }[];
  };
  readonly hypotheses: {
    readonly label: "hypothesis";
    readonly source: AuthoringSource;
    readonly assumptions: readonly ChangesetAssumption[];
    readonly expectedEffects: readonly ExpectedEffect[];
    readonly risks: readonly AuthoringRisk[];
  };
}

export type FirstPreviewDecisionChange = { readonly label: "consequence" } & (
  | { readonly status: "withheld" | "unchanged" }
  | {
      readonly status: "changed";
      readonly simulationTime: string;
      readonly actorId: ObjectId;
      /** A missing decision on this side of the comparison is null. */
      readonly control: SelectionAction | null;
      readonly preview: SelectionAction | null;
    }
);

/** One actor's first changed choice in two recorded, single-step runs of a parent's previews. */
interface PreviewComparisonWindow {
  readonly runId?: string;
  readonly scope: BrowserScope;
  readonly previewTimelineId: TimelineId;
  readonly controlTimelineId: TimelineId;
  readonly changesetId: ChangesetId;
  readonly previewCommandId: CommandId;
  readonly controlCommandId: CommandId;
  readonly through: string;
}

export type PreviewDecisionComparisonRequest = PreviewComparisonWindow &
  (
    | { readonly section: "physical-diff"; readonly limit: number; readonly cursor?: string }
    | { readonly section: "causal-events"; readonly limit: number; readonly cursor?: string }
    | { readonly section: "intent" }
    | { readonly section: "execution-evidence" }
    | { readonly section: "first-decision"; readonly actorId: ObjectId }
    | { readonly section: "actor-cognition"; readonly actorId: ObjectId }
    | { readonly section: "partition-metrics"; readonly resourceHolderId?: ObjectId }
  );

export const PREVIEW_METRICS_LIMITS = Object.freeze({
  documentBytes: 1_048_576,
  historicalEvents: 10_000,
  historicalEventBytes: 8_388_608,
});

export const PREVIEW_PHYSICAL_LIMITS = Object.freeze({
  page: 100,
  defaultPage: 25,
  records: 10_000,
  bytes: 1_048_576,
});
export type PhysicalRecordKind =
  | "entity"
  | "component"
  | "space"
  | "frame"
  | "asset-binding"
  | "rule"
  | "schedule";
export type PublicPhysicalValue = Readonly<
  Record<string, string | number | boolean | null | readonly string[]>
>;
export interface PhysicalDifference {
  readonly kind: PhysicalRecordKind;
  readonly id: string;
  readonly change: "added" | "removed" | "changed";
  readonly control: PublicPhysicalValue | null;
  readonly preview: PublicPhysicalValue | null;
}
export interface ComparedPhysicalPage {
  readonly label: "consequence";
  readonly section: "physical-diff";
  readonly status: "changed" | "unchanged";
  readonly through: string;
  readonly rows: readonly PhysicalDifference[];
  readonly nextCursor: string | null;
}

/** The actor's actual historical decision inputs. A ref alone means the source recorded no value. */
export interface ComparedCognitionRead {
  readonly ref: string;
  readonly targetObjectId?: string;
  readonly value?: number;
  readonly effectiveAt?: string;
}
export type ComparedCognitionKind =
  | { readonly status: "unchanged" }
  | {
      readonly status: "changed";
      readonly simulationTime: string;
      readonly ordinal: number;
      readonly control: readonly ComparedCognitionRead[] | null;
      readonly preview: readonly ComparedCognitionRead[] | null;
    };
export interface ComparedActorCognition {
  readonly label: "consequence";
  readonly section: "actor-cognition";
  readonly status: "changed" | "unchanged";
  readonly source: "recorded-decision-reads";
  readonly actorId: ObjectId;
  readonly through: string;
  readonly beliefs: ComparedCognitionKind;
  readonly memories: ComparedCognitionKind;
}

export interface PreviewPartitionMetrics {
  readonly livingPopulation: number | null;
  readonly resources: Readonly<Record<"food" | "water", string>>;
  readonly rainIntensityBp: number;
  readonly holder?: { readonly kind: "food" | "water"; readonly quantity: string } | null;
}
export interface ComparedPartitionMetrics {
  readonly label: "consequence";
  readonly section: "partition-metrics";
  readonly status: "changed" | "unchanged";
  readonly through: string;
  readonly control: PreviewPartitionMetrics;
  readonly preview: PreviewPartitionMetrics;
}
export function decodePreviewDecisionComparison(value: unknown): PreviewDecisionComparisonRequest {
  const v = record(value, "comparison");
  const {
    version,
    section,
    runId,
    previewTimelineId,
    controlTimelineId,
    changesetId,
    actorId,
    resourceHolderId,
    limit,
    cursor,
    previewCommandId,
    controlCommandId,
    through,
    ...scope
  } = v;
  literalVersion(version, 1, "comparison.version");
  const kind = literal(
    section,
    [
      "first-decision",
      "partition-metrics",
      "intent",
      "physical-diff",
      "causal-events",
      "actor-cognition",
      "execution-evidence",
    ] as const,
    "comparison.section",
  );
  const result = {
    ...optionalRunId("runId", runId),
    scope: decodeBrowserScope(scope),
    previewTimelineId: decodeOpaqueId(previewTimelineId, "TimelineId"),
    controlTimelineId: decodeOpaqueId(controlTimelineId, "TimelineId"),
    changesetId: decodeOpaqueId(changesetId, "ChangesetId"),
    previewCommandId: decodeOpaqueId(previewCommandId, "CommandId"),
    controlCommandId: decodeOpaqueId(controlCommandId, "CommandId"),
    through: comparisonTime(through),
  };
  boundedComparisonIds([
    ...Object.values(result.scope),
    result.previewTimelineId,
    result.controlTimelineId,
    result.changesetId,
    result.previewCommandId,
    result.controlCommandId,
  ]);
  if (kind !== "partition-metrics" && resourceHolderId !== undefined)
    throw new ContractDecodeError(
      "comparison.resourceHolderId",
      "only accepted in partition metrics",
    );
  if (
    kind !== "physical-diff" &&
    kind !== "causal-events" &&
    (cursor !== undefined || limit !== undefined)
  )
    throw new ContractDecodeError("comparison", "paging requires a physical or causal comparison");
  if (kind === "physical-diff") {
    if (actorId !== undefined)
      throw new ContractDecodeError("comparison.actorId", "only accepted for a decision");
    const size =
      limit === undefined
        ? PREVIEW_PHYSICAL_LIMITS.defaultPage
        : integer(limit, "comparison.limit");
    if (size < 1 || size > PREVIEW_PHYSICAL_LIMITS.page)
      throw new ContractDecodeError("comparison.limit", "page size out of range");
    if (
      cursor !== undefined &&
      (typeof cursor !== "string" || !/^[a-f0-9]{64}:[1-9][0-9]{0,4}$/u.test(cursor))
    )
      throw new ContractDecodeError("comparison.cursor", "invalid physical diff cursor");
    return { ...result, section: kind, limit: size, ...(cursor === undefined ? {} : { cursor }) };
  }
  if (kind === "first-decision" || kind === "actor-cognition") {
    const id = decodeOpaqueId(actorId, "ObjectId");
    boundedComparisonIds([id]);
    return { ...result, section: kind, actorId: id };
  }
  if (actorId !== undefined)
    throw new ContractDecodeError("comparison.actorId", "only accepted for a decision");
  if (kind === "causal-events") {
    const size = limit === undefined ? 50 : integer(limit, "comparison.limit");
    if (size < 1 || size > 100)
      throw new ContractDecodeError("comparison.limit", "expected 1 to 100");
    if (
      cursor !== undefined &&
      (typeof cursor !== "string" || !/^[0-9a-f]{64}:([1-9][0-9]{0,3})$/u.test(cursor))
    )
      throw new ContractDecodeError("comparison.cursor", "expected a bounded pair cursor");
    return { ...result, section: kind, limit: size, ...(cursor === undefined ? {} : { cursor }) };
  }
  if (kind === "intent" || kind === "execution-evidence" || resourceHolderId === undefined)
    return { ...result, section: kind };
  const id = decodeOpaqueId(resourceHolderId, "ObjectId");
  boundedComparisonIds([id]);
  return { ...result, section: kind, resourceHolderId: id };
}

function boundedComparisonIds(ids: readonly string[]) {
  const encoder = new TextEncoder();
  if (ids.some((id) => encoder.encode(id).length > MAX_ID_OCTETS))
    throw new ContractDecodeError("comparison", "ID exceeds the journal bound");
}

function optionalRunId<K extends "runId" | "previousRunId">(
  key: K,
  value: unknown,
): Partial<Record<K, string>> {
  if (value === undefined) return {};
  const id = string(value, key);
  boundedComparisonIds([id]);
  return { [key]: id } as Record<K, string>;
}

function comparisonTime(through: unknown) {
  if (
    typeof through !== "string" ||
    !/^(0|[1-9][0-9]{0,18})$/u.test(through) ||
    BigInt(through) > 9223372036854775807n
  )
    throw new ContractDecodeError(
      "comparison.through",
      "expected a nonnegative PostgreSQL bigint time",
    );
  return through;
}

export type PreviewDecisionComparison = (
  | FirstPreviewDecisionChange
  | ComparedActorCognition
  | ComparedPartitionMetrics
  | ComparedPhysicalPage
  | ComparedCausalEvents
  | ComparedExecutionEvidence
  | (PreviewIntentSummary & { readonly section: "intent"; readonly status: "ready" })
  | { readonly label: "consequence"; readonly status: "unavailable" }
) & { readonly mode?: "experimental" };

export interface PairedFixtureTurn {
  readonly fixture: "greeting-v1";
  readonly actorId: ObjectId;
  readonly controlSessionId: string;
  readonly previewSessionId: string;
}

function decodePairedFixtureTurn(value: unknown): PairedFixtureTurn {
  const path = "previewRun.fixtureTurn";
  const input = record(value, path);
  exactKeys(input, ["fixture", "actorId", "controlSessionId", "previewSessionId"], [], path);
  const controlSessionId = string(input.controlSessionId, path + ".controlSessionId");
  const previewSessionId = string(input.previewSessionId, path + ".previewSessionId");
  boundedComparisonIds([controlSessionId, previewSessionId]);
  if (controlSessionId === previewSessionId)
    throw new ContractDecodeError(path, "each branch requires its own session");
  return {
    fixture: literal(input.fixture, ["greeting-v1"] as const, path + ".fixture"),
    actorId: decodeOpaqueId(input.actorId, "ObjectId"),
    controlSessionId,
    previewSessionId,
  };
}

export type PairedFixtureAdmission = "admitted" | "preview_model_budget_exhausted";
export interface PairedFixtureEvidence {
  readonly control: PairedFixtureAdmission;
  readonly preview: PairedFixtureAdmission;
}

interface PairedPreviewAdvanceBase<Fixture>
  extends Pick<
    PreviewDecisionComparisonRequest,
    "scope" | "previewTimelineId" | "controlTimelineId" | "changesetId"
  > {
  readonly action: "prepare" | "advance" | "pause" | "resume" | "cancel";
  readonly fixtureTurn?: Fixture;
  readonly expectedControlVersion?: number;
  readonly runId: string;
  readonly previousRunId?: string;
  readonly maxSpanMs: bigint;
  readonly maxInputs: number;
  readonly maxEvents: number;
}

export type PairedPreviewAdvanceRequest<Fixture = PairedFixtureTurn> =
  PairedPreviewAdvanceBase<Fixture> &
    (
      | { readonly through: string; readonly target?: never }
      | { readonly target: "next_material_event"; readonly through?: never }
    );

export interface PreviewMaterialTarget {
  readonly through: string;
  readonly stop: "material_event" | "span_limit";
}

export type PreviewRunControlState = "ready" | "paused" | "cancelled";

export type PreviewStepResult =
  | {
      readonly commandId: CommandId;
      readonly stop: "horizon";
      readonly simulationTime: string;
      readonly eventCount: number;
    }
  | {
      readonly commandId: CommandId;
      readonly stop: "kernel_budget" | "command_refused";
      readonly eventCount: number;
    };

export type PairedPreviewAdvanceResult =
  | {
      readonly version: 1;
      readonly runId: string;
      readonly state: PreviewRunControlState;
      readonly controlVersion: number;
      readonly commandId: CommandId;
    }
  | {
      readonly version: 1;
      readonly runId: string;
      readonly through: string;
      readonly stop: PreviewStepResult["stop"] | PreviewMaterialTarget["stop"];
      readonly control: PreviewStepResult;
      readonly preview: PreviewStepResult;
      readonly modelCalls: 0 | 2;
      readonly fixtureAdmission?: PairedFixtureEvidence;
    }
  | {
      readonly version: 1;
      readonly runId: string;
      readonly through: string;
      readonly stop: "model_budget";
      readonly fixtureAdmission: PairedFixtureEvidence;
      readonly modelCalls: 0 | 1;
    };

/** #533's default seven simulated days; the other defaults are the production kernel call bounds. */
export function decodePairedPreviewAdvance(value: unknown): PairedPreviewAdvanceRequest {
  const {
    version,
    action,
    expectedControlVersion,
    previousRunId,
    runId,
    previewTimelineId,
    controlTimelineId,
    changesetId,
    through,
    target,
    fixtureTurn,
    maxSpanMs,
    maxInputs,
    maxEvents,
    ...scope
  } = record(value, "previewRun");
  literalVersion(version, 1, "previewRun.version");
  const id = string(runId, "previewRun.runId");
  if (previousRunId === id)
    throw new ContractDecodeError("previewRun.previousRunId", "distinct predecessor required");
  if (target !== undefined && (target !== "next_material_event" || through !== undefined))
    throw new ContractDecodeError(
      "previewRun.target",
      "supply either through or next_material_event",
    );
  const result = {
    scope: decodeBrowserScope(scope),
    action:
      action === undefined
        ? ("advance" as const)
        : literal(
            action,
            ["prepare", "advance", "pause", "resume", "cancel"] as const,
            "previewRun.action",
          ),
    ...(expectedControlVersion === undefined
      ? {}
      : {
          expectedControlVersion: integer(
            expectedControlVersion,
            "previewRun.expectedControlVersion",
          ),
        }),
    runId: id,
    ...(fixtureTurn === undefined ? {} : { fixtureTurn: decodePairedFixtureTurn(fixtureTurn) }),
    ...optionalRunId("previousRunId", previousRunId),
    previewTimelineId: decodeOpaqueId(previewTimelineId, "TimelineId"),
    controlTimelineId: decodeOpaqueId(controlTimelineId, "TimelineId"),
    changesetId: decodeOpaqueId(changesetId, "ChangesetId"),
    ...(target === undefined
      ? { through: comparisonTime(through) }
      : { target: "next_material_event" as const }),
    maxSpanMs: maxSpanMs === undefined ? 7n * 86_400_000n : BigInt(comparisonTime(maxSpanMs)),
    maxInputs: maxInputs === undefined ? 16 : integer(maxInputs, "previewRun.maxInputs"),
    maxEvents: maxEvents === undefined ? 4096 : integer(maxEvents, "previewRun.maxEvents"),
  };
  boundedComparisonIds([
    ...Object.values(result.scope),
    id,
    result.previewTimelineId,
    result.controlTimelineId,
    result.changesetId,
  ]);
  if (
    (result.action === "pause" || result.action === "resume" || result.action === "cancel") !==
      (result.expectedControlVersion !== undefined) ||
    (result.expectedControlVersion !== undefined &&
      (result.expectedControlVersion < 0 ||
        result.expectedControlVersion >= Number.MAX_SAFE_INTEGER))
  )
    throw new ContractDecodeError(
      "previewRun.expectedControlVersion",
      "controls require their prior version",
    );
  if (
    result.maxSpanMs === 0n ||
    result.maxInputs < 1 ||
    result.maxInputs > 1024 ||
    result.maxEvents < 1 ||
    result.maxEvents > 4096
  )
    throw new ContractDecodeError(
      "previewRun",
      "positive span and production world.advance budget required",
    );
  return result;
}
