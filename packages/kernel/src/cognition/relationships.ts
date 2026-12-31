// package-export: *

import {
  COGNITIVE_PRIVACY_CLASS,
  type CognitiveEventDraft,
  type CognitiveSource,
  decodeOpaqueId,
  type PerceptionRecordedPayload,
  RELATIONSHIP_EVIDENCE_KINDS,
  RELATIONSHIP_REVISED_SCHEMA_VERSION,
  RELATIONSHIP_TYPES,
  type RelationshipEvidenceKind,
  type RelationshipRevisedPayload,
  type RelationshipType,
} from "@clockgrove/contracts";
import { canonicalBytes } from "../canonical.js";
import { sha256Hex } from "../perception/sha256.js";

/** The pack resource type that sets the relationship update policy (`docs/relationships.md`). */
export const RELATIONSHIP_POLICY_TYPE = "clockgrove.relationship-policy";

/** A decoded relationship update policy; `policyVersion` is recorded in every revision's provenance. */
export interface RelationshipPolicy {
  readonly policyVersion: string;
  readonly relationships: boolean;
  /** Trust used in the absence of an edge, in basis points. */
  readonly strangerTrust: number;
  readonly initialTrust?: ReadonlyMap<string, ReadonlyMap<string, number>>;
  /** Unique and sorted. */
  readonly optOutActors: readonly string[];
  /** Simulation milliseconds without evidence after which an edge decays one step. */
  readonly decayIntervalMs: number;
  /** Per type, basis points 0 to 10000: the highest magnitude, and what one decay step removes. */
  readonly types: Readonly<Record<RelationshipType, Readonly<{ cap: number; decay: number }>>>;
  /** Per evidence kind and type, signed basis points -10000 to 10000 added to the magnitude. */
  readonly evidence: Readonly<
    Record<RelationshipEvidenceKind, Readonly<Record<RelationshipType, number>>>
  >;
}

/** A relationship policy resource that breaks the schema, at the offending path. */
export class RelationshipPolicyError extends RangeError {
  constructor(
    readonly path: string,
    message: string,
  ) {
    super(`${path}: ${message}`);
    this.name = "RelationshipPolicyError";
  }
}

const DEFAULT_STRANGER_TRUST = 5000;

const RESOURCE_KEYS = [
  "type",
  "schemaVersion",
  "relationships",
  "optOutActors",
  "decayIntervalMs",
  "types",
  "evidence",
];

