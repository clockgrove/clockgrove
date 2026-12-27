import { personaHolder } from "@clockgrove/domain";
import {
  decideVisitorWait,
  MAXIMUM_WAIT_MS,
  rested,
  type VisitorWait,
  visitorsOf,
} from "@clockgrove/kernel";
import { reportPlay } from "../../play-report.js";
import { proposeSkip } from "../../skip.js";
import { CLOCK_POLICY_CHANGED, clockChange, playedClockPolicy } from "../../timeline-clock.js";
import { refused } from "../act.js";
import { causedEvents, followed } from "../causing.js";
import type { VisitorFamily } from "../family.js";
import { offer } from "../offers.js";
import { joined } from "../reading.js";

export const VISITOR_WAIT = "visitor.wait";

declare module "../family.js" {
  interface VisitorFamilies {
    waiting: { readonly wait: VisitorWait | boolean };
  }
}

/** The journal records a refused wait as a policy denial; the caller gets its own code. */
const denied = (refusal: Parameters<typeof refused>[0]) => ({
  ...refused(refusal),
  visitorDenial: "policy-denied",
});

/** Only players whose word is needed perceive a wait request. */
export const waitingFamily: VisitorFamily<"waiting"> = {
  id: "waiting",
  commands: [VISITOR_WAIT],
  events: [],
  decode({ payload }) {
    const { schemaVersion: _version, until, minutes, allowSkip, ...rest } = payload;
    if (Object.keys(rest).length > 0 || (until !== undefined && minutes !== undefined))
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
      wait: {
        ...(until === undefined ? {} : { until }),
        ...(minutes === undefined ? {} : { minutes }),
      },
    });
  },
  offers({ act: { locked }, behavior: { environment }, policy, state }) {
    if (locked.clockPolicy?.time !== "play") return [];
    const open = (wait: VisitorWait, says: string) =>
      decideVisitorWait(policy, environment, state.simulationTime, wait).ok
        ? [offer({ kind: "wait", ...wait }, says, VISITOR_WAIT, wait)]
        : [];
    return [
      ...(policy.playerNeeds || policy.tiredness?.warm ? ["wait", "rest"] : ["wait"]).map((kind) =>
        offer(
          { kind },
          kind + " some minutes or hours",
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
      ),
      ...open({}, "wait until something happens"),
      ...(environment?.phases ?? []).flatMap(({ name }) =>
        open({ until: name }, `wait or sleep until ${name}`),
      ),
    ];
  },
  reads: () => ({}),
  run(act, { wait }) {
    const { behavior, commandId, locked, policy, spaceId, state } = act;
    const { clockPolicy, visitorListeners } = locked;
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
    const { pending, ready, end, waitingFor } = proposeSkip(
      clockPolicy,
      locked.players ?? visitorListeners,
      act,
      choice,
    );
    const next = reportPlay(
      ready ? playedClockPolicy(ready, end, commandId) : pending,
      state.simulationTime,
      locked.players,
      act,
      "wait",
    );
    // A later vote can release several requests. Only the people actually waiting rest.
    const warm = policy.tiredness?.warm;
    const resting = new Set(
      (ready && warm ? (pending.skip ?? []) : []).flatMap((choice) => {
        if (choice.until === undefined) return [];
        const room = visitorsOf(state).body(choice)?.spaceId;
        return room && warm?.includes(room) ? [choice.personaId] : [];
      }),
    );
    const relief = [...resting].flatMap((id) => rested(policy, state, personaHolder(id), "warm"));
    const lifecycle = causedEvents(act, state, relief);
    return act.append(CLOCK_POLICY_CHANGED, clockChange(VISITOR_WAIT, clockPolicy, next), {
      ...(lifecycle.length && { lifecycle, changed: followed(state, lifecycle) }),
      clockPolicy: next,
      visitorSpaceId: spaceId,
      receipt: typeof wait === "boolean" ? { allowSkip: wait } : waitingFor ? { waitingFor } : {},
    });
  },
};
