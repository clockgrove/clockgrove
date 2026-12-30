// package-export: *

import {
  BELIEF_RELATIONS,
  BELIEF_REVISED_SCHEMA_VERSION,
  type BeliefEvidence,
  type BeliefGuess,
  type BeliefLastEvidence,
  type BeliefProposition,
  type BeliefRelation,
  type BeliefRevisedPayload,
  type BeliefStatus,
  COGNITIVE_PRIVACY_CLASS,
  type CognitiveEventDraft,
  type CognitiveSource,
  ContractDecodeError,
  type DeedKind,
  decodeGuessRules,
  decodeOpaqueId,
  type EpisodeRecordedPayload,
  type GuessRule,
  type GuessTerm,
  type ObjectId,
  type PlanClaim,
  type SimTimeMs,
} from "@clockgrove/contracts";
import {
  type BeliefActEventData,
  LEARNED_REF_PREFIX,
  type LearnedCognition,
  type LearnedEntry,
  type LearnedWhereabouts,
  MAX_SCRIPTED_ENTRIES,
  validateLearnedCognition,
} from "@clockgrove/domain";
import { canonicalBytes } from "../canonical.js";
import { sha256Hex } from "../perception/sha256.js";

/** The pack resource type that sets the belief update policy (`docs/beliefs.md`). */
export const BELIEF_POLICY_TYPE = "clockgrove.belief-policy";

/** A decoded belief update policy; `policyVersion` is recorded in every revision's provenance. */
export interface BeliefPolicy {
  readonly policyVersion: string;
  readonly learning: boolean;
  /** Policy adoption lifetime in simulation milliseconds (#501). */
  readonly bindingLifetime: number;
  /** Optional policy wake shadow sampling, in basis points; absent means disabled. */
  readonly policyShadowSampleBp?: number;
  /** Unique and sorted. */
  readonly optOutActors: readonly string[];
  /** Confidence values are integer basis points, 0 to 10000. */
  readonly initialConfidence: number;
  readonly testimonyConfidence: number;
  readonly reinforcement: number;
  readonly weakening: number;
  readonly contradictedBelow: number;
  readonly episodeMemoryValue: number;
  /** The `freshness` the scorer reads for an unseen food holder the actor believes relieves hunger. */
  readonly assumedFreshness: number;
  /** The rules by which characters guess one thing from others they believe (`docs/guesses.md`). */
  readonly guesses?: readonly GuessRule[];
}

/** A belief policy resource that breaks the schema, at the offending path. */
export class BeliefPolicyError extends RangeError {
  constructor(
    readonly path: string,
    message: string,
  ) {
    super(`${path}: ${message}`);
    this.name = "BeliefPolicyError";
  }
}

const BASIS_POINT_KEYS = [
  "initialConfidence",
  "testimonyConfidence",
  "reinforcement",
  "weakening",
  "contradictedBelow",
  "episodeMemoryValue",
  "assumedFreshness",
] as const;
const RESOURCE_KEYS = [
  "type",
  "schemaVersion",
  "learning",
  "optOutActors",
  "bindingLifetime",
  ...BASIS_POINT_KEYS,
];

