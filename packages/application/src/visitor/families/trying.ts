import { gameFactOf, type TestedAct } from "@clockgrove/domain";
import {
  canonicalSerialize,
  decideTry,
  examiningWitnesses,
  perceiveVisitorSpeech,
  type SpeechSource,
  type VisitorClaim,
  visitorDark,
} from "@clockgrove/kernel";
import { refused, type VisitorAct, withPerceptions } from "../act.js";
import {
  VISITOR_COMMONS,
  VISITOR_MOBILITY,
  VISITOR_SENSE,
  VISITOR_SPEECH,
  VISITOR_TRANSITION,
  VISITOR_USE,
} from "../events.js";
import type { JudgedAct, VisitorFamily } from "../family.js";
import { holdsOnly, isRecord, isStringArray, joined } from "../reading.js";
import { atRecordedTime } from "../recorded.js";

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

const notYours = () => ({
  ...refused({
    code: "skill-not-yours",
    reason: "A test of skill cannot take or change what another player holds.",
  }),
  visitorDenial: "policy-denied",
});

/** The judged effect can reach beyond the named target, for example through breakage. */
function takesFromAnother(act: VisitorAct, { record }: JudgedAct) {
  const after = record.changed ?? record.movement?.next;
  if (!after) return false;
  const protectedIds = new Set<string>();
  const protect = ({ objectId, holder }: VisitorAct["current"]["possessions"][number]) => {
    if (holder.kind === "persona" && holder.personaId !== act.personaId) protectedIds.add(objectId);
  };
  for (const held of act.current.possessions) protect(held);
  const children = new Map<string, string[]>();
  for (const { objectId, heldBy, containment } of act.state.entities) {
    if (heldBy) protect({ objectId, holder: heldBy });
    if (containment) {
      const list = children.get(containment.containerId) ?? [];
      list.push(objectId);
      children.set(containment.containerId, list);
    }
  }
  if (!protectedIds.size) return false;
  for (const id of protectedIds)
    for (const child of children.get(id) ?? []) protectedIds.add(child);
  const held = (state: typeof after) =>
    state.entities.filter(
      (e) =>
        protectedIds.has(e.objectId) ||
        (e.containment && protectedIds.has(e.containment.containerId)),
    );
  return canonicalSerialize(held(act.state)) !== canonicalSerialize(held(after));
}

/** Intercept the resolved act, so words, aliases and direct commands use the same matching rule. */
export function plainTry(
  act: VisitorAct,
  type: string,
  run: (actor: VisitorAct) => ReturnType<VisitorAct["append"]>,
) {
  const { state, policy } = act;
  if (
    act.carried ||
    act.locked.physicalBranch ||
    !TRIED.has(type) ||
    !state.games?.open.length ||
    !policy.games?.some((game) => game.tests?.length)
  )
    return run(act);
  return run({
    ...act,
    append(type, payload, record = {}) {
      const judged = { type, payload, record };
      const done = doneBy(judged);
      if (done)
        for (const { gameId } of state.games!.open) {
          const decision = decideTry(
            policy.games,
            state.games,
            act,
            { gameId, result: "fair" },
            () => ({ done }),
          );
          if (!decision.ok) continue;
          if (takesFromAnother(act, judged)) return notYours();
          const append = act.append(type, payload, record);
          if (append.outcome !== "committed") return append;
          const fact = { ...decision.fact, source: "fair-default" as const };
          const { test, result, happens, source } = fact;
          return {
            ...append,
            tried: { fact, at: state.simulationTime },
            stableResult: {
              ...(append.stableResult as object),
              skill: { test, result, happens, source, words: decision.words },
            },
          };
        }
      return act.append(type, payload, record);
    },
  });
}

function missed(
  miss: { spaceId: string; witnesses: readonly string[] },
  eventId: string,
  commandId: string,
): SpeechSource {
  return {
    type: VISITOR_COMMONS,
    failedTry: true,
    eventId,
    commandId,
    spaceId: miss.spaceId,
    observers: miss.witnesses.map((observerId) => ({
      observerId,
      modality: "sight",
      reasonCode: "space-contents",
    })),
  };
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
  recover({ payload, ...event }) {
    if (!isRecord(payload) || !isRecord(payload.miss)) return;
    const fact = gameFactOf(payload.fact);
    const { spaceId, witnesses } = payload.miss;
    if (
      fact?.action !== "game-try" ||
      fact.happens ||
      typeof spaceId !== "string" ||
      !isStringArray(witnesses)
    )
      return;
    const source = missed({ spaceId, witnesses }, event.eventId, event.commandId);
    return atRecordedTime(event, (state, policy, options) =>
      perceiveVisitorSpeech(state, source, policy, options),
    );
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
      if ("refused" in judged) {
        // Give the rule without revealing whether an unreachable thing is held or where it is.
        const value = judged.refused.stableResult;
        if (
          isRecord(value) &&
          isRecord(value.refusal) &&
          ["target-unreachable", "wrong-placement", "not-held"].includes(String(value.refusal.code))
        )
          return { refused: notYours() };
        return judged;
      }
      if (takesFromAnother(act, judged)) return { refused: notYours() };
      return { done: doneBy(judged) };
    });
    if (!decision.ok)
      return "refused" in decision
        ? decision.refused
        : { ...refused(decision), visitorDenial: "policy-denied" };
    const { fact, words } = decision;
    // A miss has no physical deed. Only the gesture, at the starting place, can be seen.
    const spaceId = locked.visitorAnchor ?? act.spaceId;
    const miss = !fact.happens && {
      spaceId,
      witnesses: examiningWitnesses(
        state,
        spaceId,
        act.personaId,
        visitorDark(policy, spaceId, state, act.senses),
        act.perception?.policy,
      ),
    };

    const append = fact.happens ? carried.run() : act.append(VISITOR_COMMONS, null);
    if (append.outcome !== "committed") return append;
    const { test, result, happens } = fact;
    return {
      ...(miss
        ? withPerceptions(act, append, state, (policy, options) =>
            perceiveVisitorSpeech(state, missed(miss, act.eventId, act.commandId), policy, options),
          )
        : append),
      tried: { fact, at: state.simulationTime, ...(miss && { miss }) },
      stableResult: {
        ...(append.stableResult as object),
        skill: { test, result, happens, words },
      },
    };
  },
};
