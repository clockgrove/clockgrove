import {
  handIn,
  samePerson,
  sameTestedAct,
  type TestedAct,
  type TryResult,
} from "@clockgrove/domain";
import { refused, type VisitorAct } from "./act.js";
import { VISITOR_SENSE, VISITOR_SPEECH, VISITOR_TRANSITION, VISITOR_USE } from "./events.js";
import type { JudgedAct } from "./family.js";

/** The act as a pack's tests name one, by the world's own ids. */
export function doneBy({ type, payload, record }: JudgedAct): TestedAct | undefined {
  const facts = payload as Readonly<Record<string, string>> | null;
  const did = record.settlement?.action;
  // Whoever goes with what they bear with others is recorded by that alone.
  if (type === VISITOR_TRANSITION && did?.kind === "move")
    return { kind: "moved", spaceId: did.transition.spaceId };
  if (type === VISITOR_USE) return { kind: "use", use: facts!.use!, targetId: facts!.targetId! };
  // To listen or touch is recorded as the gesture others see; no other act tried is speech.
  if ((type === VISITOR_SENSE || type === VISITOR_SPEECH) && did)
    return { kind: "sensed", sense: did.kind };
  const moved = record.movement?.payload.action;
  if (moved?.kind === "pickup" || moved?.kind === "drop")
    return { kind: moved.kind, objectId: moved.objectId };
  if (moved?.kind === "placeInContainer")
    return { kind: "put", objectId: moved.objectId, containerId: moved.containerId };
  return undefined;
}

type Claim = { kind: "skill"; gameId: string; test: string; result: TryResult };

export function missingPiece(act: VisitorAct, done: TestedAct | Claim | undefined) {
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
    for (const { when, piece, refusal } of needs) {
      const matches =
        when.kind === "skill"
          ? done.kind === "skill" && when.test === done.test && when.result === done.result
          : done.kind !== "skill" && sameTestedAct(when, done);
      if (!matches) continue;
      const held = act.state.privateHoldings?.some(
        (deck) =>
          (deck.gameId === undefined || deck.gameId === open.gameId) &&
          handIn(deck, act)?.pieces.includes(piece),
      );
      if (!held)
        return {
          ...refused({ code: "needs-piece", reason: refusal }),
          visitorDenial: "policy-denied",
        };
    }
  }
}