/** Decodes a `clockgrove.belief-policy` resource (schema version 1); any breach throws. */
export function decodeBeliefPolicy(value: unknown, policyVersion: string): BeliefPolicy {
  const bad = (path: string, message: string): never => {
    throw new BeliefPolicyError(path, message);
  };
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return bad("policy", "expected an object");
  const input = value as Record<string, unknown>;
  const keys = Object.keys(input);
  for (const key of keys)
    if (!RESOURCE_KEYS.includes(key) && key !== "policyShadowSampleBp" && key !== "guesses")
      bad(`policy.${key}`, "unknown member");
  for (const key of RESOURCE_KEYS) if (!keys.includes(key)) bad(`policy.${key}`, "missing member");
  if (input.type !== BELIEF_POLICY_TYPE) bad("policy.type", `expected ${BELIEF_POLICY_TYPE}`);
  if (input.schemaVersion !== 1) bad("policy.schemaVersion", "expected schema version 1");
  if (input.learning !== "on" && input.learning !== "off")
    bad("policy.learning", 'expected "on" or "off"');
  if (
    typeof input.bindingLifetime !== "number" ||
    !Number.isSafeInteger(input.bindingLifetime) ||
    input.bindingLifetime <= 0
  )
    bad("policy.bindingLifetime", "expected positive safe simulation milliseconds");
  if (
    input.policyShadowSampleBp !== undefined &&
    (typeof input.policyShadowSampleBp !== "number" ||
      !Number.isInteger(input.policyShadowSampleBp) ||
      input.policyShadowSampleBp < 0 ||
      input.policyShadowSampleBp > 10000)
  )
    bad("policy.policyShadowSampleBp", "expected integer basis points from 0 to 10000");
  const optOut = input.optOutActors;
  if (!Array.isArray(optOut)) return bad("policy.optOutActors", "expected a list of actor ids");
  optOut.forEach((actor: unknown, index) => {
    if (typeof actor !== "string" || actor.length === 0)
      bad(`policy.optOutActors[${index}]`, "expected an actor id");
    if (index > 0 && !((optOut[index - 1] as string) < (actor as string)))
      bad(`policy.optOutActors[${index}]`, "expected unique actor ids in sorted order");
  });
  const points = (key: (typeof BASIS_POINT_KEYS)[number]): number => {
    const point = input[key];
    if (typeof point !== "number" || !Number.isInteger(point) || point < 0 || point > 10000)
      return bad(`policy.${key}`, "expected integer basis points from 0 to 10000");
    return point;
  };
  return Object.freeze({
    policyVersion,
    ...(input.guesses === undefined ? {} : { guesses: guessRules(input.guesses) }),
    ...(input.policyShadowSampleBp === undefined
      ? {}
      : { policyShadowSampleBp: input.policyShadowSampleBp as number }),
    learning: input.learning === "on",
    bindingLifetime: input.bindingLifetime as number,
    optOutActors: Object.freeze([...(optOut as string[])]),
    initialConfidence: points("initialConfidence"),
    testimonyConfidence: points("testimonyConfidence"),
    reinforcement: points("reinforcement"),
    weakening: points("weakening"),
    contradictedBelow: points("contradictedBelow"),
    episodeMemoryValue: points("episodeMemoryValue"),
    assumedFreshness: points("assumedFreshness"),
  });
}

function guessRules(value: unknown): readonly GuessRule[] {
  try {
    return decodeGuessRules(value, "policy.guesses");
  } catch (error) {
    if (!(error instanceof ContractDecodeError)) throw error;
    throw new BeliefPolicyError(error.path, error.message.slice(error.path.length + 2));
  }
}

/** The engine's policy for a pack without a belief policy resource: learning on for every actor. */
export const DEFAULT_BELIEF_POLICY_RESOURCE = Object.freeze({
  type: BELIEF_POLICY_TYPE,
  schemaVersion: 1,
  learning: "on",
  // #501: one simulated day gives routine policy learning a daily reconsideration boundary.
  bindingLifetime: 86_400_000,
  optOutActors: Object.freeze([] as string[]),
  initialConfidence: 7500,
  testimonyConfidence: 7500,
  reinforcement: 1000,
  weakening: 5000,
  contradictedBelow: 3000,
  episodeMemoryValue: 0,
  assumedFreshness: 10000,
});

export const DEFAULT_BELIEF_POLICY: BeliefPolicy = decodeBeliefPolicy(
  DEFAULT_BELIEF_POLICY_RESOURCE,
  "clockgrove.default-belief-policy@1",
);

/** The policy a journal recorded before this Objective replays with: no belief-policy version, so learning off. */
export const UNRECORDED_BELIEF_POLICY: BeliefPolicy = decodeBeliefPolicy(
  { ...DEFAULT_BELIEF_POLICY_RESOURCE, learning: "off" },
  "none",
);

/**
 * The world's one installed belief policy, versioned `<id>@<version>`, else the default. A replay
 * passes `recordedVersion`, the belief-policy version its journal recorded: `null`, a journal
 * recorded before this Objective, replays with learning off (`UNRECORDED_BELIEF_POLICY`), and so does
 * `"none"`, the version such a replay records in its turn, so a recorded version can always be passed
 * back as read; any other version must name the policy the world resolves to, else the replay is
 * refused. A live run passes nothing.
 */
export function beliefPolicyOf(
  installed: readonly {
    readonly id: string;
    readonly version: number;
    readonly value: unknown;
  }[],
  recordedVersion?: string | null,
): BeliefPolicy {
  if (recordedVersion === null || recordedVersion === UNRECORDED_BELIEF_POLICY.policyVersion)
    return UNRECORDED_BELIEF_POLICY;
  const policy = installedBeliefPolicy(installed);
  if (recordedVersion !== undefined && recordedVersion !== policy.policyVersion)
    throw new BeliefPolicyError(
      "recordedVersion",
      `the journal recorded ${recordedVersion}, but the world's belief policy is ${policy.policyVersion}`,
    );
  return policy;
}

