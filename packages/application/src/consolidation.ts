import {
  type BeliefRevisedPayload,
  beliefWords,
  CONSOLIDATION_CLAIM_LABELS,
  CONSOLIDATION_LABELS,
  type CognitiveEventDraft,
  type ConsolidationAudience,
  type ConsolidationClaimCheck,
  type ConsolidationClaimLabel,
  type ConsolidationDecision,
  type ConsolidationJobState,
  type ConsolidationLabel,
  type ConsolidationManifest,
  type ConsolidationManifestItem,
  type ConsolidationProposal,
  ConsolidationRefusal,
  type ConsolidationRefusalCode,
  type ConsolidationStep,
  decodeBeliefRevised,
  decodeEpisodeRecorded,
  type EpisodeRecordedPayload,
  type FieldGuideProposal,
  MAX_FIELD_GUIDE_OCTETS,
  MAX_SUMMARY_OCTETS,
  type SummaryProposal,
} from "@clockgrove/contracts";
import {
  appendConsolidationMaintenance,
  type BeliefPolicy,
  type ConsolidationPayloads,
  type ConsolidationPolicy,
  canonicalBytes,
  checkConsolidationProposals,
  consolidationCandidates,
  consolidationDrafts,
  consolidationJobId,
  consolidationOn,
  consolidationProposals,
  consolidationProposalsHash,
  consolidationSlot,
  declaredActors,
  freezeConsolidationManifest,
  sha256Hex,
} from "@clockgrove/kernel";
import { withoutPlayerVitals } from "./belief-privacy.js";
import { decodeCanonicalNode } from "./canonical-node.js";
import type { ShadowDecider } from "./decision-shadow.js";
import type { JournalExecuteRequest } from "./journal.js";
import type { EncodedStateRow } from "./partition-state.js";
import type { WorldCommandAppend } from "./world-command.js";

/**
 * Consolidation jobs (`docs/protocols/consolidation.md`): a bounded, replayable job over a frozen
 * manifest of one actor's own cognition. The job row's state is the step cursor: each step re-reads
 * it, runs the one step it needs and writes only from the state it expects.
 */

export interface ConsolidationScope {
  readonly tenantId: string;
  readonly worldId: string;
  readonly timelineId: string;
  readonly spaceId: string;
  readonly actorId: string;
  readonly audience?: never;
}

/** A scope-owned shared summary, with no synthetic actor owner. */
export interface SharedConsolidationScope extends Omit<ConsolidationScope, "actorId" | "audience"> {
  readonly actorId: null;
  readonly audience: ConsolidationAudience;
}
export type ConsolidationJobScope = ConsolidationScope | SharedConsolidationScope;

/** A trusted reference to a partition just committed by the physical owner. */
export interface ConsolidationCadenceCommit {
  readonly scope: Omit<ConsolidationScope, "actorId">;
  readonly simulationTime: bigint;
  /** The declared perceivers standing in the scope's space once it committed. */
  readonly present: readonly string[];
}

/** What a committed act tells the consolidation pass; nothing until its last chunk, or when it
 * perceived nothing. */
export function consolidationCadenceOf(
  request: JournalExecuteRequest,
  append: WorldCommandAppend,
): ConsolidationCadenceCommit | undefined {
  const { perceptions, state } = append;
  const spaceId = request.route?.spaceId;
  if (perceptions === undefined || state === undefined || spaceId === undefined) return undefined;
  if (append.continuation != null) return undefined;
  const { tenantId, worldId, timelineId } = request.command.target;
  const spaces =
    append.perceiverSpaces ?? storedSpaces(state.rows, declaredActors(perceptions.policy));
  return {
    scope: { tenantId, worldId, timelineId, spaceId },
    simulationTime: state.simulationTime,
    present: [...spaces].flatMap(([actor, room]) => (room === spaceId ? [actor] : [])),
  };
}

function storedSpaces(
  rows: readonly EncodedStateRow[],
  wanted: ReadonlySet<string>,
): ReadonlyMap<string, string | undefined> {
  return new Map(
    rows.flatMap(({ table, key, value }) =>
      table === "thing" && wanted.has(key)
        ? [[key, (decodeCanonicalNode(value) as { spaceId?: string }).spaceId] as const]
        : [],
    ),
  );
}

export type ConsolidationJobRecord = ConsolidationJobScope & {
  readonly rebuild?: { readonly documentId: string; readonly version: number };
  readonly summary?: SummaryProposal | null;
  readonly claimChecks?: readonly ConsolidationClaimCheck[] | null;
  readonly consolidationId: string;
  readonly slot: number;
  readonly simulationTime: number;
  readonly policyVersion: string;
  readonly reservedMicrousd: number;
  readonly state: ConsolidationJobState;
  readonly failedStep: ConsolidationStep | null;
  readonly reason: string | null;
  readonly manifest: ConsolidationManifest | null;
  readonly manifestHash: string | null;
  readonly decisions: readonly ConsolidationDecision[] | null;
  readonly proposals: readonly ConsolidationProposal[] | null;
  readonly proposalsHash: string | null;
  readonly committedEventIds: readonly string[] | null;
};

export interface ConsolidationStoredPayload {
  readonly eventId: string;
  readonly payloadHash: string;
  readonly simulationTime: number;
  readonly familyFacts?: import("@clockgrove/contracts").ConsolidationPublicSource["familyFacts"];
  readonly payload: Readonly<Record<string, unknown>>;
}

