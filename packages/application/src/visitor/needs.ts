import { samePerson, sameTestedAct, type TestedAct, type TryResult } from "@clockgrove/domain";
import { piecesAsked } from "@clockgrove/kernel";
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
function requiresPiece(when: TestedAct, done: TestedAct | Discovery) {
  if (done.kind === "discovery") return when.kind === "sensed" && done.senses.includes(when.sense);
  if (when.kind === "pickup" && done.kind === "take") return when.objectId === done.objectId;
  if (when.kind === "use" && when.use === "strike" && done.kind === "use" && done.use === "hit")
    return when.targetId === done.targetId;
  return sameTestedAct(when, done);
}

type Claim = { kind: "skill"; gameId: string; test: string; result: TryResult };

export function missingPiece(act: VisitorAct, done: TestedAct | Discovery | Claim | undefined) {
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
    for (const { when, piece, refusal } of needs) {
      const matches =
        when.kind === "skill"
          ? done.kind === "skill" && when.test === done.test && when.result === done.result
          : done.kind !== "skill" && requiresPiece(when, done);
      if (!matches) continue;
      pieces ??= piecesAsked(act.policy.holdings, act.state.privateHoldings)(act, open);
      if (!pieces?.has(piece))
        return {
          ...refused({ code: "needs-piece", reason: refusal }),
          visitorDenial: "policy-denied",
        };
    }
  }
  return undefined;
}
