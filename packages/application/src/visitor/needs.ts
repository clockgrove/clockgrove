import {
  borneBy,
  type Holder,
  handsOnWays,
  type OpenGame,
  personaHolder,
  sameHolder,
  samePerson,
  sameTestedAct,
  type TestedAct,
  type TryResult,
  type VisitorAmountFact,
  type VisitorIdentity,
} from "@clockgrove/domain";
import { actingHolder, characterSeat, knownTo, piecesAsked, visitorsOf } from "@clockgrove/kernel";
import { refused, type VisitorAct } from "./act.js";
import { characterHands } from "./bodies.js";
import {
  VISITOR_COMMONS,
  VISITOR_SENSE,
  VISITOR_SPEECH,
  VISITOR_TRANSITION,
  VISITOR_USE,
} from "./events.js";
import type { JudgedAct } from "./family.js";

/** The act as a pack's tests name one, by the world's own ids. */
export function doneBy({ type, payload, record }: JudgedAct): TestedAct | undefined {
  const facts = payload as Readonly<Record<string, string>> | null;
  const did = record.settlement?.action;
  if (type === VISITOR_TRANSITION) {
    // Joint moves have only a settlement, cross-place departures only a witnessed move.
    if (did?.kind === "move") return { kind: "moved", spaceId: did.transition.spaceId };
    if (facts?.kind === "moved") return { kind: "moved", spaceId: facts.spaceId! };
  }
  if (type === VISITOR_USE) return { kind: "use", use: facts!.use!, targetId: facts!.targetId! };
  // To listen or touch is recorded as the gesture others see; no other act tried is speech.
  if ((type === VISITOR_SENSE || type === VISITOR_SPEECH) && did)
    return { kind: "sensed", sense: did.kind };
  const moved = record.movement?.payload.action;
  // What a character takes when asked is recorded as given to it.
  if (moved?.kind === "give" && moved.recipient.kind === "character") {
    const { asked } = record.movement!.payload;
    return asked === moved.recipient.objectId
      ? { kind: "pickup", objectId: moved.objectId }
      : undefined;
  }
  if (moved?.kind === "pickup" || moved?.kind === "drop")
    return { kind: moved.kind, objectId: moved.objectId };
  if (moved?.kind === "placeInContainer" || moved?.kind === "removeFromContainer")
    return {
      kind: moved.kind === "placeInContainer" ? "put" : "take",
      objectId: moved.objectId,
      containerId: moved.containerId,
    };
  return undefined;
}

interface Part {
  readonly done: TestedAct;
  /** Who did it, when that is not the one whose command it is. */
  readonly by?: readonly Holder[];
}

/** Every act a requirement can cover in one command, by whoever must meet it. */
function partsOf(judged: JudgedAct): Part[] {
  const { type, payload, record } = judged;
  const parts: Part[] = [];
  const add = (done: TestedAct, by?: readonly Holder[]) => parts.push({ done, ...(by && { by }) });
  const single = doneBy(judged);
  if (single) add(single);
  for (const event of record.lifecycle ?? []) {
    if (event.type !== "lift.raised" && event.type !== "lift.set-down") continue;
    const { objectId } = event.payload;
    if (event.type === "lift.raised") add({ kind: "pickup", objectId }, event.payload.bearers);
    else add({ kind: "drop", objectId }, [event.payload.by]);
  }
  const consume = (targetId: string) => add({ kind: "use", use: "consume", targetId });
  if (type === "visitor.care") {
    const { action } = payload as { action: { kind: string; objectId: string } };
    if (action.kind === "eat" || action.kind === "drink") consume(action.objectId);
  }
  if (type === VISITOR_COMMONS) {
    const { fact } = (payload ?? {}) as { fact?: Partial<VisitorAmountFact> };
    for (const change of fact?.changes ?? []) {
      if (change.type === "amount.made")
        for (const { objectId } of change.payload.used) {
          add({ kind: "pickup", objectId });
          consume(objectId);
        }
      else if (change.type === "amount.divided" || change.type === "amount.joined")
        add({ kind: "pickup", objectId: change.payload.fromObjectId });
    }
  }
  return parts;
}

