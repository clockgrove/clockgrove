import type { GuestFamily } from "../family.js";
import { list } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    fastening: true;
  }
}

export const fasteningGuestFamily: GuestFamily<"fastening"> = {
  id: "fastening",
  look: {
    actions: [{ order: 65, actions: (seen) => list(seen.fasteningActs) }],
  },
  commands: {
    "visitor.fasten": { partitionRevision: true },
    "visitor.unfasten": { partitionRevision: true },
    "visitor.force": { partitionRevision: true },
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
