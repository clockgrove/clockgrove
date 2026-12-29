import {
  type CommandId,
  constructActorAddress,
  decodeOpaqueId,
  type PrivacyClass,
} from "@clockgrove/contracts";
import type {
  AmbiguityDeclaration,
  DecisionPointDeclaration,
  DecisionPointsDeclaration,
  DecisionTrace,
  RoutineCandidate,
} from "@clockgrove/domain";
import {
  actionKey,
  canonicalBytes,
  canonicalSerialize,
  type PlanningRequest,
  planningRequestFor,
  planningRequestId,
  sha256Hex,
  UTILITY_ACTOR_FEATURES,
  UTILITY_FEATURE_SCALES,
  type UtilityDecisionResolution,
  utilityFeatureBand,
} from "@clockgrove/kernel";
import { allowDecision, callerDecisionInputs, TRUSTED_ID_PREFIX } from "./authority-decision.js";
import type { BeliefCheckShadowRecord } from "./belief-check-shadow.js";
import { DECISION_SHADOW_RECORDED } from "./event-registry.js";
import {
  type Journal,
  type JournalExecuteRequest,
  type JournalOutcomeReader,
  readsStoredOutcomes,
} from "./journal.js";
import { computePayloadHash } from "./journal-verification.js";
import type { RuntimeAuthorizationContext } from "./persistence.js";
import { TRUSTED_COMMAND_ISSUED_AT } from "./world-command.js";

/**
 * Shadow-mode decision-model tier. A decision point (pack data) names a trigger, the model alias,
 * a confidence threshold, a budget and the deterministic fallback. The model picks among the
 * kernel's own valid candidates beside the utility choice; the pick is journaled as cognitive
 * evidence and never changes the physical decision. Contract: `docs/protocols/decision-shadow.md`.
 */

export const DECISION_SHADOW_RECORD_VERSION = 1;

/**
 * One bounded model answer, as the runtime adapts it from the ModelGateway `decide` outcome.
 * `reservedMicrousd` is what the gateway reserved for the call (its per-call ceiling): an unknown
 * cost is charged to the point's spend budget at it, or, without it, exhausts that budget.
 * A `failed` outcome with code `budget_exceeded` made no provider call: a budget beyond the point
 * (the gateway's, or an operator run's cap) refused it.
 */
export type ShadowModelOutcome =
  | Readonly<{
      status: "completed";
      label: string;
      confidence: number | null;
      /** Yes/no answers to the request's named `questions`, by name; absent without them. */
      answers?: Readonly<Record<string, boolean>>;
      /** The labels chosen for the request's named `choices`, by name; absent without them. */
      choices?: Readonly<Record<string, string>>;
      model: string;
      latencyMs: number;
      costMicrousd: number | null;
      reservedMicrousd?: number;
      /** The call's usage; absent from a decider that does not report it (unknown). */
      usage?: ShadowUsage;
    }>
  | Readonly<{
      status: "failed";
      code: string;
      invalidChoice?: true;
      model: string;
      latencyMs: number;
      costMicrousd: number | null;
      reservedMicrousd?: number;
      /** The call's usage; absent from a decider that does not report it (unknown). */
      usage?: ShadowUsage;
    }>;

/**
 * What a shadow decision's model call used, for its usage event: `calls` 1 when the call was sent
 * to the provider, 0 when it was refused before (its tokens then 0), and null with null tokens
 * when unknown (an interrupted decision, a decider that threw).
 */
export interface ShadowUsage {
  readonly calls: 0 | 1 | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
}

/** Nothing was sent to a model. */
export const SHADOW_NO_CALL: ShadowUsage = Object.freeze({
  calls: 0,
  inputTokens: 0,
  outputTokens: 0,
});

/** Whether and what a model was called is not known. */
export const SHADOW_USAGE_UNKNOWN: ShadowUsage = Object.freeze({
  calls: null,
  inputTokens: null,
  outputTokens: null,
});

/** The failure code of a call a budget refused before any provider call. */
export const SHADOW_BUDGET_REFUSED = "budget_exceeded";

export function spentDecisionBudget(code: string) {
  return (
    code === SHADOW_BUDGET_REFUSED ||
    code === "spend-cap-reached" ||
    code === "usage_refused:usage_budget_exhausted" ||
    code === "usage_refused:preview_model_budget_exhausted"
  );
}

/** The application's view of a decision model; the runtime adapts the ModelGateway to it. */
export interface ShadowDecider {
  pick(
    request: Readonly<{
      alias: string;
      promptVersion?: string;
      callId: string;
      state: string;
      options: Readonly<Record<string, string>>;
      instructions: string;
      /** Named yes/no questions asked in the same call, name to instructions (issue 271). */
      questions?: Readonly<Record<string, string>>;
      /** Further named choices made in the same call; no name is also in `questions`. */
      choices?: Readonly<
        Record<
          string,
          { readonly options: Readonly<Record<string, string>>; readonly instructions: string }
        >
      >;
      /** The most output tokens the provider may answer with, enforced by the provider. */
      maxOutputTokens?: number;
      /**
       * The most bytes the provider-facing request may hold, enforced on the exact body before
       * any provider call; a larger request fails without a call.
       */
      maxInputBytes?: number;
      /**
       * The request and answer are not stored as decision evidence: their state is private text
       * (a field guide's draft) that evidence readers may not see (issue 1758).
       */
      withholdEvidence?: boolean;
    }>,
  ): Promise<ShadowModelOutcome>;
}

/** One committed decision: the trace the kernel recorded and the command that dispatched it. */
export interface ShadowSubject {
  readonly commandId: CommandId;
  readonly trace: DecisionTrace;
  /** The actor's archetype, used by points with `signatureScope: "archetype"` (else the actor id). */
  readonly archetype?: string;
}

/**
 * `cant-tell`: the model chose the reserved `cant_tell` option. `low-confidence`: it answered a
 * candidate below the point's threshold (or reported none). The two are kept apart so the
 * threshold can be calibrated from data.
 */
export type ShadowStatus = "picked" | "cant-tell" | "low-confidence" | "failed" | "over-budget";

/** The reserved option offered at every decision point; kernel candidate keys always hold a colon. */
export const CANT_TELL_OPTION = "cant_tell";

export interface ShadowCandidate {
  readonly key: string;
  readonly score: string;
  /** Only the features the point shows, as fixed-point decimal strings. */
  readonly features: Readonly<Record<string, string>>;
}