/** The journal fields reproduced by a consolidation draft, in actor sequence order. */
export type ConsolidationCommittedEvent = Omit<CognitiveEventDraft, "eventId" | "privacyClass"> & {
  readonly eventId: string;
  readonly privacyClass: string;
};

export interface ConsolidationWakeSelection {
  readonly eventIds: readonly string[];
  readonly hash: string;
  readonly hasOlderChoices: boolean;
  readonly minimumChoices: number;
  readonly windowSize: number;
}

export { consolidationJobId };

export interface ConsolidationOpen {
  readonly wakeSelection?: ConsolidationWakeSelection;
  readonly wakeOnly?: boolean;
  readonly rebuild?: { readonly documentId: string; readonly version: number };
  readonly scope: ConsolidationJobScope;
  readonly consolidationId: string;
  readonly slot: number;
  readonly simulationTime: number;
  readonly policyVersion: string;
  readonly reserveMicrousd: number;
  readonly dailyBudgetMicrousd: number;
}

export type ConsolidationOpened =
  | {
      readonly status: "opened" | "existing" | "skipped";
      readonly job: ConsolidationJobRecord;
    }
  | { readonly status: "busy"; readonly runningId: string }
  | { readonly status: "not-due" };

export interface ConsolidationStore {
  wakeSelection(
    scope: ConsolidationScope,
    consolidationId: string,
    simulationTime: number,
    policy: ConsolidationPolicy,
  ): Promise<ConsolidationWakeSelection | undefined>;
  /** Inserts the slot's job `requested`, or `skipped` reason `daily-budget-exhausted` when the world's reservations for the simulated day (floor(simulationTime/86_400_000)) plus reserveMicrousd exceed dailyBudgetMicrousd; `existing` when the slot already has a job; `busy` when another job of the actor is running. */
  open(input: ConsolidationOpen): Promise<ConsolidationOpened>;
  /** The job when it belongs to this scope's world, timeline and actor; otherwise absent. */
  read(
    scope: ConsolidationJobScope,
    consolidationId: string,
  ): Promise<ConsolidationJobRecord | undefined>;
  /** Model items and maintenance history from one actor-journal snapshot at the simulation-time cut.
   * A maintenance history longer than `limit` signals overflow; no partial history can be frozen. */
  manifestSources(
    scope: ConsolidationJobScope,
    limit: number,
    simulationTime: number,
  ): Promise<{
    readonly items: readonly (ConsolidationStoredPayload & {
      readonly kind: "belief" | "episode";
    })[];
    readonly maintenance: readonly ConsolidationStoredPayload[];
    readonly wakeSelectionHash?: string;
    readonly publicSources?: readonly ConsolidationStoredPayload[];
  }>;
  /** Stored actor evidence. A committed job also permits historical reads of its frozen manifest sources; other IDs are missing. */
  payloads(
    scope: ConsolidationJobScope | ConsolidationJobRecord,
    eventIds: readonly string[],
  ): Promise<ReadonlyMap<string, ConsolidationStoredPayload>>;
  /** The immutable cognitive journal entries committed by this job's command, in append order. */
  committedEvents(job: ConsolidationJobRecord): Promise<readonly ConsolidationCommittedEvent[]>;
  /** Simulation time of the actor's newest episode, and of the newest episode item in its latest committed job's manifest (null when none). */
  cadence(scope: ConsolidationJobScope): Promise<{
    /** What the job's id names the timeline's history by, when players have taken acts back. */
    readonly line?: string;
    readonly newestEpisode: number | null;
    readonly lastConsolidatedEpisode: number | null;
  }>;
  /** requested → manifested; false when the row is not `requested`. */
  manifest(
    job: ConsolidationJobRecord,
    manifest: ConsolidationManifest,
    manifestHash: string,
  ): Promise<boolean>;
  /** Appends one answer if the job is still manifested and has exactly `index` answers. */
  checkpointDecision(
    job: ConsolidationJobRecord,
    index: number,
    decision: ConsolidationDecision,
  ): Promise<boolean>;
  /** manifested → decided, only when the row holds the expected number of answers. */
  decide(
    job: ConsolidationJobRecord,
    decisionCount: number,
    proposals: readonly ConsolidationProposal[],
    proposalsHash: string,
    summary?: SummaryProposal,
    claimChecks?: readonly ConsolidationClaimCheck[],
  ): Promise<boolean>;
  /** decided → committed in ONE transaction: an allow authority decision for command `consolidation:<id>`, the drafts (BeliefRevised rows with their actor_beliefs projection, then ConsolidationRecorded), the job row. `heads` are each proposed belief's expected current revision; a moved head writes nothing and answers the code. "moved" when the row is not `decided`. */
  commit(
    job: ConsolidationJobRecord,
    drafts: readonly CognitiveEventDraft[],
    heads: readonly { readonly beliefId: string; readonly revision: number }[],
  ): Promise<
    "committed" | "moved" | "consolidation-stale-belief" | "consolidation-manifest-changed"
  >;
  /** Fails a running job at the given state and answer count. Writes no cognitive event.
   * `claimChecks` are recorded with a decide-step refusal. */
  fail(
    job: ConsolidationJobRecord,
    step: ConsolidationStep,
    code: string,
    claimChecks?: readonly ConsolidationClaimCheck[],
  ): Promise<boolean>;
}