function installedBeliefPolicy(
  installed: readonly {
    readonly id: string;
    readonly version: number;
    readonly value: unknown;
  }[],
): BeliefPolicy {
  const found = installed.filter(
    (entry) =>
      typeof entry.value === "object" &&
      entry.value !== null &&
      (entry.value as { type?: unknown }).type === BELIEF_POLICY_TYPE,
  );
  if (found.length > 1) throw new BeliefPolicyError("policies", "more than one belief policy");
  const [only] = found;
  if (only === undefined) return DEFAULT_BELIEF_POLICY;
  return decodeBeliefPolicy(only.value, `${only.id}@${only.version}`);
}

/** Whether the policy lets `actorId` learn: learning on, and the actor not opted out. */
export function learningOn(policy: BeliefPolicy, actorId: string): boolean {
  return policy.learning && !policy.optOutActors.includes(actorId);
}

/** Whether a rule of `actorId`, which learns, could conclude `proposition`. */
function mayGuess(
  policy: BeliefPolicy,
  actorId: string,
  { subject, relation, object }: BeliefProposition,
): boolean {
  const fits = (term: GuessTerm, id: string) => typeof term !== "string" || term === id;
  return (policy.guesses ?? []).some(
    ({ actorIds, conclude }) =>
      actorIds.includes(actorId) &&
      conclude.relation === relation &&
      fits(conclude.subjectId, subject) &&
      (conclude.placeId === undefined || fits(conclude.placeId, object)),
  );
}

/** The world and timeline a belief's revisions are folded in. */
export interface BeliefScope {
  readonly worldId: string;
  readonly timelineId: string;
}

/**
 * `belief:` and the SHA-256 of the canonical `[worldId, actorId, proposition]`: unique across the
 * worlds of one tenant, and the same on every timeline of a world.
 */
export function beliefIdOf(
  worldId: string,
  actorId: string,
  proposition: BeliefProposition,
): string {
  const { subject, relation, object } = proposition;
  return `belief:${sha256Hex(canonicalBytes([worldId, actorId, { subject, relation, object }]))}`;
}

/**
 * The event ID of a belief's revision: `belief-revision:` and the SHA-256 of the canonical
 * `[beliefId, timelineId, revision]`, unique per row under migration 0088's `(tenant_id, event_id)`.
 */
export function beliefRevisionId(beliefId: string, timelineId: string, revision: number): string {
  return `belief-revision:${sha256Hex(canonicalBytes([beliefId, timelineId, revision]))}`;
}

/** Refuses a history that is not this belief's latest revisions, each linked to the one before. */
export function checkBeliefHistory(
  history: readonly BeliefHistoryRevision[],
  beliefId: string,
): void {
  const first = history[0]?.payload.revision ?? 1;
  history.forEach(({ payload: revision }, index) => {
    const before = history[index - 1];
    if (
      revision.beliefId !== beliefId ||
      !Number.isInteger(first) ||
      first < 1 ||
      revision.revision !== first + index ||
      (revision.revision === 1 && revision.previousRevisionId !== null) ||
      (before !== undefined &&
        revision.previousRevisionId !==
          beliefRevisionId(beliefId, before.timelineId, before.payload.revision))
    )
      throw new RangeError(
        "belief history must be this belief's latest revisions, ascending and contiguous, each linked to the one before",
      );
  });
}

/** The revision after `last` that `episode` causes, as the event that records it. */
export function beliefRevisionDraft(
  last: BeliefHistoryRevision | undefined,
  episode: RevisingEpisode,
  ownerActorId: string,
  held: Pick<
    BeliefRevisedPayload,
    "proposition" | "deed" | "plan" | "confidence" | "status" | "evidence"
  > & {
    /** Whether its holder was told it, or what it guessed it from; otherwise it saw it. */
    readonly testimony?: boolean;
    readonly guess?: BeliefGuess;
    /** What a guess cites after the episode: the revisions it came from. */
    readonly grounds?: readonly CognitiveSource[];
  },
  policy: BeliefPolicy,
  scope: BeliefScope,
): CognitiveEventDraft {
  const beliefId = beliefIdOf(scope.worldId, ownerActorId, held.proposition);
  const revision = (last?.payload.revision ?? 0) + 1;
  const payload: BeliefRevisedPayload = {
    beliefId,
    provenance: {
      ownerActorId,
      sources: [...episode.provenance.sources, ...(held.grounds ?? [])].map(
        ({ kind, id, revision: at }) => ({ kind, id, revision: at }),
      ),
      ...(held.guess !== undefined
        ? { acquisition: "inference", epistemic: "inferred" }
        : held.testimony
          ? { acquisition: "testimony", epistemic: "hearsay" }
          : { acquisition: "direct-perception", epistemic: "direct" }),
      policyVersion: policy.policyVersion,
      modelVersion: "none",
    },
    proposition: held.proposition,
    ...(held.deed === undefined ? {} : { deed: held.deed }),
    ...(held.plan === undefined ? {} : { plan: held.plan }),
    ...(held.guess === undefined ? {} : { guess: held.guess }),
    confidence: held.confidence,
    status: held.status,
    revision,
    previousRevisionId:
      last === undefined
        ? null
        : beliefRevisionId(beliefId, last.timelineId, last.payload.revision),
    episodeId: episode.episodeId,
    evidence: held.evidence,
    simulationTime: episode.simulationTime,
  };
  return {
    schemaVersion: BELIEF_REVISED_SCHEMA_VERSION,
    eventId: decodeOpaqueId(beliefRevisionId(beliefId, scope.timelineId, revision), "EventId"),
    type: "BeliefRevised",
    actorId: ownerActorId,
    simulationTime: BigInt(episode.simulationTime),
    privacyClass: COGNITIVE_PRIVACY_CLASS,
    payloadHash: `sha256:${sha256Hex(canonicalBytes(payload))}`,
    payload: payload as unknown as Readonly<Record<string, unknown>>,
  };
}

