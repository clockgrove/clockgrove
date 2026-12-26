import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  type StandingInstruction,
  standingAct,
  standingInstruction,
  visitorKey,
} from "@clockgrove/domain";
import { peopleToLift, recordStanding } from "@clockgrove/kernel";
import { computePayloadHash } from "../../journal-verification.js";
import { refused } from "../act.js";
import { visitorOf } from "../bodies.js";
import type { VisitorFamily } from "../family.js";
import { findOperands } from "../finding.js";
import { installedMap } from "../mobility.js";
import { holdsOnly, joined } from "../reading.js";

declare module "../family.js" {
  interface VisitorFamilies {
    standing: { readonly instruction: StandingInstruction };
  }
}

export const standingFamily: VisitorFamily<"standing"> = {
  id: "standing",
  commands: ["visitor.stand"],
  events: ["visitor.standing"],
  decode({ payload }) {
    if (!holdsOnly(payload, "instruction")) return undefined;
    const parsed = standingInstruction.safeParse(payload.instruction);
    return parsed.success ? joined({ instruction: parsed.data }) : undefined;
  },
  offers: () => [],
  run(act, { instruction }) {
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
      const partner = visitorKey(here[0]!);
      if (instruction.kind === "lift") {
        if (!act.installed.spaceDefinitions || instruction.personaId === act.personaId)
          return refused({ code: "policy-denied", reason: "Choose another persona to lift with." });
        const found = findOperands(act, decodeOpaqueId(instruction.objectId, "ObjectId"));
        if (!found.ok) return refused(found);
        if (peopleToLift(installedMap(act.installed), found.first) !== 2)
          return refused({ code: "policy-denied", reason: "Choose a two-person lift." });
        leader = computePayloadHash([partner, found.first]);
      } else leader = computePayloadHash(partner);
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
      return recordStanding(state, visitorOf(event.attribution), standingAct.parse(event.payload));
    },
  },
};
