import { gameFactOf } from "@clockgrove/domain";
import {
  decideTry,
  examiningWitnesses,
  perceiveVisitorSpeech,
  type SpeechSource,
  type VisitorClaim,
  visitorActHidden,
} from "@clockgrove/kernel";
import { refused, type VisitorAct } from "../act.js";
import { VISITOR_COMMONS, VISITOR_MOBILITY, VISITOR_SENSE, VISITOR_USE } from "../events.js";
import type { VisitorFamily } from "../family.js";
import { type Work, work } from "../handling.js";
import { doneBy, missingRequirement } from "../needs.js";
import { offersFrom } from "../offers.js";
import { holdsOnly, isRecord, isStringArray, joined } from "../reading.js";
import { atRecordedTime } from "../recorded.js";
import { notYours, takesFromAnother } from "../skill.js";

/** One ordinary act, sent with the client's claim of how its player's test of skill went. */
export const VISITOR_TRY = "visitor.try";

declare module "../family.js" {
  interface VisitorFamilies {
    trying: { readonly claim: VisitorClaim };
  }
}

/** The commands whose acts a test of skill can cover. */
export const TRIED: ReadonlySet<unknown> = new Set([
  "visitor.move",
  VISITOR_MOBILITY,
  VISITOR_SENSE,
  VISITOR_USE,
]);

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
          const denial = missingRequirement(act, { kind: "skill", ...decision.fact });
          if (denial) return denial;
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
    const { work } = payload.miss as { work?: Work };
    const source = missed({ spaceId, witnesses }, event.eventId, event.commandId);
    const full = new Set<string>(work?.seen);
    const partial = new Set<string>(work?.reduced);
    const gesture = work
      ? {
          ...source,
          handling: work.handling,
          observers: source.observers.flatMap((one) =>
            full.has(one.observerId)
              ? [one]
              : partial.has(one.observerId)
                ? [{ ...one, reducedSight: true }]
                : [],
          ),
        }
      : source;
    return atRecordedTime(event, (state, policy, options) =>
      perceiveVisitorSpeech(state, gesture, policy, options),
    );
  },
  // A claim is the client's to make: a player's own words never become one.
  offers: offersFrom(() => []),
  run(act, { claim }) {
    const { carried, locked, policy, state } = act;
    if (!carried) throw new TypeError("a try carries an act");
    if (locked.physicalBranch)
      return refused({ code: "policy-denied", reason: "A preview takes no tests of skill." });
    let attempt: ReturnType<typeof work> = {};
    const decision = decideTry(policy.games, state.games, act, claim, () => {
      const judged = carried.judge();
      if ("refused" in judged) return judged;
      if (takesFromAnother(act, judged)) return { refused: notYours() };
      const done = doneBy(judged);
      const target =
        done &&
        ("objectId" in done ? done.objectId : "targetId" in done ? done.targetId : undefined);
      const tool =
        done?.kind === "use" ? (judged.payload as { toolId?: string }).toolId : undefined;
      attempt = work(act, "tried and failed", target, tool);
      return { done };
    });
    if (!decision.ok)
      return "refused" in decision
        ? decision.refused
        : { ...refused(decision), visitorDenial: "policy-denied" };
    const game = state.games?.open.find(({ gameId }) => gameId === claim.gameId);
    if (policy.games?.find(({ id }) => id === game?.game)?.score?.ranks?.length)
      return refused({
        code: "policy-denied",
        reason: "A ranked game takes no claimed result. Do the act directly.",
      });
    const { fact, words } = decision;
    const denial = missingRequirement(act, { kind: "skill", ...fact });
    if (denial) return denial;
    // A miss has no physical deed. Only the gesture, at the starting place, can be seen.
    const spaceId = locked.visitorAnchor ?? act.spaceId;
    const miss = !fact.happens && {
      ...attempt,
      spaceId,
      witnesses: examiningWitnesses(
        state,
        spaceId,
        act.personaId,
        visitorActHidden(state, spaceId, act, policy, act.senses),
        act.perception?.policy,
        policy,
      ),
    };

    const append = fact.happens ? carried.run() : act.append(VISITOR_COMMONS, null);
    if (append.outcome !== "committed") return append;
    const { test, result, happens } = fact;
    return {
      ...append,
      tried: { fact, at: state.simulationTime, ...(miss && { miss }) },
      stableResult: {
        ...(append.stableResult as object),
        skill: { test, result, happens, words },
      },
    };
  },
};