/** The journaled payload. Plain JSON: scores are decimal strings. Never changes the world. */
export interface DecisionShadowRecord {
  readonly schemaVersion: 1;
  readonly pointId: string;
  readonly requestId: string;
  readonly signature: string;
  /** Evidence beside the signature: the bucket that went into it. */
  readonly marginBucket: MarginBucket;
  readonly objectId: string;
  readonly commandId: string;
  readonly simulationTime: string;
  readonly policyVersion: string;
  readonly trigger: Readonly<{
    kind: "score-margin" | "declared-ambiguity";
    margin: string | null;
  }>;
  readonly candidates: readonly ShadowCandidate[];
  /** Report evidence only, never included in model input. Absent on historical records. */
  readonly utilityMargin?: Readonly<{
    gap: string;
    maxMargin: string | null;
    withinDeclaredMargin: boolean | null;
  }>;
  /** The utility choice actually taken: the physical decision, unchanged by the shadow. */
  readonly utilityChoice: string;
  readonly shadow: Readonly<{
    status: ShadowStatus;
    /** The model's label for `picked`, `low-confidence` and `cant-tell`; null otherwise. */
    choice: string | null;
    /** Probability of the answer in basis points (0..10000), null when the model reported none. */
    confidenceBp: number | null;
    /**
     * Why the model abstained, failed or was not called. `over-budget` names the budget: the point's
     * `calls` or `spend`, or `shared-budget` (the gateway's budget or the run's spend cap).
     */
    detail: string | null;
  }>;
  readonly modelAlias: string;
  readonly confidenceThreshold: number;
  readonly model: string | null;
  readonly latencyMs: number | null;
  readonly costMicrousd: number | null;
  /** No LLM planning path runs in this wave; the field is where its choice will be recorded. */
  readonly llm: Readonly<{ status: "not-run" }>;
}

/** A raw top-two gap, or basis points of the best score (as an ambiguity declaration states it). */
export type CohortMargin = bigint | Readonly<{ maxMarginBp: number }>;

export interface DecisionShadowDeclarations {
  /** Samples: the kernel raises a planning request only where one of its conditions holds. */
  readonly ambiguity?: AmbiguityDeclaration;
  /**
   * An operator's raw sampling bound, in place of `ambiguity`: a decision is sampled when its
   * top-two score gap is at most it. No ambiguity declaration states a raw gap.
   */
  readonly samplingMargin?: bigint;
  /** Also samples, tried when the sampling above raises no request. */
  readonly novelty?: AmbiguityDeclaration;
  readonly decisionPoints: DecisionPointsDeclaration;
  /**
   * Classifies, apart from sampling: a record is within the margin when its top-two score gap is
   * at most this bound, else outside it. A bigint is a raw gap; `{maxMarginBp}` is basis points of
   * the record's best score. Absent, `samplingMargin` is used when given, else the `ambiguity`
   * score-margin `maxMarginBp`; null (or neither) leaves every record unclassified.
   */
  readonly cohortMargin?: CohortMargin | null;
}

/** The shadow declarations of a utility policy, or undefined when it declares none (tier off). */
export function decisionShadowDeclarations(
  policy: Readonly<{
    ambiguity?: AmbiguityDeclaration;
    decisionPoints?: DecisionPointsDeclaration;
  }>,
): DecisionShadowDeclarations | undefined {
  return policy.ambiguity === undefined || policy.decisionPoints === undefined
    ? undefined
    : { ambiguity: policy.ambiguity, decisionPoints: policy.decisionPoints };
}

function inPointScope(
  point: DecisionPointDeclaration,
  objectId: string,
  archetype: string | undefined,
): boolean {
  return (
    point.scope === undefined ||
    point.scope.actorIds?.includes(objectId) === true ||
    (archetype !== undefined && point.scope.archetypes?.includes(archetype) === true)
  );
}

/** A sampled request: the kernel's planning request, or one an operator's raw margin raised. */
export type ShadowRequest = Omit<PlanningRequest, "condition" | "ambiguityVersion"> &
  Readonly<{
    condition: PlanningRequest["condition"] | Readonly<{ kind: "score-margin"; margin: bigint }>;
  }>;

/** The request a raw `bound` raises: the trace's top-two eligible score gap is at most it. */
function rawMarginRequest(subject: ShadowSubject, bound: bigint): ShadowRequest | undefined {
  const { trace, commandId } = subject;
  const eligible = trace.candidates.filter((candidate) => candidate.excludedReason === undefined);
  const [best = 0n, second = 0n] = eligible
    .map((candidate) => candidate.score)
    .sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
  if (best - second > bound) return undefined;
  return {
    schemaVersion: 1,
    requestId: planningRequestId(commandId),
    status: "recorded",
    objectId: trace.objectId,
    simulationTime: trace.simulationTime,
    commandId,
    policyVersion: trace.policyVersion,
    condition: { kind: "score-margin", margin: best - second },
    candidates: eligible,
    fallbackAction: trace.selectedAction,
  };
}

function triggerHolds(point: DecisionPointDeclaration, request: ShadowRequest): boolean {
  return (
    point.trigger.kind === "declared-ambiguity" ||
    (request.condition.kind === "score-margin" &&
      request.condition.margin <= point.trigger.maxMargin)
  );
}

/** The first point whose trigger the request meets, or undefined. */
export function matchingDecisionPoint(
  request: ShadowRequest,
  declaration: DecisionPointsDeclaration,
  archetype?: string,
): DecisionPointDeclaration | undefined {
  return declaration.points.find(
    (point) => inPointScope(point, request.objectId, archetype) && triggerHolds(point, request),
  );
}

/**
 * Why a committed decision got no shadow record, in the order they are checked: `not-utility-tier`
 * (a reflex or other non-utility choice), `single-candidate` (fewer than two eligible candidates),
 * `no-ambiguity-condition` (no sampling condition holds), `out-of-point-scope` (no point's actor or
 * archetype scope admits the actor) or `trigger-not-met` (a point admits the actor but no
 * admitting point's trigger holds).
 */
export const DECISION_SHADOW_SKIP_REASONS = [
  "not-utility-tier",
  "single-candidate",
  "no-ambiguity-condition",
  "out-of-point-scope",
  "trigger-not-met",
] as const;
export type DecisionShadowSkipReason = (typeof DECISION_SHADOW_SKIP_REASONS)[number];

