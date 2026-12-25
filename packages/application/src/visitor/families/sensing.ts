import { ContractDecodeError } from "@clockgrove/contracts";
import { audibleStandingSounds, burningSpaces, type decideVisitorSense } from "@clockgrove/kernel";
import { settling } from "../act.js";
import { senseFacts } from "../bodies.js";
import { VISITOR_HEARING, VISITOR_SENSE } from "../events.js";
import type { VisitorFamily } from "../family.js";
import { holdsOnly, joined, textsIn } from "../reading.js";

type SenseAction = Parameters<typeof decideVisitorSense>[3];

declare module "../family.js" {
  interface VisitorFamilies {
    sensing: { readonly sense: SenseAction };
  }
}

function decodeSense(value: unknown): SenseAction {
  if (value && typeof value === "object" && "kind" in value) {
    const { kind } = value;
    const length = Object.keys(value).length;
    if ((kind === "listen" || kind === "touch") && length === 1) return { kind };
    if (
      (kind === "light" || kind === "extinguish") &&
      length === 2 &&
      "target" in value &&
      typeof value.target === "string"
    )
      return { kind, target: value.target };
  }
  throw new ContractDecodeError("command.payload.action", "expected a visitor sense action");
}

export const sensingFamily: VisitorFamily<"sensing"> = {
  id: "sensing",
  commands: [VISITOR_SENSE],
  events: [VISITOR_SENSE, VISITOR_HEARING],
  decode: ({ payload }) =>
    holdsOnly(payload, "action") ? joined({ sense: decodeSense(payload.action) }) : undefined,
  reads: ({ payload }) => ({ named: textsIn(payload) }),
  facts: {
    // Rule replay is given the position alone of what a visitor found: no rule may know it.
    [VISITOR_SENSE]: (state, event) =>
      event.payload === undefined ? state : senseFacts(state, event),
  },
  run(act, { sense }) {
    const { policy, spaceId, state, senses } = act;
    return act.append(VISITOR_SENSE, null, {
      settlement: { ...settling(act), action: sense },
      ...(sense.kind === "listen" &&
        policy.standingSounds?.length && {
          receipt: {
            sounds: audibleStandingSounds(
              policy,
              spaceId,
              new Set(burningSpaces(state, senses)),
              state,
            ),
          },
        }),
    });
  },
};
