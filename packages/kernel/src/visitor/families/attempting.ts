import {
  decodeOpaqueId,
  type EventId,
  type ObjectId,
  type SpaceId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import {
  applyLifecycleDeath,
  type LifecyclePolicy,
  lifecycleForKind,
  lostWith,
  type WorldState,
} from "@clockgrove/domain";
import { usableCondition } from "../ash.js";
import {
  replayVisitorUse,
  type VisitorUseTransition,
  visitorUseDenial,
  visitorUseLimit,
} from "../effects.js";
import type { VisitorFamily } from "../family.js";
import type { VisitorSenses } from "../knowledge.js";
import type { VisitorMap } from "../map.js";
import type { MobilityState } from "../possessions.js";
import { visitorConditionDenial, visitorDiscoveryCandidates } from "../reach.js";
import { nameReading, visitorConditionsOf, visitorHandle, visitorItemById } from "../things.js";

type Effect = Pick<VisitorUseTransition, "condition" | "lost">;

export type RefereeTransition = Omit<VisitorUseTransition, "use" | keyof Effect> &
  Effect & { readonly killed?: true };

type RecordedTransition = Pick<
  RefereeTransition,
  "spaceId" | "targetId" | "condition" | "lost" | "killed"
>;

export function replayVisitorRefereeStrike(
  state: WorldState,
  transition: RecordedTransition,
): WorldState {
  // The use reducer applies a recorded condition without computing strike damage.
  const next = replayVisitorUse(state, transition);
  if (!transition.killed) return next;
  const wellbeing = next.wellbeing;
  if (!wellbeing?.entries.some((e) => e.objectId === transition.targetId))
    throw new Error("Missing wellbeing for recorded referee death.");
  return {
    ...next,
    wellbeing: {
      entries: wellbeing.entries.map((entry) =>
        entry.objectId === transition.targetId
          ? { ...entry, health: 0, healthRemainder: 0n }
          : entry,
      ),
    },
  };
}

/** The death a referee's killing blow journals: the last of a group that acts dies with it. */
export function refereeDeath({ entities }: WorldState, objectId: ObjectId) {
  const lost = lostWith(entities.find((entity) => entity.objectId === objectId)!);
  return { objectId, cause: "health", health: 0, ...(lost && { lost }) } as const;
}

export function replayVisitorReferee(
  state: WorldState,
  transition: RecordedTransition,
): WorldState {
  const next = replayVisitorRefereeStrike(state, transition);
  return transition.killed
    ? applyLifecycleDeath(next, refereeDeath(next, transition.targetId))
    : next;
}

function proposedGrade(proposal: unknown) {
  if (
    !proposal ||
    typeof proposal !== "object" ||
    Array.isArray(proposal) ||
    !("kind" in proposal) ||
    proposal.kind !== "mark" ||
    !("grade" in proposal) ||
    !Object.hasOwn(proposal, "kind") ||
    !Object.hasOwn(proposal, "grade") ||
    Object.keys(proposal).length !== 2
  )
    return;
  const { grade } = proposal;
  if (grade === 1 || grade === 2 || grade === 3) return grade;
  return undefined;
}

interface Visitor {
  readonly personaId: WorldPersonaId;
  readonly spaceId: SpaceId | null;
  readonly senses: VisitorSenses;
}

type Pair = { readonly toolId: ObjectId; readonly targetId: ObjectId };
type Strike = Extract<ReturnType<typeof visitorUseLimit>, { ok: true }>;

function unchangedStrike(state: WorldState, reason: string, code?: string) {
  return { changed: false, state, reason, ...(code && { code }) } as const;
}

function ruleStrike(
  policy: VisitorMap,
  current: MobilityState,
  visitor: Visitor,
  limit: Strike,
  proposal: unknown,
  lifecycle?: LifecyclePolicy,
) {
  const unchanged = (reason: string, code?: "state-condition") =>
    unchangedStrike(current.state, reason, code);
  const destructive =
    proposal &&
    typeof proposal === "object" &&
    !Array.isArray(proposal) &&
    "kind" in proposal &&
    Object.hasOwn(proposal, "kind") &&
    Object.keys(proposal).length === 1 &&
    (proposal.kind === "destroy" || proposal.kind === "kill")
      ? proposal.kind
      : undefined;
  const mark = destructive ? 3 : proposedGrade(proposal);
  if (!mark) return unchanged("That action has no supported effect here.");
  const { toolId, targetId } = limit.transition;
  const target = current.state.entities.find((e) => e.objectId === targetId);
  const previous = usableCondition(current.state, target);
  if (destructive === "destroy" && (!limit.transition.condition?.broken || target?.actor))
    return unchanged("The tool cannot break this object.");
  // A blow at a group takes some of it; only one alone is killed.
  if (destructive === "kill" && limit.transition.lost) return unchanged("They are too many.");
  if (destructive === "kill") {
    const rule = visitorItemById(policy, targetId);
    if (
      !(rule?.irreversible || rule?.irreversibleUses?.includes("strike")) ||
      !target?.actor ||
      !lifecycle ||
      !lifecycleForKind(lifecycle, target.archetypeId) ||
      (target.lifecycle !== undefined && target.lifecycle.status !== "active") ||
      target.movement?.status === "active" ||
      current.state.surfaces?.carried.some((row) => row.objectId === targetId) ||
      !current.state.lifecycle?.entries.some((e) => e.objectId === targetId && e.death === null) ||
      !current.state.wellbeing?.entries.some((e) => e.objectId === targetId)
    )
      return unchanged("This strike cannot end the target's life.");
  }
  if (!destructive && !limit.transition.lost && mark <= (previous?.mark ?? 0))
    return unchanged("The existing mark is at least that strong.");
  if (mark > (limit.grade ?? 0)) return unchanged("The tool cannot leave a mark that strong.");
  if (!destructive && mark === 3 && limit.transition.condition?.broken)
    return unchanged("A mark that deep would break the target.");
  // A deeper wound is an open one again.
  const { bound: _bound, ...kept } = previous ?? {};
  const transition: RefereeTransition = {
    personaId: visitor.personaId,
    spaceId: limit.transition.spaceId,
    toolId,
    targetId,
    ...(destructive === "kill" && { killed: true }),
    ...(limit.transition.lost
      ? { lost: limit.transition.lost }
      : {
          condition: {
            ...kept,
            mark,
            ...(destructive === "destroy" && { broken: true, ...(previous && { was: previous }) }),
          },
        }),
  };
  const denial = visitorUseDenial(policy, current.state, visitor.senses, previous, {
    ...transition,
    use: "strike",
  } as VisitorUseTransition);
  if (denial) return unchanged(denial.reason, denial.code);
  return { changed: true, transition } as const;
}

export function decideVisitorReferee(
  policy: VisitorMap,
  current: MobilityState,
  visitor: Visitor,
  pair: Pair,
  eventId: EventId,
  proposal: unknown,
  lifecycle?: LifecyclePolicy,
) {
  const limit = visitorUseLimit(policy, current, visitor, { ...pair, use: "strike" });
  if (!limit.ok) return unchangedStrike(current.state, limit.reason, limit.code);
  const result = ruleStrike(policy, current, visitor, limit, proposal, lifecycle);
  if (!result.changed) return result;
  const { condition } = result.transition;
  const transition: RefereeTransition = {
    ...result.transition,
    ...(condition && { condition: { ...condition, damageEventId: eventId } }),
  } as RefereeTransition;
  return {
    changed: true,
    transition,
    state: replayVisitorReferee(current.state, transition),
  } as const;
}

const strikes = [
  { kind: "mark", grade: 1 },
  { kind: "mark", grade: 2 },
  { kind: "mark", grade: 3 },
  { kind: "destroy" },
  { kind: "kill" },
] as const;

export function visitorRefereeChoices(
  policy: VisitorMap,
  current: MobilityState,
  visitor: Visitor,
  pair: Pair,
  lifecycle?: LifecyclePolicy,
) {
  const limit = visitorUseLimit(policy, current, visitor, { ...pair, use: "strike" });
  if (!limit.ok) return limit;
  const { spaceId } = limit.transition;
  const conditions = conditionsFor(policy, pair.targetId, "target");
  const offers: RefereeOffer[] = strikes.filter(
    (proposal) => ruleStrike(policy, current, visitor, limit, proposal, lifecycle).changed,
  );
  discover(policy, current, visitor, spaceId, conditions, offers);
  return { ok: true, spaceId, conditions, offers } as const;
}

type RefereeOffer = (typeof strikes)[number] | { kind: "found"; thing: string };

function conditionsFor(policy: VisitorMap, id: string, thing: string) {
  return visitorConditionsOf(policy, id).map(({ entityId: _id, ...facts }) => ({
    thing,
    ...facts,
  }));
}

function discover(
  policy: VisitorMap,
  current: MobilityState,
  visitor: Visitor,
  spaceId: SpaceId,
  conditions: ReturnType<typeof conditionsFor>,
  offers: RefereeOffer[],
) {
  for (const { thing, rule } of visitorDiscoveryCandidates(policy, current, {
    ...visitor,
    spaceId,
  }) ?? []) {
    if (!rule) continue;
    conditions.push(...conditionsFor(policy, rule.entityId, thing));
    if (!visitorConditionDenial(policy, current.state, spaceId, visitor.senses, rule, "referee"))
      offers.push({ kind: "found", thing });
  }
}

/** The referee menu without a tool and target: what the visitor could discover where they stand. */
export function visitorRefereeDiscoveryChoices(
  policy: VisitorMap,
  current: MobilityState,
  visitor: Visitor,
) {
  const conditions: ReturnType<typeof conditionsFor> = [];
  const offers: RefereeOffer[] = [];
  if (visitor.spaceId) discover(policy, current, visitor, visitor.spaceId, conditions, offers);
  return { conditions, offers } as const;
}

export function decideVisitorRefereeFound(
  policy: VisitorMap,
  current: MobilityState,
  visitor: Visitor,
  proposal: unknown,
) {
  if (
    !proposal ||
    typeof proposal !== "object" ||
    !("kind" in proposal) ||
    proposal.kind !== "found"
  )
    return;
  const invalid = {
    changed: false,
    code: "no-effect",
    reason: "That action has no supported effect here.",
  } as const;
  const { spaceId, senses } = visitor;
  if (
    !spaceId ||
    Array.isArray(proposal) ||
    !("thing" in proposal) ||
    !Object.hasOwn(proposal, "kind") ||
    !Object.hasOwn(proposal, "thing") ||
    Object.keys(proposal).length !== 2
  )
    return invalid;
  const candidate = visitorDiscoveryCandidates(policy, current, { ...visitor, spaceId })?.find(
    ({ thing }) => thing === proposal.thing,
  );
  if (!candidate?.rule) return invalid;
  const denial = visitorConditionDenial(
    policy,
    current.state,
    spaceId,
    senses,
    candidate.rule,
    "referee",
  );
  if (denial) return { changed: false, code: denial.code, reason: denial.reason } as const;
  const found = {
    id: decodeOpaqueId(visitorHandle(policy, candidate.item), "ObjectId"),
    name: candidate.item.name,
    ...nameReading(candidate.item),
  };
  return { changed: true, fact: candidate.fact, found } as const;
}

declare module "../family.js" {
  interface VisitorFamilies {
    attempting: true;
  }
}

export const attemptingFamily: VisitorFamily<"attempting"> = {
  id: "attempting",
  lengths: { referee: 60_000 },
};
