import { performedFastening } from "@clockgrove/contracts/client";
import type { GuestCommand, GuestFamily } from "../family.js";
import { list } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    fastening: true;
  }
}

function fasteningCommand(kind: "fasten" | "unfasten" | "force"): GuestCommand {
  return {
    partitionRevision: true,
    performed: ({ payload }, receipt) =>
      performedFastening(kind, payload?.target, receipt.fastening),
  };
}

export const fasteningGuestFamily: GuestFamily<"fastening"> = {
  id: "fastening",
  look: {
    actions: [{ order: 65, actions: (seen) => list(seen.fasteningActs) }],
  },
  commands: {
    "visitor.fasten": fasteningCommand("fasten"),
    "visitor.unfasten": fasteningCommand("unfasten"),
    "visitor.force": fasteningCommand("force"),
    "visitor.brace": { partitionRevision: true },
    "visitor.bar": { partitionRevision: true },
  },
  answered: ({ value }) =>
    typeof value.fastening === "string"
      ? {
          fastening: value.fastening,
          ...(typeof value.fasteningReason === "string" && { text: value.fasteningReason }),
        }
      : undefined,
};