export interface DecisionShadowSkip {
  readonly commandId: string;
  readonly objectId: string;
  readonly simulationTime: string;
  readonly reason: DecisionShadowSkipReason;
}

type Selection =
  | Readonly<{ kind: "sampled"; request: ShadowRequest; point: DecisionPointDeclaration }>
  | Readonly<{ kind: "skipped"; reason: DecisionShadowSkipReason }>;

function selectSubject(
  subject: ShadowSubject,
  declarations: DecisionShadowDeclarations,
): Selection {
  if (subject.trace.selectionTier !== "utility")
    return { kind: "skipped", reason: "not-utility-tier" };
  if (
    subject.trace.candidates.filter((candidate) => candidate.excludedReason === undefined).length <
    2
  )
    return { kind: "skipped", reason: "single-candidate" };
  const { ambiguity, samplingMargin } = declarations;
  const request =
    (samplingMargin !== undefined
      ? rawMarginRequest(subject, samplingMargin)
      : ambiguity === undefined
        ? undefined
        : planningRequestFor(subject.trace, ambiguity, subject.commandId)) ??
    (declarations.novelty === undefined
      ? undefined
      : planningRequestFor(subject.trace, declarations.novelty, subject.commandId));
  if (request === undefined) return { kind: "skipped", reason: "no-ambiguity-condition" };
  const point = matchingDecisionPoint(request, declarations.decisionPoints, subject.archetype);
  if (point !== undefined) return { kind: "sampled", request, point };
  return {
    kind: "skipped",
    reason: declarations.decisionPoints.points.some((candidate) =>
      inPointScope(candidate, request.objectId, subject.archetype),
    )
      ? "trigger-not-met"
      : "out-of-point-scope",
  };
}

/**
 * Every committed decision `runDecisionShadow` gives no record, with its reason, in subject order.
 * Pure: it calls no model, so it holds with models off too.
 */
export function decisionShadowSkips(input: {
  readonly subjects: readonly ShadowSubject[];
  readonly declarations: DecisionShadowDeclarations;
}): readonly DecisionShadowSkip[] {
  return input.subjects.flatMap((subject) => {
    const selection = selectSubject(subject, input.declarations);
    return selection.kind === "sampled"
      ? []
      : [
          {
            commandId: subject.commandId,
            objectId: subject.trace.objectId,
            simulationTime: subject.trace.simulationTime.toString(),
            reason: selection.reason,
          },
        ];
  });
}

export type MarginBucket = "none" | "small" | "large";

/** The top-two score gap bucket under the point's declared boundaries. */
export function marginBucket(
  candidates: readonly ShadowCandidate[],
  buckets: DecisionPointDeclaration["marginBuckets"],
): MarginBucket {
  const scores = candidates
    .map((candidate) => BigInt(candidate.score))
    .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  const gap = (scores[0] ?? 0n) - (scores[1] ?? 0n);
  return gap <= buckets.noneMax ? "none" : gap <= buckets.smallMax ? "small" : "large";
}

/**
 * Time-independent identity of a decision situation: the point, the actor (or its archetype), the
 * sorted candidate option ids, the utility choice, the margin bucket and the band of every
 * actor-level feature (`actorBands`, name to band). Scores and exact feature values drift every
 * tick and stay out of the hash, so a recurring kind of situation repeats the value.
 */
export function decisionSignature(
  pointId: string,
  scopeId: string,
  candidates: readonly ShadowCandidate[],
  utilityChoice: string,
  bucket: MarginBucket,
  actorBands: Readonly<Record<string, string>>,
): string {
  const options = candidates.map((candidate) => candidate.key).sort();
  const bands = Object.entries(actorBands).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `sig_${sha256Hex(canonicalBytes(["clockgrove-decision-signature-v3", pointId, scopeId, options, utilityChoice, bucket, bands])).slice(0, 32)}`;
}

function shownCandidate(candidate: RoutineCandidate, features: readonly string[]): ShadowCandidate {
  const shown: Record<string, string> = {};
  for (const name of features) {
    const value = candidate.features[name];
    if (value !== undefined) shown[name] = value.toString();
  }
  return { key: actionKey(candidate), score: candidate.score.toString(), features: shown };
}

/** Feature names in case-insensitive order, so `U` sits beside `uncomfortable`, not first. */
function byFeatureName(a: string, b: string): number {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0;
}

const INSTRUCTIONS =
  "Choose the one routine action this actor should take now. Answer with exactly one option label.";

function featureScale(name: string) {
  const scale = UTILITY_FEATURE_SCALES[name];
  // Every feature the kernel scorer records has a scale; a value without one is never shown bare.
  if (scale === undefined) throw new RangeError(`decision shadow feature has no scale: ${name}`);
  return scale;
}

/** One feature value with its unit: a share, a flag as yes/no, or a duration. */
function featureValue(name: string, value: string): string {
  const scale = featureScale(name);
  if (scale.unit === "flag") return value === "10000" ? "yes" : value === "0" ? "no" : value;
  if (scale.unit === "milliseconds") return `${value} ms`;
  if (scale.min === 0n && scale.max === 10000n) return `${value}/10000 (${Number(value) / 100}%)`;
  return `${value} (range ${scale.min} to ${scale.max})`;
}

/** The unit, range and meaning of each named feature, once per request. */
function featureLegend(names: readonly string[]): string {
  return names
    .map((name) => {
      const scale = featureScale(name);
      const unit =
        scale.unit === "flag"
          ? "yes or no"
          : scale.unit === "milliseconds"
            ? "milliseconds, 0 or more"
            : `basis points from ${scale.min} to ${scale.max}`;
      return `- ${name}: ${unit}; ${scale.meaning}`;
    })
    .join("\n");
}

function describeFeatures(features: Readonly<Record<string, string>>): string {
  return Object.entries(features)
    .map(([name, value]) => `${name} ${featureValue(name, value)}`)
    .join(", ");
}

function describe(candidate: ShadowCandidate): string {
  return describeFeatures(candidate.features) || "no declared candidate features";
}

/** Percentile by nearest rank over ascending values, or null with none. */
function percentile(sorted: readonly number[], fraction: number): number | null {
  return sorted.length === 0
    ? null
    : (sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1))] ??
        null);
}

