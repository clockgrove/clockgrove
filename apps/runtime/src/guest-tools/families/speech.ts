import { validSpeechText } from "@clockgrove/application";
import type { GuestFamily } from "../family.js";
import { type Fields, list } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    speech: true;
  }
  interface GuestLook {
    readonly residents?: readonly { readonly id: unknown; readonly name: unknown }[];
  }
}

/** The runtime's own speech rule, answered as its refusal rather than an owner failure. */
const refuse = (payload: Fields) =>
  validSpeechText(payload.text)
    ? undefined
    : {
        status: "refused",
        code: "invalid-speech",
        reason: "Speech is 1 to 512 well-formed characters, not only spaces.",
      };

export const speechGuestFamily: GuestFamily<"speech"> = {
  id: "speech",
  look: {
    fields: {
      residents: {
        order: 70,
        value(seen) {
          const residents = list(seen.residents).map(({ id, name }) => ({ id, name }));
          return residents.length > 0 ? residents : undefined;
        },
      },
    },
    actions: [
      { order: 20, actions: () => [{ kind: "say" }] },
      { order: 40, actions: () => [{ kind: "emote" }] },
      {
        order: 50,
        actions: (seen) => list(seen.people).map(({ id }) => ({ kind: "whisper", personId: id })),
      },
      {
        order: 60,
        actions: (seen) => list(seen.residents).map(({ id }) => ({ kind: "talk", personId: id })),
      },
    ],
  },
  commands: {
    "visitor.say": { refuse, seen: ({ payload }) => `You said: ${payload?.text}` },
    "visitor.emote": { refuse, seen: ({ payload }) => `You emoted: ${payload?.text}` },
    "visitor.whisper": {
      refuse,
      told: ({ payload, listener }) => `You whispered to ${listener}: ${payload?.text}`,
    },
  },
};
