import type { GuestFamily } from "../family.js";
import { message } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    trying: true;
  }
}

export const tryingGuestFamily: GuestFamily<"trying"> = {
  id: "trying",
  commands: {
    "visitor.try": {
      partitionRevision: true,
      underlying({ payload }, receipt) {
        const action = message(payload?.action);
        if (message(receipt.skill)?.happens === true && typeof payload?.type === "string" && action)
          return { type: payload.type, payload: action };
        return undefined;
      },
    },
  },
  answered({ value }) {
    const skill = message(value.skill);
    return skill && { skill, text: skill.words };
  },
};
