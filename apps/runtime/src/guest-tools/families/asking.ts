import type { GuestFamily } from "../family.js";
import { message } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    asking: true;
  }
}

export const askingGuestFamily: GuestFamily<"asking"> = {
  id: "asking",
  commands: { "visitor.ask": { partitionRevision: true } },
  answered({ value }) {
    const answer = message(value.answer);
    return answer && { answer, ...(answer.reason !== undefined && { text: answer.reason }) };
  },
};
