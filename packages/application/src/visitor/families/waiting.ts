import { decideVisitorWait, MAXIMUM_WAIT_MS, type VisitorWait } from "@clockgrove/kernel";
import { CLOCK_POLICY_CHANGED, clockChange, playedClockPolicy } from "../../timeline-clock.js";
import { refused } from "../act.js";
import type { VisitorFamily } from "../family.js";
import { offer } from "../offers.js";
import { joined } from "../reading.js";

export const VISITOR_WAIT = "visitor.wait";

declare module "../family.js" {
  interface VisitorFamilies {
    waiting: { readonly wait: VisitorWait };
  }
}

/** The journal records a refused wait as a policy denial; the caller gets its own code. */
const denied = (refusal: Parameters<typeof refused>[0]) => ({
  ...refused(refusal),
  visitorDenial: "policy-denied",
});

/** The wait's clock change is its whole record: no one else notices that somebody waits. */
export const waitingFamily: VisitorFamily<"waiting"> = {
  id: "waiting",
  commands: [VISITOR_WAIT],
  events: [],
  decode({ payload }) {
    const { schemaVersion: _version, until, minutes, ...rest } = payload;
    if (Object.keys(rest).length > 0 || (until !== undefined && minutes !== undefined))
      return undefined;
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
      wait: {
        ...(until === undefined ? {} : { until }),
        ...(minutes === undefined ? {} : { minutes }),
      },
    });
  },
  offers({ act: { locked, personaId }, behavior: { environment }, policy, state }) {
    if (
      locked.clockPolicy?.time !== "play" ||
      locked.visitorListeners?.some((visitor) => visitor.personaId !== personaId)
    )
      return [];
    const open = (wait: VisitorWait, says: string) =>
      decideVisitorWait(policy, environment, state.simulationTime, wait).ok
        ? [offer({ kind: "wait", ...wait }, says, VISITOR_WAIT, wait)]
        : [];
    return [
      offer(
        { kind: "wait" },
        "wait some minutes or hours",
        VISITOR_WAIT,
        {},
        {
          minutes: {
            kind: "amount",
            says: "how long they wait, in minutes",
            most: MAXIMUM_WAIT_MS / 60_000,
          },
        },
      ),
      ...open({}, "wait until something happens"),
      ...(environment?.phases ?? []).flatMap(({ name }) =>
        open({ until: name }, `wait or sleep until ${name}`),
      ),
    ];
  },
  reads: () => ({}),
  run(act, { wait }) {
    const { behavior, commandId, locked, personaId, policy, spaceId, state } = act;
    const { clockPolicy, visitorListeners } = locked;
    if (clockPolicy?.time !== "play")
      return denied({
        code: "time-runs-on",
        reason: "Time passes here by itself, so there is nothing to skip.",
      });
    if (!visitorListeners) throw new TypeError("placed visitors unavailable");
    // Skipping ahead takes everyone's word (docs/world-and-play.md), which no one can give yet.
    if (visitorListeners.some((visitor) => visitor.personaId !== personaId))
      return denied({
        code: "not-alone",
        reason: "Someone else is here, and a wait would pass their time too.",
      });
    const decided = decideVisitorWait(
      policy,
      behavior.policy.environment,
      state.simulationTime,
      wait,
    );
    if (!decided.ok) return denied(decided);
    const next = playedClockPolicy(clockPolicy, decided.until, commandId);
    return act.append(CLOCK_POLICY_CHANGED, clockChange(VISITOR_WAIT, clockPolicy, next), {
      clockPolicy: next,
      visitorSpaceId: spaceId,
    });
  },
};