export interface ConsolidationPorts {
  readonly store: ConsolidationStore;
  /** A bounded model-gateway call, absent when generation is not configured. */
  readonly summarize?:
    | ((input: {
        readonly job: ConsolidationJobRecord;
        readonly manifest: ConsolidationManifest;
        readonly sources: ReadonlyMap<
          string,
          Readonly<Record<string, unknown>> | EpisodeRecordedPayload | BeliefRevisedPayload
        >;
      }) => Promise<SummaryProposal>)
    | undefined;
  readonly decider: ShadowDecider | undefined;
  /** The pinned provider model for the runtime, otherwise the caller's versioned route alias. */
  readonly modelVersion?: string;
  readonly policy: ConsolidationPolicy;
  readonly beliefPolicy: BeliefPolicy;
}

export type ConsolidationOpening = { readonly status: "off" } | ConsolidationOpened;

/**
 * Opens the actor's job for the cadence slot of `simulationTime`: none when the policy leaves the
 * actor out or has neither an episode nor an eligible choice window.
 */
export async function openConsolidation(
  ports: ConsolidationPorts,
  input: { readonly scope: ConsolidationJobScope; readonly simulationTime: number },
): Promise<ConsolidationOpening> {
  const { policy, store } = ports;
  const { scope, simulationTime } = input;
  if (!(scope.actorId === null ? policy.consolidation : consolidationOn(policy, scope.actorId)))
    return { status: "off" };
  const { newestEpisode, line = scope.timelineId } = await store.cadence(scope);
  const slot = consolidationSlot(simulationTime, policy);
  const consolidationId = consolidationJobId(
    scope.worldId,
    line,
    scope.actorId,
    slot,
    "audience" in scope ? scope.audience : undefined,
  );
  const wakeSelection =
    scope.actorId === null
      ? undefined
      : await store.wakeSelection(scope, consolidationId, simulationTime, policy);
  if (newestEpisode === null && wakeSelection === undefined) {
    const existing = await store.read(scope, consolidationId);
    return existing ? { status: "existing", job: existing } : { status: "not-due" };
  }
  return store.open({
    ...(wakeSelection === undefined ? {} : { wakeSelection, wakeOnly: newestEpisode === null }),
    scope,
    consolidationId,
    slot,
    simulationTime,
    policyVersion: policy.policyVersion,
    reserveMicrousd: policy.jobCeilingMicrousd,
    dailyBudgetMicrousd: policy.dailyBudgetMicrousd,
  });
}

export interface ConsolidationStepOutcome {
  readonly state: ConsolidationJobState;
  /** The step this call ran; absent when the job was already terminal. */
  readonly step?: ConsolidationStep;
}

const TERMINAL: readonly ConsolidationJobState[] = ["committed", "failed", "skipped"];

/** The only step that can still advance this canonical cursor. */
export function consolidationStepFor(state: ConsolidationJobState): ConsolidationStep | undefined {
  switch (state) {
    case "requested":
      return "manifest";
    case "manifested":
      return "decide";
    case "decided":
      return "commit";
    default:
      return undefined;
  }
}

async function readJob(
  ports: Pick<ConsolidationPorts, "store">,
  scope: ConsolidationJobScope,
  consolidationId: string,
): Promise<ConsolidationJobRecord> {
  const job = await ports.store.read(scope, consolidationId);
  if (job === undefined) throw new Error(`consolidation job ${consolidationId} not found`);
  return job;
}

function recorded<T>(value: T | null, what: string, job: ConsolidationJobRecord): T {
  if (value === null)
    throw new Error(`consolidation job ${job.consolidationId} in ${job.state} has no ${what}`);
  return value;
}

/** Runs the one step the job's state needs; idempotent; a thrown error is a crash to retry. */
export async function runConsolidationStep(
  ports: ConsolidationPorts,
  scope: ConsolidationJobScope,
  consolidationId: string,
  expected?: ConsolidationStep,
): Promise<ConsolidationStepOutcome> {
  const job = await readJob(ports, scope, consolidationId);
  if (expected !== undefined && consolidationStepFor(job.state) !== expected)
    return { state: job.state };
  let step: ConsolidationStep;
  switch (job.state) {
    case "requested":
      step = "manifest";
      await manifestStep(ports, job);
      break;
    case "manifested":
      step = "decide";
      await decideStep(ports, job);
      break;
    case "decided":
      step = "commit";
      await commitStep(ports, job);
      break;
    default:
      return { state: job.state };
  }
  return { state: (await readJob(ports, scope, consolidationId)).state, step };
}