export interface DecisionShadowLatency {
  /** Records with a measured call latency (over-budget records made no call). */
  readonly calls: number;
  readonly meanMs: number | null;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
}

/** Mean, p50 and p95 (nearest rank) of the measured call latencies of these records. */
export function decisionShadowLatency(
  records: readonly { readonly latencyMs: number | null }[],
): DecisionShadowLatency {
  const latencies = records
    .flatMap((record) => (record.latencyMs === null ? [] : [record.latencyMs]))
    .sort((a, b) => a - b);
  return {
    calls: latencies.length,
    meanMs:
      latencies.length === 0
        ? null
        : latencies.reduce((sum, value) => sum + value, 0) / latencies.length,
    p50Ms: percentile(latencies, 0.5),
    p95Ms: percentile(latencies, 0.95),
  };
}

type PointSpend = Map<string, { calls: number; microusd: number }>;

/** One command owns the point budgets, including across changes to subsequent menus. */
export function liveUtilityRun(
  policy: Parameters<typeof decisionShadowDeclarations>[0],
  route: (
    subject: UtilityDecisionResolution,
    remainingMicrousd: number,
  ) => ShadowDecider | undefined,
) {
  const declarations = decisionShadowDeclarations(policy);
  if (!declarations) return undefined;
  const used: PointSpend = new Map();
  return async (subject: UtilityDecisionResolution) => {
    const point = declarations.decisionPoints.points.find((p) => p.id === subject.record.pointId);
    if (!point) throw new Error("Unknown utility point");
    const remaining = point.budget.maxMicrousd - (used.get(point.id)?.microusd ?? 0);
    const decider = route(subject, remaining);
    if (!decider) return undefined;
    const live: ShadowDecider = {
      async pick(request) {
        try {
          const outcome = await decider.pick({ ...request, promptVersion: "utility-live@1" });
          return outcome.status === "failed" && outcome.invalidChoice
            ? { ...outcome, code: "unknown-label" }
            : outcome;
        } catch {
          // An interrupted call may have spent the entire remaining budget.
          return {
            status: "failed",
            code: "unavailable",
            model: point.modelAlias,
            costMicrousd: null,
            latencyMs: 0,
          };
        }
      },
    };
    const [answer] = await evaluateChoices(
      { subjects: [subject], declarations, decider: live },
      used,
    );
    if (answer?.shadow.status === "picked") return answer.shadow.choice;
    if (answer?.shadow.status === "over-budget" || spentDecisionBudget(answer?.shadow.detail ?? ""))
      return { status: "budget" } as const;
    return answer?.shadow.detail === "unknown-label" ||
      answer?.shadow.detail === "invalid_output" ||
      answer?.shadow.detail === "refused" ||
      answer?.shadow.status === "cant-tell" ||
      answer?.shadow.status === "low-confidence"
      ? ""
      : null;
  };
}

/**
 * Runs the shadow tier over committed decisions. Pure of the world: it reads traces and calls the
 * decider, never writing physical state. Without a decider (models off) it returns nothing, so the
 * world runs exactly as without the tier. Per-point budgets count calls and spend within one run;
 * an unknown cost is charged conservatively, never as free. Failures, `cant_tell`, low confidence
 * and exhausted budgets each fall back to the deterministic fallback, which is always the utility
 * choice already taken. `decisionShadowSkips` names every decision this gives no record.
 */
export async function runDecisionShadow(input: {
  readonly subjects: readonly ShadowSubject[];
  readonly declarations: DecisionShadowDeclarations;
  readonly decider: ShadowDecider | undefined;
}): Promise<readonly DecisionShadowRecord[]> {
  return evaluateChoices(input, new Map());
}