/** What one episode says about one belief of its owner: `subject` does or does not `relation`. */
export interface BeliefEvidenceInput {
  readonly relation: BeliefRelation;
  readonly subject: string;
  /** Exactly with `is-at`: the place, or whoever holds the subject. */
  readonly placeId?: string;
  readonly evidence: BeliefEvidence;
  readonly testimonyConfidence?: number;
}

/** All reports of an appointment revise the same belief, even when its status changes. */
export function planIdOf({ who, what, placeId, at }: PlanClaim): string {
  return `plan:${sha256Hex(canonicalBytes([who, what, placeId, at]))}`;
}

/** An invitation concerns the future. A cancellation may still be news after the date. */
export function planReportTimely(plan: PlanClaim, now: bigint): boolean {
  return plan.status === "planned"
    ? BigInt(plan.at) > now
    : plan.status === "cancelled" || BigInt(plan.at) <= now;
}

/** Encounter previews and the belief fold must agree about which reports add evidence. */
export function learnPlan(
  previous: { status: PlanClaim["status"]; confidence: number } | undefined,
  status: PlanClaim["status"],
  testimony: number,
  trust: number,
  speakerConfidence?: number,
) {
  const confidence = Math.floor(
    (Math.min(testimony, speakerConfidence ?? testimony) * trust) / 10000,
  );
  if (!confidence) return;
  if (!previous) return { status, confidence };
  // A later invitation cannot reopen a closed appointment.
  if (previous.status === status ? previous.confidence < confidence : previous.status === "planned")
    return { status, confidence };
  return undefined;
}

/** Whether the speaker still holds this report and can pass it on now. */
export function holdsPlan(
  belief: BeliefRevisedPayload,
  speakerId: string,
  plan: PlanClaim,
  now: bigint,
): boolean {
  return (
    belief.provenance.ownerActorId === speakerId &&
    belief.proposition.object === speakerId &&
    belief.proposition.relation === "plan" &&
    belief.plan?.status === plan.status &&
    belief.proposition.subject === planIdOf(plan) &&
    planIdOf(belief.plan) === belief.proposition.subject &&
    belief.confidence > 0 &&
    !isContradicted(belief) &&
    belief.status !== "superseded" &&
    BigInt(belief.simulationTime) <= now &&
    planReportTimely(plan, now)
  );
}

/** The belief of `ownerActorId` a claim or evidence bears on. */
export function propositionOf(
  claim: Pick<BeliefEvidenceInput, "subject" | "placeId"> & {
    readonly relation: BeliefRelation | DeedKind | "plan";
  },
  ownerActorId: string,
): BeliefProposition {
  const { relation, subject, placeId } = claim;
  if ((relation === "is-at") !== (placeId !== undefined))
    throw new RangeError("a place belongs exactly to an is-at belief");
  return { subject, relation, object: placeId ?? ownerActorId };
}

/** What an act on a belief showed about where the thing is (`belief.acted`). */
type SeenAct = Omit<BeliefActEventData["payload"], "beliefRef" | "planId">;

/**
 * What `ownerActorId`'s `direct` episode of an act on a belief shows it about where the thing is.
 * The doer learns whether the thing was there; anyone who fully saw it taken or put learns that too.
 * A refused act shows nothing new.
 */