async function manifestStep(ports: ConsolidationPorts, job: ConsolidationJobRecord): Promise<void> {
  if (ports.policy.policyVersion !== job.policyVersion) {
    await ports.store.fail(job, "manifest", "consolidation-policy-changed");
    return;
  }
  const sources = await ports.store.manifestSources(
    job,
    ports.policy.maxManifestItems,
    job.simulationTime,
  );
  if (sources.maintenance.length > ports.policy.maxManifestItems) {
    await ports.store.fail(job, "manifest", "consolidation-manifest-changed");
    return;
  }
  const items: ConsolidationManifestItem[] = sources.items.map((source) => {
    const belief = source.kind === "belief" ? decodeBeliefRevised(source.payload) : undefined;
    return {
      kind: source.kind,
      id: belief?.beliefId ?? decodeEpisodeRecorded(source.payload).episodeId,
      eventId: source.eventId,
      revision: belief?.revision ?? 1,
      payloadHash: source.payloadHash,
      simulationTime: source.simulationTime,
    };
  });
  const { manifest, manifestHash } = freezeConsolidationManifest(
    {
      ...(job.audience === undefined && job.rebuild === undefined
        ? { maintenance: { policy: ports.policy, sources: sources.maintenance } }
        : {}),
      ...(sources.wakeSelectionHash === undefined
        ? {}
        : { wakeSelectionHash: sources.wakeSelectionHash }),
      consolidationId: job.consolidationId,
      worldId: job.worldId,
      timelineId: job.timelineId,
      actorId: job.actorId,
      ...(job.audience === undefined
        ? {}
        : {
            audience: job.audience,
            publicSources:
              sources.publicSources?.map(
                ({ eventId, payloadHash, simulationTime, familyFacts }) => ({
                  ...(familyFacts === undefined ? {} : { familyFacts }),
                  eventId,
                  payloadHash,
                  simulationTime,
                }),
              ) ?? [],
          }),
      slot: job.slot,
      policyVersion: job.policyVersion,
      beliefPolicyVersion: ports.beliefPolicy.policyVersion,
      modelVersion: ports.modelVersion ?? ports.policy.modelAlias,
    },
    items,
    ports.policy.maxManifestItems,
  );
  await ports.store.manifest(job, manifest, manifestHash);
}

function canonicalHash(value: unknown): string {
  return `sha256:${sha256Hex(canonicalBytes(value))}`;
}

/** Each manifest item's stored payload, decoded; undefined when one is missing or changed. */
function manifestPayloads(
  manifest: ConsolidationManifest,
  stored: ReadonlyMap<string, ConsolidationStoredPayload>,
): ConsolidationPayloads | undefined {
  if (
    manifest.audience !== undefined &&
    (manifest.actorId !== null || manifest.items.length > 0 || manifest.maintenance !== undefined)
  )
    return undefined;
  for (const source of manifest.maintenance?.sources ?? []) {
    const row = stored.get(source.eventId);
    if (
      row === undefined ||
      row.payloadHash !== source.payloadHash ||
      source.payloadHash !== canonicalHash(source.payload) ||
      row.payloadHash !== canonicalHash(row.payload)
    )
      return undefined;
  }
  for (const item of manifest.publicSources ?? []) {
    const row = stored.get(item.eventId);
    if (
      row === undefined ||
      row.payloadHash !== item.payloadHash ||
      row.simulationTime !== item.simulationTime ||
      canonicalHash(row.familyFacts ?? []) !== canonicalHash(item.familyFacts ?? []) ||
      row.payloadHash !== canonicalHash(row.payload)
    )
      return undefined;
  }
  const payloads = new Map<string, EpisodeRecordedPayload | BeliefRevisedPayload>();
  for (const item of manifest.items) {
    const row = stored.get(item.eventId);
    if (
      row === undefined ||
      row.payloadHash !== item.payloadHash ||
      row.payloadHash !== canonicalHash(row.payload)
    )
      return undefined;
    payloads.set(
      item.eventId,
      item.kind === "belief"
        ? decodeBeliefRevised(row.payload)
        : decodeEpisodeRecorded(row.payload),
    );
  }
  return payloads;
}

const OPTIONS: Readonly<Record<ConsolidationLabel, string>> = {
  supports: "the episode is evidence the belief holds",
  contradicts: "the episode is evidence the belief does not hold",
  unrelated: "the episode says nothing about the belief",
};

const INSTRUCTIONS =
  "Decide whether this remembered episode is evidence about this belief of the same actor. Answer with exactly one option label.";

function question(belief: BeliefRevisedPayload, episode: EpisodeRecordedPayload): string {
  return [
    `Belief: ${beliefWords(belief)}; confidence ${belief.confidence}/10000; status ${belief.status}; revision ${belief.revision} at simulation time ${belief.simulationTime}.`,
    `Episode: ${episode.sourceEventType} at simulation time ${episode.simulationTime}; participants ${episode.participants.join(", ")}; label ${episode.label}.`,
  ].join("\n");
}

type Judged =
  | { readonly kind: "decision"; readonly decision: ConsolidationDecision }
  | { readonly kind: "failed"; readonly code: ConsolidationRefusalCode };

