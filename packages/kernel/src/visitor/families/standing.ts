import type { StandingInstruction } from "@clockgrove/domain";
import type { VisitorFamily } from "../family.js";

declare module "../family.js" {
  interface VisitorFamilies {
    standing: true;
  }
}

export const standingFamily: VisitorFamily<"standing"> = { id: "standing", lengths: {} };

/** A standing instruction can only produce ordinary acts. A leader's actual crossing
 * supplies the exit, never a route to a player elsewhere in the world. */
// package-export
export function standingResponse(
  instruction: StandingInstruction,
  trigger: {
    readonly time: bigint;
    readonly elapsed: boolean;
    readonly exit?: string;
    readonly arrival: boolean;
    readonly sound: boolean;
  },
) {
  switch (instruction.kind) {
    case "follow":
      return trigger.exit
        ? { type: "visitor.move", payload: { schemaVersion: 1, exit: trigger.exit } }
        : undefined;
    case "task":
      return trigger.elapsed
        ? {
            type: "visitor.sense",
            payload: { schemaVersion: 1, action: { kind: instruction.task } },
          }
        : undefined;
    case "until":
      return trigger.time >= BigInt(instruction.time)
        ? { ended: "The time you waited for has come." }
        : undefined;
    case "wait":
      return trigger[instruction.perception]
        ? {
            ended:
              instruction.perception === "arrival" ? "Someone arrived." : "You heard a change.",
          }
        : undefined;
    case "stop":
      return { ended: "You stopped." };
  }
}