/** Decodes a `clockgrove.relationship-policy` resource (schema version 1); any breach throws. */
export function decodeRelationshipPolicy(
  value: unknown,
  policyVersion: string,
): RelationshipPolicy {
  const bad = (path: string, message: string): never => {
    throw new RelationshipPolicyError(path, message);
  };
  const object = (
    candidate: unknown,
    path: string,
    members: readonly string[],
    optional: readonly string[] = [],
  ) => {
    if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate))
      return bad(path, "expected an object");
    const input = candidate as Record<string, unknown>;
    const keys = Object.keys(input);
    for (const key of keys)
      if (!members.includes(key) && !optional.includes(key))
        bad(`${path}.${key}`, "unknown member");
    for (const key of members) if (!keys.includes(key)) bad(`${path}.${key}`, "missing member");
    return input;
  };
  const points = (candidate: unknown, path: string, min: number): number => {
    if (
      typeof candidate !== "number" ||
      !Number.isInteger(candidate) ||
      candidate < min ||
      candidate > 10000
    )
      return bad(path, `expected integer basis points from ${min} to 10000`);
    return candidate;
  };
  const input = object(value, "policy", RESOURCE_KEYS, ["strangerTrust"]);
  if (input.type !== RELATIONSHIP_POLICY_TYPE)
    bad("policy.type", `expected ${RELATIONSHIP_POLICY_TYPE}`);
  if (input.schemaVersion !== 1) bad("policy.schemaVersion", "expected schema version 1");
  if (input.relationships !== "on" && input.relationships !== "off")
    bad("policy.relationships", 'expected "on" or "off"');
  const optOut = input.optOutActors;
  if (!Array.isArray(optOut)) return bad("policy.optOutActors", "expected a list of actor ids");
  optOut.forEach((actor: unknown, index) => {
    if (typeof actor !== "string" || actor.length === 0)
      bad(`policy.optOutActors[${index}]`, "expected an actor id");
    if (index > 0 && !((optOut[index - 1] as string) < (actor as string)))
      bad(`policy.optOutActors[${index}]`, "expected unique actor ids in sorted order");
  });
  const interval = input.decayIntervalMs;
  if (typeof interval !== "number" || !Number.isSafeInteger(interval) || interval <= 0)
    bad("policy.decayIntervalMs", "expected a positive integer of simulation milliseconds");
  const typesInput = object(input.types, "policy.types", RELATIONSHIP_TYPES);
  const types = {} as Record<RelationshipType, Readonly<{ cap: number; decay: number }>>;
  for (const type of RELATIONSHIP_TYPES) {
    const path = `policy.types.${type}`;
    const member = object(typesInput[type], path, ["cap", "decay"]);
    types[type] = Object.freeze({
      cap: points(member.cap, `${path}.cap`, 0),
      decay: points(member.decay, `${path}.decay`, 0),
    });
  }
  const evidenceInput = object(input.evidence, "policy.evidence", RELATIONSHIP_EVIDENCE_KINDS);
  const evidence = {} as Record<
    RelationshipEvidenceKind,
    Readonly<Record<RelationshipType, number>>
  >;
  for (const kind of RELATIONSHIP_EVIDENCE_KINDS) {
    const path = `policy.evidence.${kind}`;
    const member = object(evidenceInput[kind], path, RELATIONSHIP_TYPES);
    const deltas = {} as Record<RelationshipType, number>;
    for (const type of RELATIONSHIP_TYPES)
      deltas[type] = points(member[type], `${path}.${type}`, -10000);
    evidence[kind] = Object.freeze(deltas);
  }
  return Object.freeze({
    policyVersion,
    relationships: input.relationships === "on",
    strangerTrust:
      input.strangerTrust === undefined
        ? DEFAULT_STRANGER_TRUST
        : points(input.strangerTrust, "policy.strangerTrust", 0),
    optOutActors: Object.freeze([...(optOut as string[])]),
    decayIntervalMs: interval as number,
    types: Object.freeze(types),
    evidence: Object.freeze(evidence),
  });
}

/** The engine's policy for a pack without a relationship policy resource: on for every actor. */
export const DEFAULT_RELATIONSHIP_POLICY_RESOURCE = Object.freeze({
  type: RELATIONSHIP_POLICY_TYPE,
  schemaVersion: 1,
  relationships: "on",
  strangerTrust: DEFAULT_STRANGER_TRUST,
  optOutActors: Object.freeze([] as string[]),
  decayIntervalMs: 604800000,
  types: Object.freeze({
    trust: Object.freeze({ cap: 10000, decay: 100 }),
    affection: Object.freeze({ cap: 10000, decay: 100 }),
    familiarity: Object.freeze({ cap: 10000, decay: 250 }),
    fear: Object.freeze({ cap: 10000, decay: 500 }),
  }),
  evidence: Object.freeze({
    presence: Object.freeze({ trust: 100, affection: 0, familiarity: 500, fear: 0 }),
    harm: Object.freeze({ trust: -2500, affection: 0, familiarity: 0, fear: 1500 }),
  }),
});

export const DEFAULT_RELATIONSHIP_POLICY: RelationshipPolicy = decodeRelationshipPolicy(
  DEFAULT_RELATIONSHIP_POLICY_RESOURCE,
  "clockgrove.default-relationship-policy@1",
);

/**
 * The world's one installed relationship policy, versioned `<id>@<version>`, else the default.
 */
export function relationshipPolicyOf(
  installed: readonly {
    readonly id: string;
    readonly version: number;
    readonly value: unknown;
  }[],
  visitors?: Pick<import("../visitor/map.js").VisitorMap, "entities">,
): RelationshipPolicy {
  const found = installed.filter(
    (entry) =>
      typeof entry.value === "object" &&
      entry.value !== null &&
      (entry.value as { type?: unknown }).type === RELATIONSHIP_POLICY_TYPE,
  );
  if (found.length > 1)
    throw new RelationshipPolicyError("policies", "more than one relationship policy");
  const [only] = found;
  const policy =
    only === undefined
      ? DEFAULT_RELATIONSHIP_POLICY
      : decodeRelationshipPolicy(only.value, `${only.id}@${only.version}`);
  const initialTrust = new Map<string, Map<string, number>>();
  for (const { id, manner } of visitors?.entities ?? []) {
    if (!manner?.trusts?.length || !relationshipsOn(policy, id)) continue;
    initialTrust.set(
      id,
      new Map(
        manner.trusts.map(({ resident, amount }) => [
          resident,
          Math.min(amount, policy.types.trust.cap),
        ]),
      ),
    );
  }
  return initialTrust.size ? { ...policy, initialTrust } : policy;
}