async function judge(
  ports: ConsolidationPorts,
  callId: string,
  belief: BeliefRevisedPayload,
  episode: EpisodeRecordedPayload,
): Promise<Judged> {
  const { policy, decider } = ports;
  const base = {
    pointId: "consolidation-evidence",
    callId,
    beliefId: belief.beliefId,
    episodeId: episode.episodeId,
    modelAlias: policy.modelAlias,
    confidenceThreshold: policy.confidenceThreshold,
  } as const;
  if (decider === undefined)
    return {
      kind: "decision",
      decision: {
        ...base,
        model: "none",
        status: "cant-tell",
        answer: null,
        label: "unrelated",
        confidenceBp: null,
        cause: "no-decision-model",
        latencyMs: null,
        costMicrousd: null,
      },
    };
  let result: Awaited<ReturnType<ShadowDecider["pick"]>>;
  try {
    result = await decider.pick({
      alias: policy.modelAlias,
      promptVersion: "consolidation-evidence@1",
      callId,
      state: question(belief, episode),
      options: OPTIONS,
      instructions: INSTRUCTIONS,
    });
  } catch {
    return { kind: "failed", code: "consolidation-model-failed" };
  }
  if (result.status === "failed")
    return {
      kind: "failed",
      code: result.code.startsWith("usage_refused:")
        ? "consolidation-usage-refused"
        : "consolidation-model-failed",
    };
  const accounting = {
    model: result.model,
    latencyMs: Math.round(result.latencyMs),
    costMicrousd: result.costMicrousd,
  };
  const confidenceBp = result.confidence === null ? null : Math.round(result.confidence * 10000);
  if (!(CONSOLIDATION_LABELS as readonly string[]).includes(result.label))
    return {
      kind: "decision",
      decision: {
        ...base,
        ...accounting,
        status: "cant-tell",
        answer: null,
        label: "unrelated",
        confidenceBp,
        cause: "unknown-label",
      },
    };
  const answer = result.label as ConsolidationLabel;
  const low = confidenceBp === null || confidenceBp < policy.confidenceThreshold;
  return {
    kind: "decision",
    decision: {
      ...base,
      ...accounting,
      status: low ? "low-confidence" : "picked",
      answer,
      label: low ? "unrelated" : answer,
      confidenceBp,
      cause: low ? "below-confidence-threshold" : answer,
    },
  };
}

const CLAIM_OPTIONS: Readonly<Record<ConsolidationClaimLabel, string>> = {
  "one-claim": "the entry is one sentence making one claim, however it is punctuated",
  "several-claims": "the entry runs more than one sentence or claim together",
};

const CLAIM_INSTRUCTIONS =
  "Decide whether this summary entry is a single claim. Abbreviations, times, decimals and quoted speech do not split a claim. Answer with exactly one option label.";

/** Asks whether one summary entry is a single claim. No usable answer, including a failed call, applies nothing. */
async function judgeClaim(
  ports: ConsolidationPorts,
  callId: string,
  index: number,
  text: string,
  guide: boolean,
  spent: boolean,
): Promise<ConsolidationClaimCheck> {
  const { policy, decider } = ports;
  const base = {
    pointId: "consolidation-single-claim",
    callId,
    index,
    text,
    ...(guide ? { guide: true as const } : {}),
    modelAlias: policy.modelAlias,
    confidenceThreshold: policy.confidenceThreshold,
  } as const;
  const unanswered = {
    answer: null,
    applied: null,
    confidenceBp: null,
    latencyMs: null,
    costMicrousd: null,
  } as const;
  if (decider === undefined)
    return {
      ...base,
      ...unanswered,
      model: "none",
      status: "cant-tell",
      cause: "no-decision-model",
    };
  if (spent)
    return {
      ...base,
      ...unanswered,
      model: "none",
      status: "cant-tell",
      cause: "decision-budget-spent",
    };
  let result: Awaited<ReturnType<ShadowDecider["pick"]>>;
  try {
    result = await decider.pick({
      alias: policy.modelAlias,
      promptVersion: "consolidation-single-claim@1",
      callId,
      state: `Entry: ${JSON.stringify(text)}`,
      options: CLAIM_OPTIONS,
      instructions: CLAIM_INSTRUCTIONS,
      // A field guide is readable by the world system only; its draft text stays out of the
      // decision evidence that model-call search shows to evidence readers.
      ...(guide ? { withholdEvidence: true } : {}),
    });
  } catch {
    return { ...base, ...unanswered, model: "none", status: "failed", cause: "model-failed" };
  }
  const accounting = {
    model: result.model,
    latencyMs: Math.round(result.latencyMs),
    costMicrousd: result.costMicrousd,
  };
  if (result.status === "failed")
    return {
      ...base,
      ...unanswered,
      ...accounting,
      status: "failed",
      cause: "model-failed",
    };
  const confidenceBp = result.confidence === null ? null : Math.round(result.confidence * 10000);
  if (!(CONSOLIDATION_CLAIM_LABELS as readonly string[]).includes(result.label))
    return {
      ...base,
      ...accounting,
      status: "cant-tell",
      answer: null,
      applied: null,
      confidenceBp,
      cause: "unknown-label",
    };
  const answer = result.label as ConsolidationClaimLabel;
  const low = confidenceBp === null || confidenceBp < policy.confidenceThreshold;
  return {
    ...base,
    ...accounting,
    status: low ? "low-confidence" : "picked",
    answer,
    applied: low ? null : answer,
    confidenceBp,
    cause: low ? "below-confidence-threshold" : answer,
  };
}

/** Refuses the first summary entry whose recorded answer applied `several-claims`. */
export function checkClaimAnswers(
  claimChecks: readonly ConsolidationClaimCheck[] | null | undefined,
): void {
  const compound = claimChecks?.find((check) => check.applied === "several-claims");
  if (compound !== undefined)
    throw new ConsolidationRefusal(
      "consolidation-compound-claim",
      `summary entry ${compound.index} is more than one claim`,
    );
}

