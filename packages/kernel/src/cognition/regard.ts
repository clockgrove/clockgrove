// package-export: *

import {
  type BeliefRevisedPayload,
  type BelievedDeed,
  type DeedHeight,
  type DeedKind,
  type DeedPolicy,
  type DeedRegard,
  isDeedKind,
  RELATIONSHIP_TYPES,
  type RelationshipRevisedPayload,
  type RelationshipType,
} from "@clockgrove/contracts";
import { type RelationshipPolicy, relationshipsOn, startingTrust } from "./relationships.js";

/** How a character meets someone: with an open mind, a question, a refusal, or not at all. */
export type RegardResponse = "welcome" | "question" | "refuse" | "avoid";

/** What one character makes of one person at one time, worked out from what it believes. */
export interface Regard extends Readonly<Record<RelationshipType, number>> {
  /** How far what they did has lowered its trust in them. */
  readonly distrust: number;
  readonly response: RegardResponse;
  /** The deeds it still holds against them, the weightiest first. */
  readonly wrongs: readonly BeliefRevisedPayload[];
  /** The deeds it still holds in their favour, the weightiest first. */
  readonly kindnesses: readonly BeliefRevisedPayload[];
}

export interface RegardInput {
  readonly holderId: string;
  readonly personId: string;
  /** The simulation time it is asked at. */
  readonly at: number;
  /** The latest revision of each belief; other holders' are passed over. */
  readonly beliefs: Iterable<BeliefRevisedPayload>;
  /** The latest revision of each relationship; other pairs' are passed over. */
  readonly relationships: Iterable<RelationshipRevisedPayload>;
  readonly deeds: DeedPolicy;
  readonly policy: RelationshipPolicy;
}

const QUESTIONS: Record<DeedKind, string> = {
  took: "Was it you who took something?",
  broke: "Was it you who broke something?",
  forced: "Did you force something open?",
  shoved: "Were you the one who pushed someone?",
  gave: "Were you the one who gave something away?",
  promised: "Did you promise a delivery?",
  released: "Did you forgive a delivery?",
  kept: "Did you keep your promise?",
  defaulted: "Did you break your promise?",
  returned: "Were you the one who brought something back?",
};

/** What a character says to someone it holds a wrong against: it turns them away, or asks. */
export interface DeedAnswer {
  readonly kind: "refuse" | "question";
  readonly line: string;
}

interface Appearance {
  readonly recognized: boolean;
  readonly height: DeedHeight | undefined;
}

export const deedReply = (input: RegardInput, appearance: Appearance): string | undefined =>
  deedAnswer(input, appearance)?.line;

/** A matching build can prompt a question, never a change in regard or a claim of identity. */
export function deedAnswer(input: RegardInput, appearance: Appearance): DeedAnswer | undefined {
  const { holderId, deeds, policy, at } = input;
  if (!relationshipsOn(policy, holderId)) return;
  const beliefs = Array.from(input.beliefs).filter((b) => holdsDeed(b, holderId));
  if (appearance.recognized) {
    const regard = regardFor({ ...input, beliefs });
    if (regard.distrust >= deeds.responses.refuseAtDistrust)
      return {
        kind: "refuse",
        line: deeds.lines?.refuse ?? "No. I don't trust you enough to do that.",
      };
    if (regard.response === "avoid") return { kind: "refuse", line: "No. I'm afraid of you." };
    const wrong = regard.wrongs[0]?.proposition.relation;
    if (regard.response === "question" && wrong && isDeedKind(wrong))
      return { kind: "question", line: deeds.lines?.question ?? QUESTIONS[wrong] };
  }
  if (!appearance.height) return;
  for (const {
    deed,
    proposition: { relation },
    confidence,
  } of beliefs) {
    const doer = deed?.doer;
    if (
      deed?.allowed ||
      !doer ||
      doer.personId !== undefined ||
      doer.height !== appearance.height ||
      !isDeedKind(relation)
    )
      continue;
    const rule = deeds.regard[relation];
    const harm = Math.max(-rule.trust, rule.fear);
    if (
      weightOf(harm, Math.min(confidence, doer.confidence), at - doer.since, rule.fadesOverMs) > 0
    )
      return { kind: "question", line: deeds.lines?.question ?? QUESTIONS[relation] };
  }
  return undefined;
}

interface Weighed {
  readonly belief: BeliefRevisedPayload;
  readonly weight: number;
}

const ranked = (weighed: Weighed[]): BeliefRevisedPayload[] =>
  weighed
    .sort(
      (left, right) =>
        right.weight - left.weight || (left.belief.beliefId < right.belief.beliefId ? -1 : 1),
    )
    .map(({ belief }) => belief);

/** An edge's magnitude at `at`, with each decay due since its last revision. */
export function relationshipMagnitude(
  edge: RelationshipRevisedPayload,
  at: number,
  policy: RelationshipPolicy,
): number {
  if (edge.cause === "owner-death") return edge.magnitude;
  const steps = Math.floor((at - edge.simulationTime) / policy.decayIntervalMs);
  return Math.max(0, edge.magnitude - Math.max(0, steps) * policy.types[edge.type].decay);
}