export function startingTrust(policy: RelationshipPolicy, holder: string, other: string) {
  return (
    (relationshipsOn(policy, holder) ? policy.initialTrust?.get(holder)?.get(other) : undefined) ??
    policy.strangerTrust
  );
}

/** Whether the policy lets `actorId` hold relationships: on, and the actor not opted out. */
export function relationshipsOn(policy: RelationshipPolicy, actorId: string): boolean {
  return policy.relationships && !policy.optOutActors.includes(actorId);
}

/** The world and timeline a relationship's revisions are folded in. */
export interface RelationshipScope {
  readonly worldId: string;
  readonly timelineId: string;
}

/**
 * `relationship:` and the SHA-256 of the canonical `[worldId, fromActorId, toActorId, type]`: one per
 * world, ordered pair and type, the same on every timeline of the world.
 */
export function relationshipIdOf(
  worldId: string,
  fromActorId: string,
  toActorId: string,
  type: RelationshipType,
): string {
  return `relationship:${sha256Hex(canonicalBytes([worldId, fromActorId, toActorId, type]))}`;
}

/** `relationship-revision:` and the SHA-256 of the canonical `[relationshipId, timelineId, revision]`. */
export function relationshipRevisionId(
  relationshipId: string,
  timelineId: string,
  revision: number,
): string {
  return `relationship-revision:${sha256Hex(canonicalBytes([relationshipId, timelineId, revision]))}`;
}

/** One experience of `fromActorId`'s that bears on its relationships toward `toActorId`. */
export interface RelationshipEvidenceInput {
  readonly kind: RelationshipEvidenceKind | "death";
  readonly fromActorId: string;
  readonly toActorId: string;
  readonly perceptionId: string;
  readonly sourceEventId: string;
  readonly simulationTime: number;
  readonly sources: readonly CognitiveSource[];
}

/**
 * The relationship evidence one of the owner's perceptions gives, or undefined. Only a `full`
 * perception of another actor counts: its `movement.completed` is `presence`, and its
 * `resource.consumed` of the holder the owner is seeking food at (`seekingFood`, read after the
 * event; null when the owner is not seeking food) is `harm`.
 */
export function relationshipEvidence(
  perception: PerceptionRecordedPayload,
  seekingFood: string | null,
): RelationshipEvidenceInput | undefined {
  const owner = perception.provenance.ownerActorId;
  const perceived = perception.perceived;
  if (
    perception.detailLevel !== "full" ||
    perceived?.actorId === undefined ||
    perceived.actorId === owner
  )
    return undefined;
  let kind: RelationshipEvidenceKind | "death";
  if (perception.sourceEventType === "lifecycle.died") kind = "death";
  else if (perception.sourceEventType === "movement.completed") kind = "presence";
  else if (
    perception.sourceEventType === "resource.consumed" &&
    perceived.targetId !== undefined &&
    perceived.targetId === seekingFood
  )
    kind = "harm";
  else return undefined;
  return {
    kind,
    fromActorId: owner,
    toActorId: perceived.actorId,
    perceptionId: perception.perceptionId,
    sourceEventId: perception.sourceEventId,
    simulationTime: perceived.simulationTime,
    sources: [
      { kind: "perception", id: perception.perceptionId, revision: perception.sourceRevision },
      { kind: "event", id: perception.sourceEventId, revision: perception.sourceRevision },
    ],
  };
}

/**
 * One stored revision of a relationship and the timeline its row was written on, which with the
 * payload gives the row's event ID.
 */
export interface RelationshipHistoryRevision {
  readonly timelineId: string;
  readonly payload: RelationshipRevisedPayload;
}