export function whereaboutsEvidence(
  episode: EpisodeRecordedPayload,
  ownerActorId: string,
  { actorId, objectId: subject, placeId, act, outcome }: SeenAct,
): readonly BeliefEvidenceInput[] {
  if (
    episode.label !== "direct" ||
    !episode.participants.includes(actorId) ||
    !episode.participants.includes(placeId)
  )
    return [];
  const at = (place: string, evidence: BeliefEvidence): BeliefEvidenceInput => ({
    relation: "is-at",
    subject,
    placeId: place,
    evidence,
  });
  if (outcome === "taken") return [at(placeId, "contradicts"), at(actorId, "supports")];
  if (outcome === "put") return [at(actorId, "contradicts"), at(placeId, "supports")];
  if (ownerActorId !== actorId) return [];
  if (outcome === "found") return [at(placeId, "supports")];
  if (outcome === "missing") return [at(act === "put-thing" ? actorId : placeId, "contradicts")];
  return [];
}

/** The food or water holder an episode's other participant is, read after the episode's event. */
export interface EvidenceHolder {
  readonly objectId: string;
  readonly resourceKind: "food" | "water" | undefined;
  readonly quantityAfter: number;
}

/**
 * The evidence a `direct` episode of the owner consuming from a food or water holder gives: it
 * relieves hunger (food) or thirst (water), supported while the holder still holds some after the
 * meal and contradicted once it is empty. A `direct` episode of the owner arriving at a food holder
 * (`movement.completed`) that is empty contradicts that it relieves hunger: the visit failed. A
 * rainy, full-detail arrival by the owner inside the protective cover of the shelter it sought
 * supports its shelter belief. Other arrivals provide no evidence.
 */
export function episodeEvidence(
  episode: EpisodeRecordedPayload,
  ownerActorId: string,
  holder: EvidenceHolder | undefined,
  observedShelter?: string,
): BeliefEvidenceInput | undefined {
  const arrival = episode.sourceEventType === "movement.completed";
  if (
    arrival &&
    observedShelter !== undefined &&
    episode.label === "direct" &&
    episode.provenance.ownerActorId === ownerActorId &&
    episode.participants.includes(ownerActorId) &&
    episode.participants.includes(observedShelter)
  )
    return { relation: "shelters", subject: observedShelter, evidence: "supports" };
  const witnessed =
    episode.sourceEventType === "social.demonstrated" &&
    episode.provenance.ownerActorId === ownerActorId;
  if (
    episode.label !== "direct" ||
    (episode.sourceEventType !== "resource.consumed" && !arrival && !witnessed) ||
    holder === undefined ||
    holder.resourceKind === undefined ||
    holder.objectId === ownerActorId ||
    (!witnessed && !episode.participants.includes(ownerActorId)) ||
    !episode.participants.includes(holder.objectId)
  )
    return undefined;
  if (arrival)
    return holder.resourceKind === "food" && holder.quantityAfter <= 0
      ? { relation: "relieves-hunger", subject: holder.objectId, evidence: "contradicts" }
      : undefined;
  return {
    relation: holder.resourceKind === "food" ? "relieves-hunger" : "relieves-thirst",
    subject: holder.objectId,
    evidence: holder.quantityAfter > 0 ? "supports" : "contradicts",
  };
}

export function isContradicted(belief: BeliefRevisedPayload): boolean {
  return belief.status === "contradicted" || belief.evidenceStatus === "contradicted";
}

/** The episode a revision cites: its ID, time and provenance sources. */
export interface RevisingEpisode {
  readonly episodeId: string;
  readonly simulationTime: number;
  readonly provenance: { readonly sources: readonly CognitiveSource[] };
}

/**
 * One stored revision of a belief and the timeline its row was written on, which with the payload
 * gives the row's event ID (`beliefRevisionId(payload.beliefId, timelineId, payload.revision)`).
 */
export interface BeliefHistoryRevision {
  readonly timelineId: string;
  readonly payload: BeliefRevisedPayload;
}

/**
 * The next revision of the owner's belief that `evidence` bears on, with no model call, or undefined:
 * when learning is off for the owner, when `history` already cites the episode, or when the evidence
 * contradicts a belief not yet formed that no rule of the owner's could guess (`mayGuess`): one that a
 * rule could is recorded as contradicted, or the rule would conclude what the owner saw was not so.
 * `history` is this belief's latest revisions visible on the
 * fold's timeline, ascending and contiguous, each with the timeline its row was written on: from 1, or
 * only the latest ones (a store passes just the last; its caller then knows no earlier revision cites
 * the episode). A branch's history may start with revisions it inherits from its parent. Revision 1
 * links to nothing, and each later `previousRevisionId` given beside the revision before it must be
 * that revision's event ID, else the history is refused. `scope` is the world and timeline the fold
 * runs in; it scopes the belief ID and the new revision's event ID (`beliefIdOf`,
 * `beliefRevisionId`), and the new revision links to the last history revision's own event ID.
 */