/** What is left of a deed's weight, by how sure its holder is and how long it has known. */
function weightOf(weight: number, sure: number, held: number, fades: DeedRegard["fadesOverMs"]) {
  const left = fades === null ? 1n : BigInt(Math.max(0, fades - Math.max(0, held)));
  return Number(
    (BigInt(weight) * BigInt(sure) * left) / (10_000n * (fades === null ? 1n : BigInt(fades))),
  );
}

type DeedTime = Pick<BelievedDeed, "at" | "atRevision">;

/** An absent revision cannot establish the order of two deeds in the same instant. */
export function follows(later: DeedTime, earlier: DeedTime): boolean {
  if (later.at !== earlier.at) return later.at > earlier.at;
  return (
    later.atRevision !== undefined &&
    earlier.atRevision !== undefined &&
    later.atRevision > earlier.atRevision
  );
}

/** Only the holder's own current evidence can support an encounter. */
export function holdsDeed(belief: BeliefRevisedPayload, holderId: string): boolean {
  return (
    belief.provenance.ownerActorId === holderId &&
    belief.proposition.object === holderId &&
    belief.deed !== undefined &&
    belief.confidence > 0 &&
    belief.status !== "contradicted" &&
    belief.status !== "superseded" &&
    belief.evidenceStatus !== "contradicted"
  );
}

function afterForgiveness(input: RegardInput): BeliefRevisedPayload[] {
  const held = Array.from(input.beliefs).filter(
    (b) =>
      holdsDeed(b, input.holderId) &&
      b.deed?.doer?.personId === input.personId &&
      b.deed.doer.confidence > 0,
  );
  let latest: BelievedDeed | undefined;
  for (const {
    deed,
    proposition: { relation },
  } of held) {
    if (!deed || deed.allowed || !isDeedKind(relation)) continue;
    const rule = input.deeds.regard[relation];
    if (rule.trust <= 0 || rule.fear > 0) continue;
    if (
      !latest ||
      follows(deed, latest) ||
      (deed.at === latest.at && latest.atRevision === undefined)
    )
      latest = deed;
  }
  if (!latest) return held;
  const kindness = latest;
  return held.filter(({ deed, proposition: { relation } }) => {
    if (!deed || !isDeedKind(relation)) return false;
    const rule = input.deeds.regard[relation];
    return (rule.trust >= 0 && rule.fear <= 0) || !follows(kindness, deed);
  });
}

/**
 * What `holderId` makes of `personId` at a time: its relationship then, moved by each deed it
 * believes that person did. Nothing here is stored. A deed weighs what the world's policy gives its
 * kind, scaled by certainty except for authored kindnesses, and fades by world time
 * from when the holder came to believe it of them. So a correction, or the time, changes regard with
 * no record to put right. A holder whose policy keeps no relationships regards everyone alike.
 */
export function regardFor(input: RegardInput): Regard {
  const { holderId, personId, at, deeds, policy } = input;
  const regard = {
    trust: startingTrust(policy, holderId, personId),
    affection: 0,
    familiarity: 0,
    fear: 0,
  };
  const wrongs: Weighed[] = [];
  const kindnesses: Weighed[] = [];
  let distrust = 0;
  if (!relationshipsOn(policy, holderId))
    return { ...regard, distrust: 0, response: "welcome", wrongs: [], kindnesses: [] };
  for (const edge of input.relationships)
    if (edge.fromActorId === holderId && edge.toActorId === personId)
      regard[edge.type] = relationshipMagnitude(edge, at, policy);
  const beliefs = deeds.encounters?.includes("forgive") ? afterForgiveness(input) : input.beliefs;
  for (const belief of beliefs) {
    const { proposition, deed, confidence } = belief;
    const doer = deed?.doer;
    if (
      doer?.personId !== personId ||
      // What its owner let them do is no wrong.
      deed?.allowed ||
      proposition.object !== holderId ||
      !isDeedKind(proposition.relation) ||
      belief.status === "contradicted" ||
      belief.evidenceStatus === "contradicted"
    )
      continue;
    const rule = deeds.regard[proposition.relation];
    const wrong = rule.trust < 0 || rule.fear > 0;
    const certainty = Math.min(confidence, doer.confidence);
    if (certainty === 0) continue;
    // A stronger account revises the same belief without restarting the doer's clock.
    const sure = rule.authored && !wrong ? 10_000 : certainty;
    let weight = 0;
    for (const type of RELATIONSHIP_TYPES) {
      const moved = weightOf(rule[type], sure, at - doer.since, rule.fadesOverMs);
      regard[type] += moved;
      if (type === "trust") distrust -= moved;
      weight += Math.abs(moved);
    }
    if (weight > 0) (wrong ? wrongs : kindnesses).push({ belief, weight });
  }
  for (const type of RELATIONSHIP_TYPES)
    regard[type] = Math.min(policy.types[type].cap, Math.max(0, regard[type]));
  distrust = Math.min(10000, Math.max(0, distrust));
  const { questionAtDistrust, refuseAtDistrust, avoidAtFear } = deeds.responses;
  // Only what it believes they did turns it against someone: a stranger is met with an open mind.
  const response: RegardResponse =
    wrongs.length === 0
      ? "welcome"
      : regard.fear >= avoidAtFear
        ? "avoid"
        : distrust >= refuseAtDistrust
          ? "refuse"
          : distrust >= questionAtDistrust
            ? "question"
            : "welcome";
  return { ...regard, distrust, response, wrongs: ranked(wrongs), kindnesses: ranked(kindnesses) };
}