function validateHistory(
  history: readonly RelationshipHistoryRevision[],
  relationshipId: string,
): void {
  const first = history[0]?.payload.revision ?? 1;
  history.forEach(({ payload: revision }, index) => {
    const before = history[index - 1];
    if (
      revision.relationshipId !== relationshipId ||
      !Number.isInteger(first) ||
      first < 1 ||
      revision.revision !== first + index ||
      (revision.revision === 1 && revision.previousRevisionId !== null) ||
      (before !== undefined &&
        revision.previousRevisionId !==
          relationshipRevisionId(relationshipId, before.timelineId, before.payload.revision))
    )
      throw new RangeError(
        "relationship history must be this relationship's latest revisions, ascending and contiguous, each linked to the one before",
      );
  });
}

function draftOf(
  payload: RelationshipRevisedPayload,
  scope: RelationshipScope,
): CognitiveEventDraft {
  return {
    schemaVersion: RELATIONSHIP_REVISED_SCHEMA_VERSION,
    eventId: decodeOpaqueId(
      relationshipRevisionId(payload.relationshipId, scope.timelineId, payload.revision),
      "EventId",
    ),
    type: "RelationshipRevised",
    actorId: payload.fromActorId,
    simulationTime: BigInt(payload.simulationTime),
    privacyClass: COGNITIVE_PRIVACY_CLASS,
    payloadHash: `sha256:${sha256Hex(canonicalBytes(payload))}`,
    payload: payload as unknown as Readonly<Record<string, unknown>>,
  };
}

const previousIdOf = (last: RelationshipHistoryRevision | undefined): string | null =>
  last === undefined
    ? null
    : relationshipRevisionId(last.payload.relationshipId, last.timelineId, last.payload.revision);

/**
 * The next revision of `evidence.fromActorId`'s `type` edge toward `evidence.toActorId`, with no
 * model call, or undefined: when relationships are off for the owner, the policy gives the evidence
 * no weight for the type, the evidence is older than the edge's latest revision, `history` already
 * cites the perception, or the evidence would weaken a non-trust edge not yet formed. `history` is the edge's
 * latest revisions visible on the fold's timeline, validated as `reviseBelief` validates a belief's,
 * reaching back to revision 1 or to a revision before the evidence's time, so every revision that
 * could cite the perception is in it (a `RangeError` otherwise). A revision is made even when the
 * cap leaves the magnitude unchanged: it is reinforcing evidence and restarts the decay clock.
 */
export function reviseRelationship(
  history: readonly RelationshipHistoryRevision[],
  evidence: RelationshipEvidenceInput,
  type: RelationshipType,
  policy: RelationshipPolicy,
  scope: RelationshipScope,
): CognitiveEventDraft | undefined {
  if (!relationshipsOn(policy, evidence.fromActorId)) return undefined;
  if (!RELATIONSHIP_TYPES.includes(type))
    throw new RangeError(`unknown relationship type: ${type}`);
  const relationshipId = relationshipIdOf(
    scope.worldId,
    evidence.fromActorId,
    evidence.toActorId,
    type,
  );
  validateHistory(history, relationshipId);
  const delta = evidence.kind === "death" ? 0 : policy.evidence[evidence.kind][type];
  if (delta === 0 && evidence.kind !== "death") return undefined;
  const last = history.at(-1);
  if (last?.payload.cause === "owner-death") return undefined;
  if (
    evidence.kind === "death" &&
    (last === undefined || history.some(({ payload }) => payload.cause === "death"))
  )
    return undefined;
  // Evidence older than the latest revision was folded before it, or is out of order: either way
  // it makes nothing, so a second fold of the same evidence is a no-op whatever the latest revision.
  if (last !== undefined && evidence.simulationTime < last.payload.simulationTime) return undefined;
  const earliest = history[0]?.payload;
  if (
    earliest !== undefined &&
    earliest.revision > 1 &&
    earliest.simulationTime >= evidence.simulationTime
  )
    throw new RangeError(
      "relationship history must reach back to revision 1 or to a revision before the evidence's time",
    );
  if (history.some(({ payload }) => payload.evidence?.perceptionId === evidence.perceptionId))
    return undefined;
  const prior =
    last?.payload.magnitude ??
    (type === "trust"
      ? startingTrust(policy, evidence.fromActorId, evidence.toActorId)
      : undefined);
  if (delta < 0 && prior === undefined) return undefined;
  const magnitude = Math.min(policy.types[type].cap, Math.max(0, (prior ?? 0) + delta));
  const payload: RelationshipRevisedPayload = {
    relationshipId,
    provenance: {
      ownerActorId: evidence.fromActorId,
      sources: evidence.sources.map(({ kind, id, revision }) => ({ kind, id, revision })),
      acquisition: "direct-perception",
      epistemic: "direct",
      policyVersion: policy.policyVersion,
      modelVersion: "none",
    },
    fromActorId: evidence.fromActorId,
    toActorId: evidence.toActorId,
    type,
    magnitude,
    revision: (last?.payload.revision ?? 0) + 1,
    previousRevisionId: previousIdOf(last),
    cause: evidence.kind === "death" ? "death" : "evidence",
    evidence: {
      kind: evidence.kind,
      perceptionId: evidence.perceptionId,
      sourceEventId: evidence.sourceEventId,
    },
    reinforcedAt: evidence.kind === "death" ? last!.payload.reinforcedAt : evidence.simulationTime,
    simulationTime: evidence.simulationTime,
  };
  return draftOf(payload, scope);
}