async function decideStep(ports: ConsolidationPorts, job: ConsolidationJobRecord): Promise<void> {
  const { store, policy } = ports;
  const manifest = recorded(job.manifest, "manifest", job);
  if (
    policy.policyVersion !== manifest.policyVersion ||
    ports.beliefPolicy.policyVersion !== manifest.beliefPolicyVersion ||
    (ports.modelVersion ?? policy.modelAlias) !== manifest.modelVersion
  ) {
    await store.fail(job, "decide", "consolidation-policy-changed");
    return;
  }
  const stored = await store.payloads(job, [
    ...manifest.items.map((item) => item.eventId),
    ...(manifest.publicSources?.map((item) => item.eventId) ?? []),
    ...(manifest.maintenance?.sources.map((source) => source.eventId) ?? []),
  ]);
  const payloads = manifestPayloads(manifest, stored);
  if (payloads === undefined) {
    await store.fail(job, "decide", "consolidation-manifest-changed");
    return;
  }
  const eventIdOf = (kind: ConsolidationManifestItem["kind"], id: string): string => {
    const item = manifest.items.find((each) => each.kind === kind && each.id === id);
    if (item === undefined)
      throw new Error(`consolidation candidate ${kind} ${id} not in manifest`);
    return item.eventId;
  };
  const candidates =
    job.rebuild === undefined
      ? consolidationCandidates(manifest, payloads, policy.maxDecisions)
      : [];
  const decisions = [...recorded(job.decisions, "decisions", job)];
  for (const candidate of candidates.slice(decisions.length)) {
    const index = decisions.length;
    if ((await store.read(job, job.consolidationId))?.state !== "manifested") return;
    const judged = await judge(
      ports,
      `${job.consolidationId}:${index}`,
      payloads.get(eventIdOf("belief", candidate.beliefId)) as BeliefRevisedPayload,
      payloads.get(eventIdOf("episode", candidate.episodeId)) as EpisodeRecordedPayload,
    );
    if (judged.kind === "failed") {
      await store.fail({ ...job, decisions }, "decide", judged.code);
      return;
    }
    if (!(await store.checkpointDecision(job, index, judged.decision))) return;
    decisions.push(judged.decision);
  }
  let proposals: readonly ConsolidationProposal[];
  try {
    proposals =
      job.rebuild === undefined
        ? consolidationProposals({
            manifest,
            payloads,
            decisions,
            beliefPolicy: ports.beliefPolicy,
            simulationTime: job.simulationTime,
          })
        : [];
    checkConsolidationProposals(manifest, proposals);
  } catch (error) {
    if (!(error instanceof ConsolidationRefusal)) throw error;
    await store.fail({ ...job, decisions }, "decide", error.code);
    return;
  }
  if (
    job.rebuild !== undefined &&
    (ports.summarize === undefined ||
      manifest.items.length + (manifest.publicSources?.length ?? 0) === 0)
  ) {
    await store.fail(job, "decide", "consolidation-non-reconstructible");
    return;
  }
  let summary: SummaryProposal | undefined;
  if (
    ports.summarize !== undefined &&
    (manifest.items.length > 0 || (manifest.publicSources?.length ?? 0) > 0)
  ) {
    if ((await store.read(job, job.consolidationId))?.state !== "manifested") return;
    try {
      summary = await ports.summarize({
        job,
        manifest,
        sources:
          manifest.audience === undefined
            ? payloads
            : new Map(
                [...stored].map(([id, source]) => {
                  const payload = withoutPlayerVitals(source.payload);
                  return [
                    id,
                    source.familyFacts === undefined
                      ? payload
                      : { payload, familyFacts: source.familyFacts },
                  ] as const;
                }),
              ),
      });
    } catch (error) {
      const code =
        error instanceof ConsolidationRefusal ? error.code : "consolidation-model-failed";
      await store.fail({ ...job, decisions }, "decide", code);
      return;
    }
    try {
      citedSummaryContent(summary, manifest);
    } catch (error) {
      // A malformed entry or a cite outside the frozen manifest keeps its typed refusal; an
      // oversized document stays a model failure.
      const code =
        error instanceof ConsolidationRefusal ? error.code : "consolidation-model-failed";
      await store.fail({ ...job, decisions }, "decide", code);
      return;
    }
  }
  let claimChecks: ConsolidationClaimCheck[] | undefined;
  if (summary !== undefined) {
    if ((await store.read(job, job.consolidationId))?.state !== "manifested") return;
    claimChecks = [];
    const guide = "guide" in summary;
    // The single-claim picks share the decision allocation (maxDecisions picks, a quarter of the
    // job reservation) with the evidence picks; past it, an entry rests on the exact checks.
    for (const [index, sentence] of summary.sentences.entries())
      claimChecks.push(
        await judgeClaim(
          ports,
          `${job.consolidationId}:claim:${index}`,
          index,
          sentence.text,
          guide,
          decisions.length + index >= policy.maxDecisions,
        ),
      );
    try {
      checkClaimAnswers(claimChecks);
    } catch (error) {
      if (!(error instanceof ConsolidationRefusal)) throw error;
      await store.fail({ ...job, decisions }, "decide", error.code, claimChecks);
      return;
    }
  }
  await store.decide(
    job,
    decisions.length,
    proposals,
    consolidationProposalsHash(proposals),
    summary,
    claimChecks,
  );
}

/** The models the job's decisions were answered by, sorted and joined, or `none`. */
function decisionModels(decisions: readonly ConsolidationDecision[]): string {
  const models = [...new Set(decisions.map((decision) => decision.model))]
    .filter((model) => model !== "none")
    .sort();
  return models.length === 0 ? "none" : models.join(",");
}

