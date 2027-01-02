import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  type StandingInstruction,
  standingAct,
  standingInstruction,
  visitorKey,
} from "@clockgrove/domain";
import {
  followBinding,
  peopleToLift,
  recordStanding,
  resolveVisitorTarget,
  returnBody,
  stepOutBody,
} from "@clockgrove/kernel";
import { computePayloadHash } from "../../journal-verification.js";
import { jobOf, nextJob } from "../../world-command/standing-work.js";
import { refused } from "../act.js";
import { visitorOf } from "../bodies.js";
import type { VisitorFamily } from "../family.js";
import { installedMap } from "../mobility.js";
import { offersFrom } from "../offers.js";
import { holdsOnly, isRecord, joined } from "../reading.js";

declare module "../family.js" {
  interface VisitorFamilies {
    standing:
      | { readonly instruction: StandingInstruction }
      | { departure: true; peer?: string; follow?: string };
  }
}

export const standingFamily: VisitorFamily<"standing"> = {
  id: "standing",
  commands: ["visitor.stand"],
  events: ["visitor.standing"],
  decode({ payload }) {
    const { stepOut, peer, follow } = payload;
    if (
      stepOut === true &&
      Object.keys(payload).every((k) =>
        ["schemaVersion", "stepOut", "peer", "follow"].includes(k),
      ) &&
      (peer === undefined || typeof peer === "string") &&
      (follow === undefined || typeof follow === "string")
    )
      return joined({
        departure: true,
        ...(peer !== undefined && { peer }),
        ...(follow !== undefined && { follow }),
      });
    if (!holdsOnly(payload, "instruction")) return undefined;
    const parsed = standingInstruction.safeParse(payload.instruction);
    return parsed.success ? joined({ instruction: parsed.data }) : undefined;
  },
  offers: offersFrom(() => []),
  run(act, decision) {
    if ("departure" in decision) {
      const { players, clockPolicy } = act.locked;
      if (clockPolicy?.time !== "play" || !players)
        return refused({
          code: "policy-denied",
          reason: "Step out in a world where play moves time.",
        });
      const { peer, follow } = decision;
      const targets = players.filter((p) =>
        peer === undefined
          ? visitorKey(p) === visitorKey(act)
          : p.personaId === peer && visitorKey(p) !== visitorKey(act),
      );
      const target = targets[0];
      if (targets.length !== 1 || !target || target.steppedOut)
        return refused({ code: "policy-denied", reason: "Name one player still in play." });
      const leaders = players.filter(
        (p) => p.personaId === follow && p.spaceId === target.spaceId && p !== target,
      );
      const mode = act.policy.steppedOutBody ?? "live";
      const leader = mode === "follow" && leaders.length === 1 ? leaders[0] : undefined;
      return act.append(
        "visitor.standing",
        {
          departure: followBinding(target),
          mode: mode === "follow" && !leader ? "live" : mode,
          ...(leader && { leader: followBinding(leader) }),
        },
        // Whoever goes out of play puts down all they hold, and what they offered of it ends.
        mode === "out" ? { changed: act.state } : {},
      );
    }
    const { instruction } = decision;
    if (instruction.kind === "work") {
      const job = jobOf(instruction, act);
      if (!job)
        return refused({
          code: "policy-denied",
          reason: "Choose a timed act this world marks as work.",
        });
      const now = act.state.simulationTime;
      const busy = act.locked.clockPolicy?.shared?.busy.find(
        (item) => item.personaId === act.personaId,
      )?.until;
      const due = nextJob(instruction, now, job.takes, busy);
      if (BigInt(due) <= now)
        return refused({ code: "policy-denied", reason: "Choose a time still to come." });
      return act.append("visitor.standing", { cause: act.eventId, instruction, due });
    }
    let leader: string | undefined;
    if (instruction.kind === "follow" || instruction.kind === "lift") {
      const here = act.locked.visitorListeners?.filter(
        (v) =>
          v.spaceId === act.spaceId &&
          v.personaId === instruction.personaId &&
          visitorKey(v) !== visitorKey(act),
      );
      if (here?.length !== 1)
        return refused({ code: "policy-denied", reason: "Name one other player here." });
      // Bind a shared persona to the particular player here, without publishing their membership.
      const partner = here[0]!;
      if (instruction.kind === "lift") {
        if (!act.installed.spaceDefinitions || instruction.personaId === act.personaId)
          return refused({ code: "policy-denied", reason: "Choose another persona to lift with." });
        const found = resolveVisitorTarget(act.policy, act.current, act, instruction.objectId);
        if (!found.ok) return refused(found);
        if (peopleToLift(installedMap(act.installed), found.objectId) !== 2)
          return refused({ code: "policy-denied", reason: "Choose a two-person lift." });
        leader = computePayloadHash([visitorKey(partner), found.objectId]);
      } else leader = followBinding(partner);
    }
    if (instruction.kind === "until" && BigInt(instruction.time) <= act.state.simulationTime)
      return refused({ code: "policy-denied", reason: "Choose a time still to come." });
    const cause = act.eventId;
    return act.append(
      "visitor.standing",
      instruction.kind === "stop"
        ? { cause, ended: "You stopped.", by: cause }
        : { cause, instruction, ...(leader && { leader }) },
    );
  },
  facts: {
    "visitor.standing": (state, event) => {
      const { payload } = event;
      if (isRecord(payload) && payload.returned === true)
        return returnBody(state, visitorOf(event.attribution));
      if (isRecord(payload) && typeof payload.departure === "string") {
        const { departure, mode, leader } = payload;
        const target = state.visitors?.find((p) => followBinding(p) === departure);
        const bound =
          leader === undefined
            ? undefined
            : state.visitors?.find((p) => followBinding(p) === leader);
        if (
          !target ||
          (mode !== "live" && mode !== "out" && mode !== "follow") ||
          (mode === "follow" && !bound)
        )
          return undefined;
        const by = visitorOf(event.attribution);
        return stepOutBody(
          state,
          target,
          decodeOpaqueId(event.eventId, "EventId"),
          { steppedOutBody: mode },
          bound,
          visitorKey(target) === visitorKey(by) ? undefined : by.personaId,
        );
      }
      return recordStanding(state, visitorOf(event.attribution), standingAct.parse(event.payload));
    },
  },
};
