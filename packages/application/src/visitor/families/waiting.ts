import {
  actingHolder,
  decideVisitorWait,
  MAXIMUM_WAIT_MS,
  playerTiredness,
  tirednessOf,
  type VisitorWait,
  visitorsOf,
} from "@clockgrove/kernel";
import { reportPlay } from "../../play-report.js";
import { proposeSkip } from "../../skip.js";
import { CLOCK_POLICY_CHANGED, clockChange, playedClockPolicy } from "../../timeline-clock.js";
import { refused, type VisitorAct } from "../act.js";
import type { VisitorFamily } from "../family.js";
import { offer, offersFrom } from "../offers.js";
import { joined } from "../reading.js";
import { afterRest } from "../working.js";

export const VISITOR_WAIT = "visitor.wait";

declare module "../family.js" {
  interface VisitorFamilies {
    waiting: { readonly wait: VisitorWait | boolean; readonly rest?: true };
  }
}

/** The journal records a refused wait as a policy denial; the caller gets its own code. */
const denied = (refusal: Parameters<typeof refused>[0]) => ({
  ...refused(refusal),
  visitorDenial: "policy-denied",
});

function restFeedback(act: VisitorAct) {
  const { policy, state } = act;
  if (!playerTiredness(policy, state, actingHolder(act)))
    return { code: "policy-denied", reason: "Nothing here tires you." };
  if (tirednessOf(policy, state, actingHolder(act)) === 0)
    return { code: "not-tired", reason: "You are not tired." };
  return undefined;
}

/** Only players whose word is needed perceive a wait request. */
export const waitingFamily: VisitorFamily<"waiting"> = {
  id: "waiting",
  commands: [VISITOR_WAIT],
  events: [],
  decode({ payload }) {
    const { schemaVersion: _version, until, minutes, allowSkip, rest, ...extra } = payload;
    if (Object.keys(extra).length > 0 || (until !== undefined && minutes !== undefined))
      return undefined;
    if (rest !== undefined && (rest !== true || allowSkip !== undefined || until !== undefined))
      return undefined;
    if (allowSkip !== undefined)
      return typeof allowSkip === "boolean" && until === undefined && minutes === undefined
        ? joined({ wait: allowSkip })
        : undefined;
    if (until !== undefined && (typeof until !== "string" || !until.trim() || until.length > 80))
      return undefined;
    if (
      minutes !== undefined &&
      (typeof minutes !== "number" ||
        !Number.isInteger(minutes) ||
        minutes < 1 ||
        minutes > MAXIMUM_WAIT_MS / 60_000)
    )
      return undefined;
    return joined({
      ...(rest === true && { rest: true as const }),
      wait: {
        ...(until === undefined ? {} : { until }),
        ...(minutes === undefined ? {} : { minutes }),
      },
    });
  },
  offers: offersFrom(({ act, behavior: { environment }, policy, state }) => {
    const { locked } = act;
    if (locked.clockPolicy?.time !== "play") return [];
    const open = (wait: VisitorWait, says: string) =>
      decideVisitorWait(policy, environment, state.simulationTime, wait).ok
        ? [offer({ kind: "wait", ...wait }, says, VISITOR_WAIT, wait)]
        : [];
    return [
      ...(visitorsOf(state).body(act)?.needs || playerTiredness(policy, state, actingHolder(act))
        ? ["wait", "rest"]
        : ["wait"]
      ).map((kind) =>
        offer(
          { kind },
          kind + " some minutes or hours",
          VISITOR_WAIT,
          kind === "rest" ? { rest: true } : {},
          {
            minutes: {
              kind: "amount",
              omitted: "one",
              label: "minutes",
              singular: "minute",
              says: "how long they wait, in minutes",
              most: MAXIMUM_WAIT_MS / 60_000,
            },
          },
        ),
      ),
      ...open({}, "wait until something happens"),
      ...(environment?.phases ?? []).flatMap(({ name }) =>
        open({ until: name }, `wait or sleep until ${name}`),
      ),
    ];
  }),
  reads: () => ({}),
  run(act, { wait, rest }) {
    const { behavior, commandId, locked, policy, spaceId, state } = act;
    const { clockPolicy, visitorListeners } = locked;
    const feedback = rest ? restFeedback(act) : undefined;
    // A timed care break also advances hunger, exposure and treatment.
    const careBreak =
      visitorsOf(state).body(act)?.needs &&
      typeof wait !== "boolean" &&
      wait.minutes !== undefined &&
      clockPolicy?.time === "play";
    if (feedback && !careBreak) return denied(feedback);
    if (clockPolicy?.time !== "play")
      return denied({
        code: "time-runs-on",
        reason: "Time passes here by itself, so there is nothing to skip.",
      });
    let choice: bigint | boolean;
    if (typeof wait === "boolean") choice = wait;
    else {
      const decided = decideVisitorWait(
        policy,
        behavior.policy.environment,
        state.simulationTime,
        wait,
      );
      if (!decided.ok) return denied(decided);
      choice = decided.until;
    }
    const { pending, ready, end, waitingFor, resting } = proposeSkip(
      clockPolicy,
      locked.players ?? visitorListeners,
      act,
      choice,
      commandId,
    );
    const next = reportPlay(
      ready
        ? {
            ...playedClockPolicy(ready, end, commandId),
            ...(resting?.some((vote) => vote.requestId && vote.requestId !== commandId) && {
              agreement: {
                principalId: act.principalId,
                worldMembershipId: act.worldMembershipId,
                personaId: act.personaId,
                eventId: act.eventAt(0),
                sequence: (locked.coveredHeadSequence + 1n).toString(),
              },
            }),
          }
        : pending,
      state.simulationTime,
      locked.players,
      act,
      "wait",
      resting,
    );
    return act.append(
      CLOCK_POLICY_CHANGED,
      clockChange(VISITOR_WAIT, clockPolicy, next),
      afterRest(act, resting, {
        clockPolicy: next,
        visitorSpaceId: spaceId,
        receipt:
          typeof wait === "boolean"
            ? { allowSkip: wait }
            : {
                ...(waitingFor && { waitingFor }),
                ...(feedback && { restReason: feedback.reason }),
              },
      }),
    );
  },
};
