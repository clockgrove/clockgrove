import { turnAct } from "@clockgrove/contracts/client";
import type { GuestCommand, GuestFamily } from "../family.js";
import { list } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    fastening: true;
  }
}

function command(kind: string): GuestCommand {
  return {
    partitionRevision: true,
    performed: ({ payload }, receipt) => payload && turnAct(kind, payload, receipt),
  };
}

export const fasteningGuestFamily: GuestFamily<"fastening"> = {
  id: "fastening",
  look: {
    actions: [{ order: 65, actions: (seen) => list(seen.fasteningActs) }],
  },
  commands: {
    "visitor.fasten": command("fasten"),
    "visitor.unfasten": command("unfasten"),
    "visitor.force": command("force"),
    "visitor.brace": command("brace"),
    "visitor.bar": command("bar"),
  },
  answered: ({ value }) =>
    typeof value.fastening === "string"
      ? {
          fastening: value.fastening,
          ...(typeof value.fasteningReason === "string" && { text: value.fasteningReason }),
        }
      : undefined,
};