async function evaluateChoices(input: Parameters<typeof runDecisionShadow>[0], used: PointSpend) {
  const { decider, declarations } = input;
  if (decider === undefined) return [];
  const records: DecisionShadowRecord[] = [];
  const declared = declarations.ambiguity?.conditions.find(
    (condition) => condition.kind === "score-margin",
  );
  const cohortMargin: CohortMargin | null =
    declarations.cohortMargin !== undefined
      ? declarations.cohortMargin
      : declarations.samplingMargin !== undefined
        ? declarations.samplingMargin
        : declared === undefined
          ? null
          : { maxMarginBp: declared.maxMarginBp };
  for (const subject of input.subjects) {
    const selection = selectSubject(subject, declarations);
    if (selection.kind === "skipped") continue;
    const { request, point } = selection;
    const candidates = request.candidates
      .map((candidate) => shownCandidate(candidate, point.features))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const scores = candidates
      .map((candidate) => BigInt(candidate.score))
      .sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
    const gap = (scores[0] ?? 0n) - (scores[1] ?? 0n);
    const bound =
      cohortMargin === null || typeof cohortMargin === "bigint"
        ? cohortMargin
        : ((scores[0] ?? 0n) * BigInt(cohortMargin.maxMarginBp)) / 10000n;
    const utilityMargin = {
      gap: gap.toString(),
      maxMargin: bound?.toString() ?? null,
      withinDeclaredMargin: bound === null ? null : gap <= bound,
    };
    const actorFeatures = request.candidates[0]?.features ?? {};
    const actorState = Object.fromEntries(
      [...UTILITY_ACTOR_FEATURES]
        .sort(byFeatureName)
        .flatMap((key) =>
          actorFeatures[key] === undefined ? [] : [[key, actorFeatures[key].toString()]],
        ),
    );
    const actorBands = Object.fromEntries(
      UTILITY_ACTOR_FEATURES.flatMap((key) =>
        actorFeatures[key] === undefined
          ? []
          : [[key, utilityFeatureBand(key, actorFeatures[key])]],
      ),
    );
    const utilityChoice = `${request.fallbackAction.kind}:${request.fallbackAction.targetObjectId ?? ""}`;
    const base = {
      schemaVersion: DECISION_SHADOW_RECORD_VERSION,
      pointId: point.id,
      requestId: request.requestId,
      marginBucket: marginBucket(candidates, point.marginBuckets),
      signature: decisionSignature(
        point.id,
        point.signatureScope === "archetype"
          ? (subject.archetype ?? request.objectId)
          : request.objectId,
        candidates,
        utilityChoice,
        marginBucket(candidates, point.marginBuckets),
        actorBands,
      ),
      objectId: request.objectId,
      commandId: request.commandId,
      simulationTime: request.simulationTime.toString(),
      policyVersion: request.policyVersion,
      trigger: {
        kind: request.condition.kind === "score-margin" ? point.trigger.kind : "declared-ambiguity",
        margin:
          request.condition.kind === "score-margin" ? request.condition.margin.toString() : null,
      },
      candidates,
      utilityMargin,
      utilityChoice,
      modelAlias: point.modelAlias,
      confidenceThreshold: point.confidenceThreshold,
      llm: { status: "not-run" },
    } as const;
    const spent = used.get(point.id) ?? { calls: 0, microusd: 0 };
    used.set(point.id, spent);
    const overBudget = (detail: string) =>
      ({
        ...base,
        shadow: { status: "over-budget", choice: null, confidenceBp: null, detail },
        model: null,
        latencyMs: null,
        costMicrousd: null,
      }) as DecisionShadowRecord;
    if (spent.calls >= point.budget.maxCalls || spent.microusd >= point.budget.maxMicrousd) {
      records.push(overBudget(spent.calls >= point.budget.maxCalls ? "calls" : "spend"));
      continue;
    }
    const options = {
      ...Object.fromEntries(candidates.map((candidate) => [candidate.key, describe(candidate)])),
      [CANT_TELL_OPTION]: "none of the candidates can be preferred; defer to the default choice",
    };
    const shownNames = [
      ...new Set([
        ...Object.keys(actorState),
        ...candidates.flatMap((candidate) => Object.keys(candidate.features)),
      ]),
    ].sort(byFeatureName);
    const outcome = await decider.pick({
      alias: point.modelAlias,
      promptVersion: "decision-shadow@1",
      callId: `${request.requestId}:${request.objectId}:${request.simulationTime}:${point.id}`,
      state: `Actor ${request.objectId}. State: ${describeFeatures(actorState) || "none recorded"}.\nCandidate actions, already valid in the world:\n${candidates.map((candidate) => `- ${candidate.key}: ${describe(candidate)}`).join("\n")}\nFeature scales:\n${featureLegend(shownNames)}`,
      options,
      instructions: INSTRUCTIONS,
    });
    if (
      outcome.status === "failed" &&
      (outcome.code === SHADOW_BUDGET_REFUSED || outcome.code === "spend-cap-reached")
    ) {
      // A budget beyond the point refused the call before any provider call: not a model failure.
      records.push(overBudget("shared-budget"));
      continue;
    }
    spent.calls += 1;
    spent.microusd += outcome.costMicrousd ?? outcome.reservedMicrousd ?? point.budget.maxMicrousd;
    const accounting = {
      model: outcome.model,
      latencyMs: Math.round(outcome.latencyMs),
      costMicrousd: outcome.costMicrousd,
    };
    if (outcome.status === "failed") {
      records.push({
        ...base,
        shadow: { status: "failed", choice: null, confidenceBp: null, detail: outcome.code },
        ...accounting,
      } as DecisionShadowRecord);
      continue;
    }
    const known = Object.hasOwn(options, outcome.label);
    const cantTell = outcome.label === CANT_TELL_OPTION;
    const confidenceBp =
      outcome.confidence === null ? null : Math.round(outcome.confidence * 10_000);
    const low = confidenceBp === null || confidenceBp < point.confidenceThreshold;
    records.push({
      ...base,
      shadow: !known
        ? {
            status: "failed",
            choice: null,
            confidenceBp,
            detail: "unknown-label",
          }
        : {
            status: cantTell ? "cant-tell" : low ? "low-confidence" : "picked",
            choice: outcome.label,
            confidenceBp,
            detail: !cantTell && low ? "below-confidence-threshold" : null,
          },
      ...accounting,
    } as DecisionShadowRecord);
  }
  return records;
}

export interface DecisionShadowScope {
  readonly authorization: RuntimeAuthorizationContext;
  readonly tenantId: string;
  readonly worldId: string;
  readonly timelineId: string;
  readonly partitionId: string;
  readonly spaceId: string;
  readonly streamId: string;
}

/** One identity per decision and point: a command may hold several decisions of several actors. */
type JournaledDecisionShadow = DecisionShadowRecord | BeliefCheckShadowRecord;

function decisionShadowKey(record: JournaledDecisionShadow): string {
  const digest = sha256Hex(
    canonicalBytes([
      "clockgrove-decision-shadow-v1",
      record.requestId,
      record.objectId,
      record.simulationTime,
      record.pointId,
    ]),
  );
  return digest.slice(0, 32);
}

/** `trusted:decision-shadow:<digest>`: one journaled record per decision and point. */
export function decisionShadowCommandId(record: JournaledDecisionShadow): string {
  return `${TRUSTED_ID_PREFIX}decision-shadow:${decisionShadowKey(record)}`;
}

/**
 * Journals one shadow record as an `operator_evidence` event with no projection delta, so the
 * world's replayed state cannot change. An exact retry returns the stored outcome (idempotent).
 */