/** The first requirement of a game that whoever did any part of an act does not meet. */
export function missingForAct(act: VisitorAct, judged: JudgedAct) {
  const here = act.locked.visitorAnchor ?? act.spaceId;
  for (const part of partsOf(judged)) {
    const { done } = part;
    // Both a local lift and a party departure start with the same bearers.
    const by =
      done.kind === "moved" && !judged.record.beforeDeparture
        ? borneBy(act.state, actingHolder(act), here)?.bearers
        : part.by;
    if (!by) {
      const denial = missingRequirement(act, done);
      if (denial) return denial;
      continue;
    }
    const current = { ...act.current, possessions: visitorsOf(act.state).held() };
    for (const holder of by) {
      if (holder.kind !== "character") continue;
      const seat = characterSeat(holder.objectId) as VisitorIdentity;
      const hands = characterHands(act.state, current.possessions, holder.objectId);
      const denial = missingRequirement({ ...act, ...seat, current: hands }, done, by);
      if (denial) return denial;
    }
    for (const body of act.state.visitors ?? []) {
      const { principalId, worldMembershipId, personaId, spaceId } = body;
      if (spaceId !== here || !by.some((one) => sameHolder(one, personaHolder(personaId))))
        continue;
      const bearer = { ...act, principalId, worldMembershipId, personaId, current };
      const denial = missingRequirement(bearer, done, by);
      if (denial) return denial;
    }
  }
  return undefined;
}

type Discovery = { kind: "discovery"; senses: readonly string[] };

// Inheritance belongs to requirements only. A skill test still covers its exact act.
function matchesNeed(when: TestedAct, done: TestedAct | Discovery) {
  if (done.kind === "discovery") return when.kind === "sensed" && done.senses.includes(when.sense);
  if (when.kind === "pickup" && done.kind === "take") return when.objectId === done.objectId;
  if (when.kind === "use" && when.use === "strike" && done.kind === "use" && done.use === "hit")
    return when.targetId === done.targetId;
  return sameTestedAct(when, done);
}

type Claim = { kind: "skill"; gameId: string; test: string; result: TryResult };

function helped(act: VisitorAct, open: OpenGame, person: Holder, together: readonly Holder[]) {
  const { state, personaId } = act;
  const here = act.locked.visitorAnchor ?? act.spaceId;
  const friend = (helper: Holder, player?: VisitorIdentity) => {
    if (helper.kind !== "persona" || sameHolder(helper, person)) return false;
    return state.visitors?.some(
      (body) =>
        body.personaId === helper.personaId &&
        body.spaceId === here &&
        (!player || samePerson(body, player)) &&
        open.players.some((one) => one.status === "playing" && samePerson(one, body)),
    );
  };
  return (
    state.holdsFor?.some(
      (one) => one.agreed && samePerson(one.asker, act) && friend(one.helper, one.player),
    ) ||
    state.waySupport?.some(
      (one) => one.agreed && one.spaceId === here && one.by === personaId && friend(one.helper),
    ) ||
    together.some((one) => friend(one)) ||
    borneBy(state, person, here)?.bearers.some((one) => friend(one))
  );
}

export function missingRequirement(
  act: VisitorAct,
  done: TestedAct | Discovery | Claim | undefined,
  together: readonly Holder[] = [],
) {
  const reason = unmetNeed(act, done, together);
  if (reason !== undefined)
    return {
      ...refused({ code: "needs-piece", reason, playerReason: reason }),
      visitorDenial: "policy-denied",
    };
  return undefined;
}

export function unmetNeed(
  act: VisitorAct,
  done: TestedAct | Discovery | Claim | undefined,
  together: readonly Holder[] = [],
) {
  if (!done) return;
  for (const open of act.state.games?.open ?? []) {
    if (open.since === undefined || (done.kind === "skill" && open.gameId !== done.gameId))
      continue;
    const needs = act.policy.games?.find((game) => game.id === open.game)?.needs;
    if (
      !needs ||
      !open.players.some((player) => player.status === "playing" && samePerson(player, act))
    )
      continue;
    let pieces: ReadonlySet<string> | undefined;
    const person = actingHolder(act);
    // Visitor rules see a seat's hands projected onto its persona.
    const hands = personaHolder(act.personaId);
    const held = act.current.possessions;
    for (const need of needs) {
      const { when, refusal } = need;
      const matches =
        when.kind === "skill"
          ? done.kind === "skill" && when.test === done.test && when.result === done.result
          : done.kind !== "skill" && matchesNeed(when, done);
      if (!matches) continue;
      if ("piece" in need) {
        pieces ??= piecesAsked(act.policy.holdings, act.state.privateHoldings)(act, open);
        if (pieces?.has(need.piece)) continue;
      } else if ("tool" in need) {
        if (held.some((one) => one.objectId === need.tool && sameHolder(one.holder, hands)))
          continue;
      } else if ("skill" in need) {
        if (knownTo(act.policy, act.state, person).some((one) => one.id === need.skill)) continue;
      } else if ("emptyHanded" in need) {
        if (
          !held.some((one) => sameHolder(one.holder, hands)) &&
          !borneBy(act.state, person) &&
          !handsOnWays(act.state, person)
        )
          continue;
      } else if (helped(act, open, person, together)) continue;
      return refusal;
    }
  }
  return undefined;
}