export function reviseBelief(
  history: readonly BeliefHistoryRevision[],
  episode: RevisingEpisode,
  ownerActorId: string,
  evidence: BeliefEvidenceInput,
  policy: BeliefPolicy,
  scope: BeliefScope,
): CognitiveEventDraft | undefined {
  if (!learningOn(policy, ownerActorId)) return undefined;
  if (!BELIEF_RELATIONS.includes(evidence.relation))
    throw new RangeError(`unknown belief relation: ${evidence.relation}`);
  const proposition = propositionOf(evidence, ownerActorId);
  // A thing is there or it is not: one look settles it, until someone says it is back.
  const placed = evidence.relation === "is-at";
  const beliefId = beliefIdOf(scope.worldId, ownerActorId, proposition);
  checkBeliefHistory(history, beliefId);
  if (history.some(({ payload }) => payload.episodeId === episode.episodeId)) return undefined;
  const last = history.at(-1);
  const previous = last?.payload;
  const guessed = previous?.guess !== undefined;
  // All it has is that it once saw this was not so: there is no earlier confidence to build on.
  const unformed = previous?.revision === 1 && isContradicted(previous);
  let confidence: number;
  let status: BeliefStatus;
  const testimony = evidence.testimonyConfidence;
  if (testimony !== undefined) {
    if (
      !Number.isInteger(testimony) ||
      testimony < 0 ||
      testimony > 10000 ||
      evidence.evidence !== "supports"
    )
      throw new RangeError("testimony is supporting evidence in integer basis points");
    if (
      testimony === 0 ||
      (previous !== undefined &&
        previous.provenance.epistemic !== "hearsay" &&
        !guessed &&
        !unformed &&
        !(placed && isContradicted(previous))) ||
      (previous !== undefined && previous.confidence >= testimony)
    )
      return undefined;
    confidence = testimony;
    status = "active";
  } else if (evidence.evidence === "supports") {
    confidence =
      previous === undefined || guessed || unformed
        ? policy.initialConfidence
        : Math.min(10000, previous.confidence + policy.reinforcement);
    if (placed) confidence = Math.max(confidence, policy.initialConfidence);
    status = "active";
  } else if (placed || guessed || previous === undefined || unformed) {
    // What it sees also ends a guess at once, whatever the guess is about.
    const known = previous !== undefined && isContradicted(previous);
    if (previous === undefined || known) {
      // Another look says more only of a place: a deed done since the last look can bring a thing back.
      if ((known && !placed) || !mayGuess(policy, ownerActorId, proposition)) return undefined;
    }
    confidence = 0;
    status = "contradicted";
  } else {
    confidence = Math.max(0, previous.confidence - policy.weakening);
    status = confidence < policy.contradictedBelow ? "contradicted" : "weakened";
  }
  return beliefRevisionDraft(
    last,
    episode,
    ownerActorId,
    {
      proposition,
      confidence,
      status,
      evidence: evidence.evidence,
      testimony: testimony !== undefined,
    },
    policy,
    scope,
  );
}

/**
 * The actor's learned decision input: the latest revision of each of its beliefs that is `active`
 * or `weakened`, as a belief entry on the belief's subject, and each of its `direct` episodes as a
 * memory entry per other participant. An episode with several other participants gives one entry
 * each, its ref suffixed `#<participantId>` to keep refs unique. At most `MAX_SCRIPTED_ENTRIES` (64)
 * are kept, the highest value and then the ref, which is the decision's own bound (score.ts), so
 * the record does not grow with the actor's episodes. `BeliefRevised` is read at its one version.
 *
 * When the world's policy learns (`policy.learning`, whether or not the actor opted out), the record
 * also carries the policy's `assumedFreshness` and, in `contradicted`, each belief whose latest
 * revision is `contradicted`, as a belief entry like those above, bounded and sorted the same way;
 * an opted-out actor's is empty. When learning is off, the record has neither member.
 *
 * An `is-at` belief still held is never an entry of either list: it goes to `whereabouts`, bounded
 * and sorted the same way, unless the actor learned it before the thing was, as it believes, taken or
 * broken (`takenThings`), though it has met the thing since.
 *
 * `beliefs` must be the revisions visible on one timeline: its own and those it inherits. A belief
 * ID is the same on every timeline of a world and a payload carries no timeline, so two revisions
 * of one belief with the same number mean rows of two timelines were mixed, and are refused.
 */
