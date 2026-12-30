import {
  borneBy,
  type Holder,
  handsOnWays,
  type OpenGame,
  sameHolder,
  samePerson,
  sameTestedAct,
  type TestedAct,
  type TryResult,
  type VisitorIdentity,
} from "@clockgrove/domain";
import { actingHolder, knownTo, piecesAsked } from "@clockgrove/kernel";
import { refused, type VisitorAct } from "./act.js";
import { VISITOR_SENSE, VISITOR_SPEECH, VISITOR_TRANSITION, VISITOR_USE } from "./events.js";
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

function helped(act: VisitorAct, open: OpenGame, person: Holder) {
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
    borneBy(state, person, here)?.bearers.some((one) => friend(one))
  );
}

export function missingRequirement(
  act: VisitorAct,
  done: TestedAct | Discovery | Claim | undefined,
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
        if (held.some((one) => one.objectId === need.tool && sameHolder(one.holder, person)))
          continue;
      } else if ("skill" in need) {
        if (knownTo(act.policy, act.state, person).some((one) => one.id === need.skill)) continue;
      } else if ("emptyHanded" in need) {
        if (
          !held.some((one) => sameHolder(one.holder, person)) &&
          !borneBy(act.state, person) &&
          !handsOnWays(act.state, person)
        )
          continue;
      } else if (helped(act, open, person)) continue;
      return {
        ...refused({ code: "needs-piece", reason: refusal }),
        visitorDenial: "policy-denied",
      };
    }
  }
  return undefined;
}
