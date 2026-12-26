// package-export: *

import {
  BELIEF_REVISED_SCHEMA_VERSION,
  type BeliefRevisedPayload,
  COGNITIVE_PRIVACY_CLASS,
  type CognitiveEventDraft,
  type ConsolidationMaintenancePolicy,
  type ConsolidationManifest,
  cognitiveEventProblem,
  decodeBeliefRevised,
  decodeEpisodeRecorded,
  decodeOpaqueId,
  type EpisodeRecordedPayload,
} from "@clockgrove/contracts";
import { canonicalBytes } from "../canonical.js";
import { sha256Hex } from "../perception/sha256.js";
import { beliefRevisionId, lastEvidenceOf } from "./beliefs.js";

export interface MaintenanceEvidence {
  readonly eventId: string;
  readonly payload: BeliefRevisedPayload;
}

/** Frozen evidence supplied by the consolidation owner, bounded by maxManifestItems. */
export interface ConsolidationMaintenanceInput {
  readonly consolidationId: string;
  readonly timelineId: string;
  readonly actorId: string;
  readonly simulationTime: number;
  readonly policy: ConsolidationMaintenancePolicy;
  readonly revisions: readonly MaintenanceEvidence[];
  readonly episodes: readonly {
    readonly eventId: string;
    readonly payload: EpisodeRecordedPayload;
  }[];
  readonly inaccessibleEpisodeIds: readonly string[];
  /** False only to redo a job frozen before revisions carried `lastEvidence`. */
  readonly keepsEvidence?: boolean;
}

/** Pure maintenance: no history row changes, model calls, wall clock, or catch-up loop. */
export function consolidationMaintenanceDrafts(
  input: ConsolidationMaintenanceInput,
): readonly CognitiveEventDraft[] {
  const { policy, simulationTime, actorId, consolidationId } = input;
  if (!policy.consolidation || policy.optOutActors.includes(actorId)) return [];
  if (input.revisions.length + input.episodes.length > policy.maxManifestItems)
    throw new RangeError("maintenance evidence exceeds manifest bound");
  const drafts: CognitiveEventDraft[] = [];
  const append = (
    eventId: string,
    type: "BeliefRevised" | "EpisodeAccessibilityChanged",
    schemaVersion: number,
    payload: Readonly<Record<string, unknown>>,
  ) => {
    const draft: CognitiveEventDraft = {
      eventId: decodeOpaqueId(eventId, "EventId"),
      type,
      schemaVersion,
      actorId,
      simulationTime: BigInt(simulationTime),
      privacyClass: COGNITIVE_PRIVACY_CLASS,
      payloadHash: `sha256:${sha256Hex(canonicalBytes(payload))}`,
      payload,
    };
    const problem = cognitiveEventProblem(draft);
    if (problem !== undefined) throw new RangeError(problem);
    drafts.push(draft);
  };
  const source = (id: string, revision: number) => ({ kind: "event" as const, id, revision });
  const provenance = (sources: readonly ReturnType<typeof source>[]) => ({
    ownerActorId: actorId,
    sources: [source(consolidationId, 1), ...sources],
    acquisition: "consolidation",
    epistemic: "inferred",
    policyVersion: policy.policyVersion,
    modelVersion: "none",
  });
  const groups = new Map<string, MaintenanceEvidence[]>();
  for (const revision of input.revisions) {
    const group = groups.get(revision.payload.beliefId) ?? [];
    group.push(revision);
    groups.set(revision.payload.beliefId, group);
  }
  for (const beliefId of [...groups.keys()].sort()) {
    const history = (groups.get(beliefId) ?? []).sort(
      (a, b) => a.payload.revision - b.payload.revision,
    );
    const head = history.at(-1);
    if (head === undefined) continue;
    if (history.some(({ payload }, index) => payload.revision !== index + 1))
      throw new RangeError("maintenance requires complete revision history");
    if (head.payload.status === "superseded") continue;
    // Maintenance does not reinforce a belief. Evidence revisions alone reset its quiet clock.
    const reinforcement = history
      .filter(
        ({ payload }) => payload.evidence === "supports" && payload.consolidationId === undefined,
      )
      .at(-1);
    const lastDecay = history
      .filter(
        ({ payload }) => payload.consolidationId !== undefined && payload.status === "weakened",
      )
      .at(-1);
    const anchor = Math.max(
      reinforcement?.payload.simulationTime ?? history[0]?.payload.simulationTime ?? 0,
      lastDecay?.payload.simulationTime ?? 0,
    );
    const decisionEvidence =
      head.payload.status === "contradicted" ? { evidenceStatus: "contradicted" as const } : {};
    const lastEvidence =
      input.keepsEvidence === false
        ? undefined
        : lastEvidenceOf(history.map(({ payload }) => payload));
    const upheld = {
      ...decisionEvidence,
      ...(lastEvidence === undefined ? {} : { lastEvidence }),
    };
    let previous = head;
    if (simulationTime - anchor >= policy.decayIntervalMs && head.payload.confidence > 0) {
      const payload: BeliefRevisedPayload = {
        ...head.payload,
        ...upheld,
        provenance: provenance([
          source(head.eventId, head.payload.revision),
        ]) as BeliefRevisedPayload["provenance"],
        confidence: Math.max(0, head.payload.confidence - policy.decayAmount),
        status: "weakened",
        revision: head.payload.revision + 1,
        previousRevisionId: head.eventId,
        consolidationId,
        simulationTime,
      };
      delete (payload as { revisionSummary?: unknown }).revisionSummary;
      const eventId = beliefRevisionId(beliefId, input.timelineId, payload.revision);
      append(
        eventId,
        "BeliefRevised",
        BELIEF_REVISED_SCHEMA_VERSION,
        payload as unknown as Readonly<Record<string, unknown>>,
      );
      previous = { eventId, payload };
    }
    const lastSummary = history.findLastIndex(({ payload }) => payload.status === "consolidated");
    const span = history.slice(lastSummary + 1);
    if (previous !== head) span.push(previous);
    if (span.length > policy.revisionLimit) {
      const first = span[0];
      const last = span.at(-1);
      if (first === undefined || last === undefined) continue;
      const payload: BeliefRevisedPayload = {
        ...previous.payload,
        ...upheld,
        provenance: provenance(
          span.map(({ eventId, payload }) => source(eventId, payload.revision)),
        ) as BeliefRevisedPayload["provenance"],
        revision: previous.payload.revision + 1,
        previousRevisionId: previous.eventId,
        status: "consolidated",
        consolidationId,
        simulationTime,
        revisionSummary: {
          count: span.length,
          firstRevisionId: first.eventId,
          lastRevisionId: last.eventId,
          netConfidenceChange: last.payload.confidence - first.payload.confidence,
          revisionIds: span.map(({ eventId }) => eventId),
        },
      };
      append(
        beliefRevisionId(beliefId, input.timelineId, payload.revision),
        "BeliefRevised",
        BELIEF_REVISED_SCHEMA_VERSION,
        payload as unknown as Readonly<Record<string, unknown>>,
      );
    }
  }
  for (const { eventId, payload } of [...input.episodes].sort((a, b) =>
    a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0,
  )) {
    if (
      simulationTime - payload.simulationTime <= policy.accessibilityHorizonMs ||
      payload.salience.score >= policy.salienceFloor ||
      input.inaccessibleEpisodeIds.includes(payload.episodeId)
    )
      continue;
    const id = `accessibility:${sha256Hex(canonicalBytes([consolidationId, payload.episodeId]))}`;
    append(id, "EpisodeAccessibilityChanged", 1, {
      episodeId: payload.episodeId,
      accessibility: "inaccessible",
      consolidationId,
      provenance: provenance([source(eventId, 1)]),
      simulationTime,
    });
  }
  return Object.freeze(drafts);
}