export function learnedCognition(
  actorId: string,
  beliefs: readonly BeliefRevisedPayload[],
  episodes: readonly EpisodeRecordedPayload[],
  policy: BeliefPolicy,
): LearnedCognition {
  const entries = new Map<string, LearnedEntry>();
  const contradicted: LearnedEntry[] = [];
  const whereabouts: LearnedWhereabouts[] = [];
  if (learningOn(policy, actorId)) {
    const latest = new Map<string, BeliefRevisedPayload>();
    for (const belief of beliefs) {
      if (belief.provenance.ownerActorId !== actorId) continue;
      const seen = latest.get(belief.beliefId);
      if (seen !== undefined && seen.revision === belief.revision)
        throw new RangeError(
          `two revisions ${belief.revision} of ${belief.beliefId}: beliefs must be one timeline's`,
        );
      if (seen === undefined || seen.revision < belief.revision)
        latest.set(belief.beliefId, belief);
    }
    const taken = takenThings([...latest.values()], policy.contradictedBelow);
    for (const [thingId, { belief, met }] of taken) {
      if (met) continue;
      contradicted.push(
        entry(
          `${LEARNED_REF_PREFIX}${belief.beliefId}@${belief.revision}`,
          "belief",
          actorId,
          thingId,
          sureOfThing(belief),
          belief.simulationTime,
        ),
      );
    }
    for (const belief of latest.values()) {
      if (belief.deed !== undefined || belief.plan !== undefined) continue;
      const lost = taken.get(belief.proposition.subject);
      const placed = belief.proposition.relation === "is-at";
      if (lost !== undefined && !(placed ? learnedSince(belief, lost.belief) : lost.met)) continue;
      const ref = `${LEARNED_REF_PREFIX}${belief.beliefId}@${belief.revision}`;
      if (placed) {
        if (!isContradicted(belief) && belief.status !== "superseded")
          whereabouts.push({
            ref,
            actorId: actorId as ObjectId,
            thingId: belief.proposition.subject as ObjectId,
            placeId: belief.proposition.object as ObjectId,
            value: belief.confidence,
            effectiveAt: BigInt(belief.simulationTime) as SimTimeMs,
            seen: belief.provenance.epistemic === "direct",
          });
        continue;
      }
      const made = entry(
        ref,
        "belief",
        actorId,
        belief.proposition.subject,
        belief.confidence,
        belief.simulationTime,
      );
      if (isContradicted(belief)) contradicted.push(made);
      else if (
        belief.status === "active" ||
        belief.status === "weakened" ||
        belief.status === "consolidated"
      )
        entries.set(ref, made);
    }
    for (const episode of episodes) {
      if (episode.label !== "direct" || episode.provenance.ownerActorId !== actorId) continue;
      const others = episode.participants.filter((id) => id !== actorId);
      for (const participant of others) {
        const ref = `${LEARNED_REF_PREFIX}${episode.episodeId}${others.length > 1 ? `#${participant}` : ""}`;
        entries.set(
          ref,
          entry(
            ref,
            "memory",
            actorId,
            participant,
            policy.episodeMemoryValue,
            episode.simulationTime,
          ),
        );
      }
    }
  }
  const cognition: LearnedCognition = {
    schemaVersion: 1,
    source: "learned",
    entries: topEntries([...entries.values()]),
    ...(policy.learning
      ? { assumedFreshness: policy.assumedFreshness, contradicted: topEntries(contradicted) }
      : {}),
    ...(whereabouts.length === 0 ? {} : { whereabouts: topEntries(whereabouts) }),
  };
  validateLearnedCognition(cognition);
  return cognition;
}

/** How sure a deed's holder is that it was done to that thing. */
const sureOfThing = ({ confidence, deed }: BeliefRevisedPayload): number =>
  Math.min(confidence, deed?.details?.thingId?.confidence ?? confidence);

/** Whether `next` was done after `other`: by the clock, then by the order the world did them in. */
function doneAfter(next: BeliefRevisedPayload, other: BeliefRevisedPayload): boolean {
  const order = ({ deed, proposition }: BeliefRevisedPayload) =>
    [deed!.at, deed!.atRevision ?? -1, deed!.since, proposition.subject] as const;
  const [left, right] = [order(next), order(other)];
  const at = left.findIndex((value, index) => value !== right[index]);
  return at >= 0 && left[at]! > right[at]!;
}

/**
 * When and how the holder last learned what a belief rests on, from its revisions, oldest first.
 * Consolidation learns nothing new; undefined when it made them all and kept no word of it.
 */
export function lastEvidenceOf(
  revisions: readonly BeliefRevisedPayload[],
): BeliefLastEvidence | undefined {
  const last = revisions.findLast(
    ({ lastEvidence, provenance }) =>
      lastEvidence !== undefined || provenance.acquisition !== "consolidation",
  );
  if (last === undefined || last.lastEvidence !== undefined) return last?.lastEvidence;
  const { simulationTime, provenance } = last;
  const revision = provenance.sources.find(({ kind }) => kind === "event")?.revision ?? 0;
  return { simulationTime, revision, epistemic: provenance.epistemic };
}

const WHEREABOUTS_DEEDS: readonly string[] = ["took", "broke", "returned"];

