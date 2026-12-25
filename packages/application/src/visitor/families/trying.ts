import type { TestedAct } from "@clockgrove/domain";
import { decideTry, type VisitorClaim } from "@clockgrove/kernel";
import { refused } from "../act.js";
import {
  VISITOR_COMMONS,
  VISITOR_MOBILITY,
  VISITOR_SENSE,
  VISITOR_SPEECH,
  VISITOR_TRANSITION,
  VISITOR_USE,
} from "../events.js";
import type { JudgedAct, VisitorFamily } from "../family.js";
import { holdsOnly, isRecord, joined } from "../reading.js";

/** One ordinary act, sent with the client's claim of how its player's test of skill went. */
export const VISITOR_TRY = "visitor.try";

declare module "../family.js" {
  interface VisitorFamilies {
    trying: { readonly claim: VisitorClaim };
  }
}

/** The commands whose acts a test of skill can cover. */
const TRIED: ReadonlySet<unknown> = new Set([
  "visitor.move",
  VISITOR_MOBILITY,
  VISITOR_SENSE,
  VISITOR_USE,
]);

/** The act as a pack's tests name one, by the world's own ids. */
function doneBy({ type, payload, record }: JudgedAct): TestedAct | undefined {
  const facts = payload as Readonly<Record<string, string>> | null;
  const did = record.settlement?.action;
  // Whoever goes with what they bear with others is recorded by that alone.
  if (type === VISITOR_TRANSITION && did?.kind === "move")
    return { kind: "moved", spaceId: did.transition.spaceId };
  if (type === VISITOR_USE) return { kind: "use", use: facts!.use!, targetId: facts!.targetId! };
  // To listen or touch is recorded as the gesture others see; no other act tried is speech.
  if (type === VISITOR_SENSE || type === VISITOR_SPEECH)
    return { kind: "sensed", sense: record.settlement!.action.kind };
  const moved = record.movement?.payload.action;
  if (moved?.kind === "pickup" || moved?.kind === "drop")
    return { kind: moved.kind, objectId: moved.objectId };
  if (moved?.kind === "placeInContainer")
    return { kind: "put", objectId: moved.objectId, containerId: moved.containerId };
  return undefined;
}

export const tryingFamily: VisitorFamily<"trying"> = {
  id: "trying",
  commands: [VISITOR_TRY],
  // The claim is a fact of its game, which the family of games replays.
  events: [VISITOR_COMMONS],
  decode({ payload }) {
    const { confirmCommandId: _, ...rest } = payload;
    const { gameId, result, type, action } = rest;
    return holdsOnly(rest, "gameId", "result", "type", "action") &&
      typeof gameId === "string" &&
      typeof result === "string" &&
      TRIED.has(type) &&
      isRecord(action)
      ? joined({ claim: { gameId, result } })
      : undefined;
  },
  carries({ payload: { type, action, confirmCommandId } }) {
    return {
      type: type as string,
      payload: {
        schemaVersion: 1,
        ...(action as object),
        ...(confirmCommandId !== undefined && { confirmCommandId }),
      },
    };
  },
  // A claim is the client's to make: a player's own words never become one.
  offers: () => [],
  run(act, { claim }) {
    const { carried, locked, policy, state } = act;
    if (!carried) throw new TypeError("a try carries an act");
    if (locked.physicalBranch)
      return refused({ code: "policy-denied", reason: "A preview takes no tests of skill." });
    const decision = decideTry(policy.games, state.games, act, claim, () => {
      const judged = carried.judge();
      return "refused" in judged ? judged : { done: doneBy(judged) };
    });
    if (!decision.ok)
      return "refused" in decision
        ? decision.refused
        : { ...refused(decision), visitorDenial: "policy-denied" };
    const { fact, words } = decision;
    // A result that does not happen leaves the claim alone on the record.
    const append = fact.happens ? carried.run() : act.append(VISITOR_COMMONS, null);
    if (append.outcome !== "committed") return append;
    const { test, result, happens } = fact;
    return {
      ...append,
      tried: { fact, at: state.simulationTime },
      stableResult: {
        ...(append.stableResult as object),
        skill: { test, result, happens, words },
      },
    };
  },
};