/**
 * The decay revisions of the edge `history` ends in, up to and including `until`: one per
 * `decayIntervalMs` of simulation time since its latest revision, each removing `decay` until the
 * magnitude reaches 0. Nothing for an empty history (decay never forms an edge), relationships off
 * for the owner, or a type that does not decay.
 */
export function decayRelationship(
  history: readonly RelationshipHistoryRevision[],
  until: number,
  policy: RelationshipPolicy,
  scope: RelationshipScope,
): CognitiveEventDraft[] {
  const first = history.at(-1)?.payload;
  if (first === undefined || first.cause === "owner-death") return [];
  validateHistory(
    history,
    relationshipIdOf(scope.worldId, first.fromActorId, first.toActorId, first.type),
  );
  const decay = policy.types[first.type].decay;
  if (!relationshipsOn(policy, first.fromActorId) || decay === 0) return [];
  const drafts: CognitiveEventDraft[] = [];
  let last = history.at(-1) as RelationshipHistoryRevision;
  let next = last.payload.simulationTime + policy.decayIntervalMs;
  while (last.payload.magnitude > 0 && next <= until) {
    const before = last.payload;
    const payload: RelationshipRevisedPayload = {
      relationshipId: before.relationshipId,
      provenance: {
        ...before.provenance,
        sources: before.provenance.sources.map(({ kind, id, revision }) => ({
          kind,
          id,
          revision,
        })),
        acquisition: "consolidation",
        policyVersion: policy.policyVersion,
      },
      fromActorId: before.fromActorId,
      toActorId: before.toActorId,
      type: before.type,
      magnitude: Math.max(0, before.magnitude - decay),
      revision: before.revision + 1,
      previousRevisionId: previousIdOf(last),
      cause: "decay",
      evidence: null,
      reinforcedAt: before.reinforcedAt,
      simulationTime: next,
    };
    drafts.push(draftOf(payload, scope));
    last = { timelineId: scope.timelineId, payload };
    next = payload.simulationTime + policy.decayIntervalMs;
  }
  return drafts;
}

/** Canonical death closes an existing outgoing edge without claiming the owner perceived it. */
export function freezeRelationship(
  history: readonly RelationshipHistoryRevision[],
  death: RelationshipOwnerDeath,
  policy: RelationshipPolicy,
  scope: RelationshipScope,
): CognitiveEventDraft | undefined {
  const last = history.at(-1);
  if (last === undefined || last.payload.cause === "owner-death") return undefined;
  const before = last.payload;
  if (before.simulationTime > death.simulationTime)
    throw new RangeError("relationship history extends beyond its owner's death");
  return draftOf(
    {
      ...before,
      provenance: {
        ...before.provenance,
        sources: [{ kind: "event", id: death.sourceEventId, revision: death.sourceRevision }],
        acquisition: "consolidation",
        policyVersion: policy.policyVersion,
      },
      revision: before.revision + 1,
      previousRevisionId: previousIdOf(last),
      cause: "owner-death",
      evidence: null,
      simulationTime: death.simulationTime,
    },
    scope,
  );
}

/** Trusted journal death input; never inferred from an observer's perception. */
export interface RelationshipOwnerDeath {
  readonly simulationTime: number;
  readonly sourceEventId: string;
  readonly sourceRevision: number;
  readonly commandId: string;
}