/** The last deed that moved or ended each whole thing, of those the holder believes. */
function lastDeeds(
  held: readonly BeliefRevisedPayload[],
  floor: number,
): Map<string, BeliefRevisedPayload> {
  const latest = new Map<string, BeliefRevisedPayload>();
  for (const belief of held) {
    const { deed, proposition } = belief;
    if (deed?.thingId === undefined || deed.part || sureOfThing(belief) < floor) continue;
    if (belief.status === "contradicted" || belief.evidenceStatus === "contradicted") continue;
    if (!WHEREABOUTS_DEEDS.includes(proposition.relation)) continue;
    const other = latest.get(deed.thingId);
    if (other === undefined || doneAfter(belief, other)) latest.set(deed.thingId, belief);
  }
  return latest;
}

/**
 * The beliefs of `latest`, one holder's latest revisions, that it goes by now: neither contradicted
 * nor given up, nor overtaken by a later deed. Of the deeds done to a thing only the last counts.
 */
export function believedNow(
  latest: readonly BeliefRevisedPayload[],
  policy: BeliefPolicy,
): readonly BeliefRevisedPayload[] {
  const deeds = lastDeeds(latest, policy.contradictedBelow);
  const taken = takenThings(latest, policy.contradictedBelow);
  return latest.filter((belief) => {
    const { deed, proposition, status } = belief;
    if (isContradicted(belief) || status === "superseded") return false;
    if (deed !== undefined)
      return (
        deed.thingId === undefined ||
        deed.part === true ||
        !WHEREABOUTS_DEEDS.includes(proposition.relation) ||
        deeds.get(deed.thingId) === belief
      );
    const lost = taken.get(proposition.subject);
    return (
      lost === undefined ||
      (proposition.relation === "is-at" ? learnedSince(belief, lost.belief) : lost.met)
    );
  });
}

/**
 * The things the holder believes someone took whole or broke, and did not bring back since, each
 * with the belief that says so. Where it knew the thing to be no longer holds, nor does what it was
 * good for, until the holder has met it since (`met`).
 */
function takenThings(
  held: readonly BeliefRevisedPayload[],
  floor: number,
): ReadonlyMap<string, { readonly belief: BeliefRevisedPayload; readonly met: boolean }> {
  const latest = lastDeeds(held, floor);
  for (const [thingId, { proposition }] of latest)
    if (proposition.relation === "returned") latest.delete(thingId);
  // Meeting the thing after the deed says more than the deed does; being told of it does not.
  const met = new Set<string>();
  for (const belief of held) {
    const { deed, proposition } = belief;
    const taking = deed === undefined ? latest.get(proposition.subject) : undefined;
    // To look for it and find it missing is not to meet it.
    if (taking === undefined || (proposition.relation === "is-at" && isContradicted(belief)))
      continue;
    const learned = lastEvidenceOf([belief]);
    if (learned?.epistemic !== "direct") continue;
    if (learned.simulationTime > taking.deed!.at) met.add(proposition.subject);
  }
  return new Map(
    [...latest].map(([thingId, belief]) => [thingId, { belief, met: met.has(thingId) }]),
  );
}

/**
 * Whether its holder learned where a thing is no earlier than `deed` took it away: by that very act,
 * or since.
 */
export function learnedSince(
  belief: BeliefRevisedPayload,
  { deed }: BeliefRevisedPayload,
): boolean {
  const learned = lastEvidenceOf([belief]);
  if (learned === undefined) return false;
  if (learned.simulationTime !== deed!.at) return learned.simulationTime > deed!.at;
  return learned.revision >= (deed!.atRevision ?? 0);
}

function byRef(left: { readonly ref: string }, right: { readonly ref: string }): number {
  return left.ref < right.ref ? -1 : left.ref > right.ref ? 1 : 0;
}

// A decision keeps at most MAX_SCRIPTED_ENTRIES, highest value then ref (score.ts), so the
// record keeps the same top entries: no decision can read past them, and the record stays bounded.
function topEntries<T extends { readonly ref: string; readonly value: number }>(entries: T[]): T[] {
  return entries
    .sort((left, right) =>
      left.value !== right.value ? right.value - left.value : byRef(left, right),
    )
    .slice(0, MAX_SCRIPTED_ENTRIES)
    .sort(byRef);
}

function entry(
  ref: string,
  kind: LearnedEntry["kind"],
  actorId: string,
  targetObjectId: string,
  value: number,
  simulationTime: number,
): LearnedEntry {
  return {
    ref,
    kind,
    actorId: actorId as ObjectId,
    targetObjectId: targetObjectId as ObjectId,
    value,
    effectiveAt: BigInt(simulationTime) as SimTimeMs,
  };
}