export async function journalDecisionShadow(
  journal: Journal,
  scope: DecisionShadowScope,
  record: JournaledDecisionShadow,
  outcomes: JournalOutcomeReader | undefined = readsStoredOutcomes(journal) ? journal : undefined,
): Promise<void> {
  const commandId = decodeOpaqueId(decisionShadowCommandId(record), "CommandId");
  const target = constructActorAddress({
    tenantId: scope.tenantId,
    worldId: scope.worldId,
    timelineId: scope.timelineId,
    kind: "space",
    id: scope.spaceId,
  } as never);
  const raw = {
    schemaVersion: 2,
    commandId,
    type: "DecisionShadowRecord",
    target,
    expected: {},
    issuedAt: TRUSTED_COMMAND_ISSUED_AT,
    context: {
      version: 1,
      correlationId: decodeOpaqueId(commandId, "CorrelationId"),
      requestId: commandId,
    },
    attribution: {
      effectiveActorId: "clockgrove:decision-shadow",
      causalRootActionId: decodeOpaqueId(`action:${commandId}`, "ActionId"),
    },
    payload: record,
  };
  const command = raw as unknown as JournalExecuteRequest["command"];
  const authorityDecision = allowDecision({
    tenantId: command.target.tenantId,
    worldId: command.target.worldId,
    timelineId: command.target.timelineId,
    commandId,
    attribution: command.attribution,
    inputs: {
      principalId: scope.authorization.principalId,
      roles: [],
      grants: [],
      privacyCeiling: scope.authorization.privacyCeiling,
      ...callerDecisionInputs(scope.authorization),
    },
  });
  const eventId = decodeOpaqueId(
    `${TRUSTED_ID_PREFIX}decision-shadow-event:${decisionShadowKey(record)}`,
    "EventId",
  );
  const privacyClass = "operator_evidence" as PrivacyClass;
  const commandBytes = new TextEncoder().encode(canonicalSerialize(raw));
  // An exact retry is answered from the stored receipt, as every decided command is.
  if (
    outcomes !== undefined &&
    (await outcomes.storedOutcome(scope.authorization, commandId, commandBytes)) !== undefined
  )
    return;
  await journal.execute({
    authorization: scope.authorization,
    command,
    commandBytes,
    route: {
      partitionId: decodeOpaqueId(scope.partitionId, "PartitionId"),
      spaceId: decodeOpaqueId(scope.spaceId, "SpaceId"),
      streamId: decodeOpaqueId(scope.streamId, "StreamId"),
    },
    authorityDecision,
    events: [
      {
        schemaVersion: 2,
        eventId,
        type: DECISION_SHADOW_RECORDED,
        partitionId: decodeOpaqueId(scope.partitionId, "PartitionId"),
        spaceId: decodeOpaqueId(scope.spaceId, "SpaceId"),
        streamId: decodeOpaqueId(scope.streamId, "StreamId"),
        simulationTime: BigInt(record.simulationTime) as never,
        correlationId: decodeOpaqueId(commandId, "CorrelationId"),
        attribution: {
          ...command.attribution,
          authorityDecisionId: authorityDecision.authorityDecisionId,
        },
        policyVersions: { routine: record.policyVersion },
        privacyClass,
        payloadHash: computePayloadHash(record),
        payload: record,
      },
    ],
    dispatches: [],
    stableResult: { recorded: true },
    projectionDelta: null,
  });
}

export async function journalWakeTriage(
  journal: Journal,
  scope: DecisionShadowScope,
  record: import("./wake-triage.js").WakeTriageRecord,
  outcomes: JournalOutcomeReader | undefined = readsStoredOutcomes(journal) ? journal : undefined,
): Promise<void> {
  const commandId = decodeOpaqueId(
    `${TRUSTED_ID_PREFIX}wake-triage:${sha256Hex(canonicalBytes([record.requestId])).slice(0, 32)}`,
    "CommandId",
  );
  const target = constructActorAddress({
    tenantId: scope.tenantId,
    worldId: scope.worldId,
    timelineId: scope.timelineId,
    kind: "space",
    id: scope.spaceId,
  } as never);
  const raw = {
    schemaVersion: 2,
    commandId,
    type: "WakeTriageRecord",
    target,
    expected: {},
    issuedAt: TRUSTED_COMMAND_ISSUED_AT,
    context: {
      version: 1,
      correlationId: decodeOpaqueId(commandId, "CorrelationId"),
      requestId: commandId,
    },
    attribution: {
      effectiveActorId: "clockgrove:decision-shadow",
      causalRootActionId: decodeOpaqueId(`action:${commandId}`, "ActionId"),
    },
    payload: record,
  };
  const command = raw as unknown as JournalExecuteRequest["command"];
  const authorityDecision = allowDecision({
    tenantId: command.target.tenantId,
    worldId: command.target.worldId,
    timelineId: command.target.timelineId,
    commandId,
    attribution: command.attribution,
    inputs: {
      principalId: scope.authorization.principalId,
      roles: [],
      grants: [],
      privacyCeiling: scope.authorization.privacyCeiling,
      ...callerDecisionInputs(scope.authorization),
    },
  });
  const eventId = decodeOpaqueId(
    `${TRUSTED_ID_PREFIX}decision-shadow-event:${sha256Hex(canonicalBytes([record.requestId])).slice(0, 32)}`,
    "EventId",
  );
  const privacyClass = "operator_evidence" as PrivacyClass;
  const commandBytes = new TextEncoder().encode(canonicalSerialize(raw));
  // An exact retry is answered from the stored receipt, as every decided command is.
  if (
    outcomes !== undefined &&
    (await outcomes.storedOutcome(scope.authorization, commandId, commandBytes)) !== undefined
  )
    return;
  await journal.execute({
    authorization: scope.authorization,
    command,
    commandBytes,
    route: {
      partitionId: decodeOpaqueId(scope.partitionId, "PartitionId"),
      spaceId: decodeOpaqueId(scope.spaceId, "SpaceId"),
      streamId: decodeOpaqueId(scope.streamId, "StreamId"),
    },
    authorityDecision,
    events: [
      {
        schemaVersion: 2,
        eventId,
        type: "WakeTriageRecorded",
        partitionId: decodeOpaqueId(scope.partitionId, "PartitionId"),
        spaceId: decodeOpaqueId(scope.spaceId, "SpaceId"),
        streamId: decodeOpaqueId(scope.streamId, "StreamId"),
        simulationTime: BigInt(record.simulationTime) as never,
        correlationId: decodeOpaqueId(commandId, "CorrelationId"),
        attribution: {
          ...command.attribution,
          authorityDecisionId: authorityDecision.authorityDecisionId,
        },
        policyVersions: { routine: record.policyVersion },
        privacyClass,
        payloadHash: computePayloadHash(record),
        payload: record,
      },
    ],
    dispatches: [],
    stableResult: { recorded: true },
    projectionDelta: null,
  });
}

