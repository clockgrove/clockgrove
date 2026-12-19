import type { EventId, ObjectId, WorldFeedCategory } from "@clockgrove/contracts";
import {
  decodeResource,
  MATERIALITY_POLICY_TYPE,
  type MaterialityPolicy,
} from "@clockgrove/world-pack-sdk";

/** Packs without a declaration retain journal ordering. */
export const DEFAULT_MATERIALITY_POLICY: MaterialityPolicy = {
  type: MATERIALITY_POLICY_TYPE,
  weights: {
    semanticImportance: 0,
    relationshipRelevance: 0,
    memberRelevance: 0,
    novelty: 0,
    consequence: 0,
    unresolvedPromises: 0,
    lifecycle: 0,
    safety: 0,
    currentInterest: 0,
  },
};

/** Installed pack artifacts have already passed SDK policy validation. */
export function installedMaterialityPolicy(
  resources: readonly {
    readonly kind: string;
    readonly path: string;
    readonly content: Uint8Array;
  }[],
): MaterialityPolicy {
  for (const resource of resources) {
    if (resource.kind !== "policies") continue;
    const value = decodeResource(resource.content, resource.path);
    if (
      typeof value === "object" &&
      value !== null &&
      "type" in value &&
      value.type === MATERIALITY_POLICY_TYPE
    )
      return value as MaterialityPolicy;
  }
  return DEFAULT_MATERIALITY_POLICY;
}

export type MaterialitySignals = Readonly<Partial<MaterialityPolicy["weights"]>>;

/** Internal projection input: callers must authorize events before creating candidates. */
export interface MaterialFeedCandidate {
  readonly eventId: EventId;
  readonly position: bigint;
  readonly simTimeMs: bigint;
  readonly category: WorldFeedCategory;
  readonly eventType: string;
  readonly visitorMovement?: string;
  readonly objectId: ObjectId | null;
  readonly text: string;
  readonly signals: MaterialitySignals;
}

export interface RankedMaterialItem {
  readonly id: EventId;
  readonly simTimeMs: bigint;
  readonly category: WorldFeedCategory;
  readonly objectId: ObjectId | null;
  readonly score: bigint;
  readonly sourceEventIds: readonly EventId[];
  readonly texts: readonly string[];
}

function compare(a: MaterialFeedCandidate, b: MaterialFeedCandidate): number {
  if (a.position !== b.position) return a.position > b.position ? -1 : 1;
  return a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0;
}

function score(policy: MaterialityPolicy, signals: MaterialitySignals): bigint {
  let total = 0n;
  for (const key of Object.keys(policy.weights) as (keyof MaterialityPolicy["weights"])[]) {
    const value = signals[key] ?? 0;
    if (!Number.isSafeInteger(value) || value < 0)
      throw new RangeError(`materiality.${key}: expected a nonnegative safe integer`);
    total += BigInt(policy.weights[key]) * BigInt(value);
  }
  return total;
}

/** Deterministic ranking with exact scores; no model, clock or mutable reader state. */
export function rankMaterialFeed(
  candidates: readonly MaterialFeedCandidate[],
  policy: MaterialityPolicy,
): readonly RankedMaterialItem[] {
  const groups: { head: MaterialFeedCandidate; events: MaterialFeedCandidate[]; score: bigint }[] =
    [];
  const repetitive = new Map<string, (typeof groups)[number]>();
  for (const candidate of [...candidates].sort(compare)) {
    const value = score(policy, candidate.signals);
    const key =
      candidate.visitorMovement ??
      ((candidate.category === "movement" || candidate.category === "resource") &&
      candidate.objectId !== null
        ? JSON.stringify([candidate.category, candidate.eventType, candidate.objectId])
        : undefined);
    const prior = key === undefined ? undefined : repetitive.get(key);
    if (prior !== undefined) {
      prior.events.push(candidate);
      if (value > prior.score) prior.score = value;
    } else {
      const group = { head: candidate, events: [candidate], score: value };
      groups.push(group);
      if (key !== undefined) repetitive.set(key, group);
    }
  }
  return groups
    .sort((a, b) => (a.score !== b.score ? (a.score > b.score ? -1 : 1) : compare(a.head, b.head)))
    .map(({ head, events, score: value }) => ({
      id: head.eventId,
      simTimeMs: head.simTimeMs,
      category: head.category,
      objectId: head.objectId,
      score: value,
      sourceEventIds: events.map((event) => event.eventId),
      texts: events.map((event) => event.text),
    }));
}