/** Complete the frozen job with the same ordered maintenance and receipt for commit and replay. */
export function appendConsolidationMaintenance(
  manifest: ConsolidationManifest,
  simulationTime: number,
  modelDrafts: readonly CognitiveEventDraft[],
): readonly CognitiveEventDraft[] {
  if (manifest.audience !== undefined) return modelDrafts;
  if (manifest.actorId === null) throw new TypeError("actor manifest requires actor");
  const frozen = manifest.maintenance;
  if (frozen === undefined) return modelDrafts;
  const revisions = frozen.sources
    .filter((source) => source.payload.beliefId !== undefined)
    .map((source) => ({ eventId: source.eventId, payload: decodeBeliefRevised(source.payload) }));
  const episodes = frozen.sources
    .filter(
      (source) =>
        source.payload.episodeId !== undefined &&
        source.payload.accessibility === undefined &&
        source.payload.beliefId === undefined,
    )
    .map((source) => ({ eventId: source.eventId, payload: decodeEpisodeRecorded(source.payload) }));
  for (const draft of modelDrafts)
    if (draft.type === "BeliefRevised")
      revisions.push({ eventId: draft.eventId, payload: decodeBeliefRevised(draft.payload) });
  const maintenance = consolidationMaintenanceDrafts({
    consolidationId: manifest.consolidationId,
    timelineId: manifest.timelineId,
    actorId: manifest.actorId,
    simulationTime,
    policy: {
      ...frozen.policy,
      maxManifestItems:
        frozen.policy.maxManifestItems +
        revisions.length -
        frozen.sources.filter((source) => source.payload.beliefId !== undefined).length,
    },
    revisions,
    episodes,
    keepsEvidence: frozen.keepsEvidence === true,
    inaccessibleEpisodeIds: frozen.sources
      .filter((source) => source.payload.accessibility === "inaccessible")
      .map((source) => source.payload.episodeId as string),
  });
  const revisionsAndAccess = [
    ...modelDrafts.filter((draft) => draft.type !== "ConsolidationRecorded"),
    ...maintenance,
  ];
  const record = modelDrafts.find((draft) => draft.type === "ConsolidationRecorded");
  if (record === undefined) return modelDrafts;
  const payload = {
    ...record.payload,
    committedEventIds: revisionsAndAccess.map((draft) => draft.eventId).sort(),
  };
  return [
    ...revisionsAndAccess,
    { ...record, payload, payloadHash: `sha256:${sha256Hex(canonicalBytes(payload))}` },
  ];
}