export async function journalModerationShadow(
  journal: Journal,
  scope: DecisionShadowScope,
  record: import("./moderation-shadow.js").ModerationShadowRecord,
  outcomes: JournalOutcomeReader | undefined = readsStoredOutcomes(journal) ? journal : undefined,
): Promise<void> {
  // Event category access is broader than session participation. Only a commitment enters
  // the journal; the private judgement stays on the participant-authorized message annotation.
  const commitment = {
    schemaVersion: 1,
    pointId: record.pointId,
    evidenceSha256: sha256Hex(canonicalBytes(record)),
  };
  const commandId = decodeOpaqueId(
    `${TRUSTED_ID_PREFIX}moderation-shadow:${sha256Hex(canonicalBytes([`${record.sessionId}:${record.messageId}`])).slice(0, 32)}`,
    "CommandId",
  );
  const target = constructActorAddress({
    tenantId: scope.tenantId,
    worldId: scope.worldId,
    timelineId: scope.timelineId,
    kind: "space",
    id: scope.spaceId,
  } as never);
  const raw = {
    schemaVersion: 2,
    commandId,
    type: "ModerationShadowRecord",
    target,
    expected: {},
    issuedAt: TRUSTED_COMMAND_ISSUED_AT,
    context: {
      version: 1,
      correlationId: decodeOpaqueId(commandId, "CorrelationId"),
      requestId: commandId,
    },
    attribution: {
      effectiveActorId: "clockgrove:decision-shadow",
      causalRootActionId: decodeOpaqueId(`action:${commandId}`, "ActionId"),
    },
    payload: commitment,
  };
  const command = raw as unknown as JournalExecuteRequest["command"];
  const authorityDecision = allowDecision({
    tenantId: command.target.tenantId,
    worldId: command.target.worldId,
    timelineId: command.target.timelineId,
    commandId,
    attribution: command.attribution,
    inputs: {
      principalId: scope.authorization.principalId,
      roles: [],
      grants: [],
      privacyCeiling: scope.authorization.privacyCeiling,
      ...callerDecisionInputs(scope.authorization),
    },
  });
  const eventId = decodeOpaqueId(
    `${TRUSTED_ID_PREFIX}moderation-shadow-event:${sha256Hex(canonicalBytes([`${record.sessionId}:${record.messageId}`])).slice(0, 32)}`,
    "EventId",
  );
  const privacyClass = "conversation" as PrivacyClass;
  const commandBytes = new TextEncoder().encode(canonicalSerialize(raw));
  // An exact retry is answered from the stored receipt, as every decided command is.
  if (
    outcomes !== undefined &&
    (await outcomes.storedOutcome(scope.authorization, commandId, commandBytes)) !== undefined
  )
    return;
  await journal.execute({
    authorization: scope.authorization,
    command,
    commandBytes,
    route: {
      partitionId: decodeOpaqueId(scope.partitionId, "PartitionId"),
      spaceId: decodeOpaqueId(scope.spaceId, "SpaceId"),
      streamId: decodeOpaqueId(scope.streamId, "StreamId"),
    },
    authorityDecision,
    events: [
      {
        schemaVersion: 2,
        eventId,
        type: "ModerationShadowRecorded",
        partitionId: decodeOpaqueId(scope.partitionId, "PartitionId"),
        spaceId: decodeOpaqueId(scope.spaceId, "SpaceId"),
        streamId: decodeOpaqueId(scope.streamId, "StreamId"),
        simulationTime: BigInt(record.simulationTime) as never,
        correlationId: decodeOpaqueId(commandId, "CorrelationId"),
        attribution: {
          ...command.attribution,
          authorityDecisionId: authorityDecision.authorityDecisionId,
        },
        policyVersions: { routine: record.policyVersion },
        privacyClass,
        payloadHash: computePayloadHash(commitment),
        payload: commitment,
      },
    ],
    dispatches: [],
    stableResult: { recorded: true },
    projectionDelta: null,
  });
}

export interface DecisionShadowAgreement {
  readonly decisions: number;
  readonly answered: number;
  readonly agreed: number;
  readonly agreementRate: number | null;
}

export interface DecisionShadowPointReport {
  readonly pointId: string;
  readonly decisions: number;
  /** Records with a candidate answer (picked or low-confidence); `cant-tell` is not an answer. */
  readonly answered: number;
  readonly agreed: number;
  /** `agreed / answered`, or null with no answers. */
  readonly agreementRate: number | null;
  /** Candidate answers below the point's confidence threshold. */
  readonly lowConfidence: number;
  /** The model chose the reserved `cant_tell` option. */
  readonly cantTell: number;
  readonly failed: number;
  readonly overBudget: number;
  readonly costMicrousd: number;
  readonly unknownCostCalls: number;
  readonly withinMargin: DecisionShadowAgreement;
  readonly outsideMargin: DecisionShadowAgreement;
  readonly unclassifiedMargin: DecisionShadowAgreement;
  readonly meanLatencyMs: number | null;
  readonly p50LatencyMs: number | null;
  readonly p95LatencyMs: number | null;
}

export interface DecisionShadowReview {
  readonly signature: string;
  readonly pointId: string;
  readonly repeats: number;
  readonly lowConfidence: number;
  readonly cantTell: number;
  readonly disagreements: number;
}

export interface DecisionShadowReport {
  readonly schemaVersion: 1;
  readonly points: readonly DecisionShadowPointReport[];
  /** Committed decisions given no record, by reason (every reason listed, zero included). */
  readonly skipped: Readonly<{
    decisions: number;
    reasons: Readonly<Record<DecisionShadowSkipReason, number>>;
  }>;
  /** Answers that differ from the utility choice, with their candidates, in record order. */
  readonly differing: readonly DecisionShadowRecord[];
  /**
   * Signatures seen at least twice whose answers were low-confidence, `cant_tell` or disagreeing, listed
   * apart from the rates for human review.
   */
  readonly review: readonly DecisionShadowReview[];
}

const EXAMPLE_LIMIT = 10;

const answered = (record: DecisionShadowRecord): boolean =>
  record.shadow.status === "picked" || record.shadow.status === "low-confidence";
const disagrees = (record: DecisionShadowRecord): boolean =>
  answered(record) && record.shadow.choice !== record.utilityChoice;

function agreement(rows: readonly DecisionShadowRecord[]): DecisionShadowAgreement {
  const answers = rows.filter(answered);
  const agreed = answers.filter((row) => !disagrees(row)).length;
  return {
    decisions: rows.length,
    answered: answers.length,
    agreed,
    agreementRate: answers.length === 0 ? null : agreed / answers.length,
  };
}

/**
 * Agreement, cost and latency per decision point, skipped decisions by reason, differing examples
 * and repeat signatures.
 */