async function commitStep(ports: ConsolidationPorts, job: ConsolidationJobRecord): Promise<void> {
  const manifest = recorded(job.manifest, "manifest", job);
  const manifestHash = recorded(job.manifestHash, "manifest hash", job);
  if (job.summary != null) citedSummaryContent(job.summary, manifest);
  const proposals = recorded(job.proposals, "proposals", job);
  const decisions = recorded(job.decisions, "decisions", job);
  try {
    checkClaimAnswers(job.claimChecks);
    checkConsolidationProposals(manifest, proposals);
  } catch (error) {
    if (!(error instanceof ConsolidationRefusal)) throw error;
    await ports.store.fail(job, "commit", error.code);
    return;
  }
  if (manifestHash !== canonicalHash(manifest)) {
    await ports.store.fail(job, "commit", "consolidation-manifest-changed");
    return;
  }
  const modelDrafts =
    job.rebuild === undefined
      ? consolidationDrafts(
          manifest,
          manifestHash,
          proposals,
          job.simulationTime,
          decisionModels(decisions),
        )
      : [];
  const stored = await ports.store.payloads(job, [
    ...manifest.items.map((item) => item.eventId),
    ...(manifest.publicSources?.map((item) => item.eventId) ?? []),
    ...(manifest.maintenance?.sources.map((source) => source.eventId) ?? []),
  ]);
  if (manifestPayloads(manifest, stored) === undefined) {
    await ports.store.fail(job, "commit", "consolidation-manifest-changed");
    return;
  }
  let drafts: readonly CognitiveEventDraft[];
  try {
    drafts = appendConsolidationMaintenance(manifest, job.simulationTime, modelDrafts);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    await ports.store.fail(job, "commit", "consolidation-manifest-changed");
    return;
  }
  const affected = drafts
    .filter((draft) => draft.type === "BeliefRevised")
    .map((draft) => (draft.payload as unknown as BeliefRevisedPayload).beliefId);
  const heads = [...new Set(affected)].map((beliefId) => {
    const item = manifest.items.find((each) => each.kind === "belief" && each.id === beliefId);
    const history =
      manifest.maintenance?.sources
        .filter((source) => source.payload.beliefId === beliefId)
        .map((source) => decodeBeliefRevised(source.payload).revision) ?? [];
    const revision = history.length === 0 ? item?.revision : Math.max(...history);
    if (revision === undefined) throw new Error("proposed belief not in frozen sources");
    return { beliefId, revision };
  });
  const outcome = await ports.store.commit(job, drafts, heads);
  if (outcome === "consolidation-stale-belief" || outcome === "consolidation-manifest-changed")
    await ports.store.fail(job, "commit", outcome);
}

/**
 * Records `failed` at `step` with `code` (the workflow's last word when retries are exhausted) and
 * answers the job's state after it; a job no longer running is left as it is.
 */
export async function failConsolidation(
  ports: Pick<ConsolidationPorts, "store">,
  scope: ConsolidationJobScope,
  consolidationId: string,
  step: ConsolidationStep,
  code: string,
): Promise<ConsolidationJobState> {
  const job = await readJob(ports, scope, consolidationId);
  if (consolidationStepFor(job.state) !== step) return job.state;
  await ports.store.fail(job, step, code);
  return (await readJob(ports, scope, consolidationId)).state;
}

/** Runs the job's steps until it is committed, failed or skipped: at most one per running state. */
export async function runConsolidation(
  ports: ConsolidationPorts,
  scope: ConsolidationJobScope,
  consolidationId: string,
): Promise<ConsolidationStepOutcome> {
  let outcome = await runConsolidationStep(ports, scope, consolidationId);
  for (let iteration = 1; iteration < 4 && !TERMINAL.includes(outcome.state); iteration += 1)
    outcome = await runConsolidationStep(ports, scope, consolidationId);
  return outcome;
}

function matchesCommittedEvent(
  draft: CognitiveEventDraft,
  event: ConsolidationCommittedEvent,
): boolean {
  return (
    draft.eventId === event.eventId &&
    draft.type === event.type &&
    draft.actorId === event.actorId &&
    draft.schemaVersion === event.schemaVersion &&
    draft.simulationTime === event.simulationTime &&
    draft.privacyClass === event.privacyClass &&
    draft.payloadHash === event.payloadHash &&
    event.payloadHash === canonicalHash(event.payload) &&
    draft.payloadHash === canonicalHash(draft.payload)
  );
}

/**
 * Recomputes a decided or committed job's proposals from its recorded manifest and decisions alone,
 * without a model. A committed job also needs its ordered journal evidence, including its final record.
 */
export function replayConsolidation(
  job: ConsolidationJobRecord,
  stored: ReadonlyMap<string, ConsolidationStoredPayload>,
  beliefPolicy: BeliefPolicy,
  committed?: readonly ConsolidationCommittedEvent[],
  verifiedWakeSelectionHash?: string,
): {
  readonly proposals: readonly ConsolidationProposal[];
  readonly proposalsHash: string;
  readonly drafts: readonly CognitiveEventDraft[];
  readonly matches: boolean;
} {
  const manifest = recorded(job.manifest, "manifest", job);
  const manifestHash = recorded(job.manifestHash, "manifest hash", job);
  if (manifestHash !== canonicalHash(manifest)) {
    throw new ConsolidationRefusal(
      "consolidation-manifest-changed",
      `the manifest of ${job.consolidationId} no longer matches its recorded hash`,
    );
  }
  if (job.summary != null) citedSummaryContent(job.summary, manifest);
  checkClaimAnswers(job.claimChecks);
  const expectedHash = recorded(job.proposalsHash, "proposals hash", job);
  if (beliefPolicy.policyVersion !== manifest.beliefPolicyVersion)
    throw new ConsolidationRefusal(
      "consolidation-policy-changed",
      `the belief policy does not match the frozen manifest for ${job.consolidationId}`,
    );
  const payloads = manifestPayloads(manifest, stored);
  if (payloads === undefined)
    throw new ConsolidationRefusal(
      "consolidation-manifest-changed",
      `a source of ${job.consolidationId} is missing or no longer matches its frozen hash`,
    );
  const proposals =
    job.rebuild === undefined
      ? consolidationProposals({
          manifest,
          payloads,
          decisions: recorded(job.decisions, "decisions", job),
          beliefPolicy,
          simulationTime: job.simulationTime,
        })
      : [];
  const proposalsHash = consolidationProposalsHash(proposals);
  const drafts =
    job.rebuild === undefined
      ? appendConsolidationMaintenance(
          manifest,
          job.simulationTime,
          consolidationDrafts(
            manifest,
            manifestHash,
            proposals,
            job.simulationTime,
            decisionModels(recorded(job.decisions, "decisions", job)),
          ),
        )
      : [];
  const committedIds = drafts
    .filter((draft) => draft.type !== "ConsolidationRecorded")
    .map((draft) => draft.eventId)
    .sort();
  return {
    proposals,
    proposalsHash,
    drafts,
    matches:
      proposalsHash === expectedHash &&
      (job.state !== "committed" ||
        (manifest.wakeSelectionHash === verifiedWakeSelectionHash &&
          JSON.stringify(committedIds) === JSON.stringify(job.committedEventIds) &&
          committed?.length === drafts.length &&
          drafts.every((draft, index) => matchesCommittedEvent(draft, committed[index]!)))),
  };
}

/**
 * Validates structured summary output and renders its immutable, literal citations. This gate keeps
 * exact format checks only: each entry is one trimmed, non-blank line without Markdown citation
 * brackets. Whether an entry is one sentence is a model's call (the single-claim check), and
 * semantic faithfulness is evaluated separately; this gate proves coverage and membership, never
 * the model's truthfulness.
 */
export function citedSummaryContent(
  proposal: SummaryProposal,
  manifest: ConsolidationManifest,
): string {
  const refuse = (): never => {
    throw new ConsolidationRefusal(
      "consolidation-uncited-source",
      "invalid summary sentence or citation",
    );
  };
  if (!Array.isArray(proposal?.sentences) || proposal.sentences.length === 0) refuse();
  const allowed = new Set(
    [...manifest.items, ...(manifest.publicSources ?? [])].map((item) => item.eventId),
  );
  const guide = "guide" in proposal ? (proposal as FieldGuideProposal).guide : undefined;
  if ("guide" in proposal && (guide === null || typeof guide !== "object")) refuse();
  const clean = (value: unknown): value is string =>
    typeof value === "string" &&
    value.trim() === value &&
    value.length > 0 &&
    !/[\r\n\u0085\u2028\u2029]/.test(value);
  if (
    guide !== undefined &&
    (!clean(guide.title) ||
      !clean(guide.changes?.what) ||
      !clean(guide.changes?.why) ||
      guide.audience?.kind !== "actor" ||
      guide.audience.actorId !== manifest.actorId ||
      manifest.audience !== undefined)
  )
    refuse();
  const lines = proposal.sentences.map((sentence) => {
    if (
      !clean(sentence?.text) ||
      /[[\]]/.test(sentence.text) ||
      !Array.isArray(sentence.cites) ||
      sentence.cites.length === 0 ||
      new Set(sentence.cites).size !== sentence.cites.length ||
      sentence.cites.some(
        (cite) => typeof cite !== "string" || !/^[^\s[\]]+$/.test(cite) || !allowed.has(cite),
      )
    )
      refuse();
    const advice = sentence as FieldGuideProposal["sentences"][number];
    if (
      guide !== undefined &&
      (!Number.isInteger(advice.confidence) ||
        advice.confidence < 0 ||
        advice.confidence > 10000 ||
        !clean(advice.limits))
    )
      refuse();
    return `${sentence.text} ${sentence.cites.map((cite) => `[event:${cite}]`).join(" ")}${guide === undefined ? "" : ` Confidence: ${advice.confidence}/10000; limits: ${advice.limits}`}`;
  });
  const content = (
    guide === undefined
      ? []
      : [
          `# ${guide.title}`,
          `Author: ${manifest.actorId}`,
          `Audience: actor:${guide.audience.actorId}`,
          `Changed: ${guide.changes.what}`,
          `Why: ${guide.changes.why}`,
        ]
  )
    .concat(lines)
    .join("\n");
  if (
    new TextEncoder().encode(content).length >
    (guide === undefined ? MAX_SUMMARY_OCTETS : MAX_FIELD_GUIDE_OCTETS)
  )
    throw new RangeError(
      guide === undefined
        ? "summary exceeds the 4096-byte bound (issue 553)"
        : "field guide exceeds the 8192-byte bound (issue 554)",
    );
  return content;
}