export function decisionShadowReport(
  records: readonly DecisionShadowRecord[],
  skips: readonly DecisionShadowSkip[] = [],
): DecisionShadowReport {
  const byPoint = new Map<string, DecisionShadowRecord[]>();
  for (const record of records)
    byPoint.set(record.pointId, [...(byPoint.get(record.pointId) ?? []), record]);
  const points = [...byPoint.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([pointId, rows]): DecisionShadowPointReport => {
      const latency = decisionShadowLatency(rows);
      const answers = rows.filter(answered);
      const agreed = answers.filter((row) => !disagrees(row)).length;
      return {
        pointId,
        decisions: rows.length,
        answered: answers.length,
        agreed,
        agreementRate: answers.length === 0 ? null : agreed / answers.length,
        lowConfidence: rows.filter((row) => row.shadow.status === "low-confidence").length,
        cantTell: rows.filter((row) => row.shadow.status === "cant-tell").length,
        failed: rows.filter((row) => row.shadow.status === "failed").length,
        overBudget: rows.filter((row) => row.shadow.status === "over-budget").length,
        costMicrousd: rows.reduce((sum, row) => sum + (row.costMicrousd ?? 0), 0),
        unknownCostCalls: rows.filter(
          (row) => row.shadow.status !== "over-budget" && row.costMicrousd === null,
        ).length,
        withinMargin: agreement(
          rows.filter((row) => row.utilityMargin?.withinDeclaredMargin === true),
        ),
        outsideMargin: agreement(
          rows.filter((row) => row.utilityMargin?.withinDeclaredMargin === false),
        ),
        unclassifiedMargin: agreement(
          rows.filter((row) => row.utilityMargin?.withinDeclaredMargin == null),
        ),
        meanLatencyMs: latency.meanMs,
        p50LatencyMs: latency.p50Ms,
        p95LatencyMs: latency.p95Ms,
      };
    });
  const bySignature = new Map<string, DecisionShadowRecord[]>();
  for (const record of records)
    bySignature.set(record.signature, [...(bySignature.get(record.signature) ?? []), record]);
  const review: DecisionShadowReview[] = [];
  for (const [signature, rows] of bySignature) {
    const lowConfidence = rows.filter((row) => row.shadow.status === "low-confidence").length;
    const cantTell = rows.filter((row) => row.shadow.status === "cant-tell").length;
    const disagreements = rows.filter(disagrees).length;
    if (rows.length >= 2 && (lowConfidence > 0 || cantTell > 0 || disagreements > 0))
      review.push({
        signature,
        pointId: rows[0]?.pointId ?? "",
        repeats: rows.length,
        lowConfidence,
        cantTell,
        disagreements,
      });
  }
  review.sort((a, b) => (a.signature < b.signature ? -1 : a.signature > b.signature ? 1 : 0));
  return {
    schemaVersion: 1,
    points,
    skipped: {
      decisions: skips.length,
      reasons: Object.fromEntries(
        DECISION_SHADOW_SKIP_REASONS.map((reason) => [
          reason,
          skips.filter((skip) => skip.reason === reason).length,
        ]),
      ) as Record<DecisionShadowSkipReason, number>,
    },
    differing: records.filter(disagrees).slice(0, EXAMPLE_LIMIT),
    review,
  };
}

export async function graphExtractionJournalRequest(
  scope: import("./graph-extraction.js").GraphExtractionScope,
  record: import("./graph-extraction.js").GraphExtractionRecord,
): Promise<JournalExecuteRequest> {
  const commandId = decodeOpaqueId(
    `${TRUSTED_ID_PREFIX}graph-extraction:${sha256Hex(canonicalBytes([scope.tenantId, scope.worldId, scope.timelineId, scope.sourceId])).slice(0, 32)}`,
    "CommandId",
  );
  const target = constructActorAddress({
    tenantId: scope.tenantId,
    worldId: scope.worldId,
    timelineId: scope.timelineId,
    kind: "space",
    id: scope.spaceId,
  } as never);
  const raw = {
    schemaVersion: 2,
    commandId,
    type: "GraphExtractionRecord",
    target,
    expected: {},
    issuedAt: TRUSTED_COMMAND_ISSUED_AT,
    context: {
      version: 1,
      correlationId: decodeOpaqueId(commandId, "CorrelationId"),
      requestId: commandId,
    },
    attribution: {
      effectiveActorId: "clockgrove:graph-extraction",
      causalRootActionId: decodeOpaqueId(`action:${commandId}`, "ActionId"),
    },
    payload: { ...record, sourceId: scope.sourceId },
  };
  const command = raw as unknown as JournalExecuteRequest["command"];
  const authorityDecision = allowDecision({
    tenantId: command.target.tenantId,
    worldId: command.target.worldId,
    timelineId: command.target.timelineId,
    commandId,
    attribution: command.attribution,
    inputs: {
      principalId: scope.authorization.principalId,
      roles: [],
      grants: [],
      privacyCeiling: scope.authorization.privacyCeiling,
      ...callerDecisionInputs(scope.authorization),
    },
  });
  const eventId = decodeOpaqueId(
    `${TRUSTED_ID_PREFIX}graph-extraction-event:${sha256Hex(canonicalBytes([scope.tenantId, scope.worldId, scope.timelineId, scope.sourceId])).slice(0, 32)}`,
    "EventId",
  );
  const privacyClass = scope.privacyClass;
  const commandBytes = new TextEncoder().encode(canonicalSerialize(raw));
  return {
    authorization: scope.authorization,
    command,
    commandBytes,
    route: {
      partitionId: decodeOpaqueId(scope.partitionId, "PartitionId"),
      spaceId: decodeOpaqueId(scope.spaceId, "SpaceId"),
      streamId: decodeOpaqueId(scope.streamId, "StreamId"),
    },
    authorityDecision,
    events: [
      {
        schemaVersion: 2,
        eventId,
        type: "GraphExtractionRecorded",
        partitionId: decodeOpaqueId(scope.partitionId, "PartitionId"),
        spaceId: decodeOpaqueId(scope.spaceId, "SpaceId"),
        streamId: decodeOpaqueId(scope.streamId, "StreamId"),
        simulationTime: scope.simulationTime as never,
        correlationId: decodeOpaqueId(commandId, "CorrelationId"),
        attribution: {
          ...command.attribution,
          authorityDecisionId: authorityDecision.authorityDecisionId,
        },
        policyVersions: {},
        privacyClass,
        payloadHash: computePayloadHash({ ...record, sourceId: scope.sourceId }),
        payload: { ...record, sourceId: scope.sourceId },
      },
    ],
    dispatches: [],
    stableResult: { recorded: true },
    projectionDelta: null,
  };
}
