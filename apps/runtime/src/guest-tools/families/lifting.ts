import type { GuestFamily } from "../family.js";
import { kind, list } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    lifting: true;
  }
  interface GuestLook {
    readonly holdsFor?: unknown;
    readonly wayHelp?: readonly {
      readonly exit: unknown;
      readonly help: unknown;
      readonly state: unknown;
      readonly actions: unknown;
      readonly personId: unknown;
      readonly personName: unknown;
    }[];
    /** What people here lift together, or ask this visitor to. */
    readonly lifts?: readonly {
      readonly objectId: unknown;
      readonly name: unknown;
      readonly state: unknown;
      readonly actions: unknown;
      readonly people: unknown;
      readonly bearers: unknown;
      readonly asked?: unknown;
      readonly askedBy?: unknown;
    }[];
  }
}

export const liftingGuestFamily: GuestFamily<"lifting"> = {
  id: "lifting",
  look: {
    fields: {
      holdsFor: { order: 39, value: (seen) => seen.holdsFor },
      wayHelp: {
        order: 39,
        value: ({ wayHelp }) =>
          Array.isArray(wayHelp)
            ? list(wayHelp).map(({ exit, help, state, personId, personName, actions }) => ({
                exit,
                help,
                state,
                actions,
                personId,
                personName,
              }))
            : undefined,
      },
      lifts: {
        order: 39,
        value: ({ lifts }) =>
          Array.isArray(lifts)
            ? list(lifts).map(
                ({ objectId, name, state, people, bearers, asked, askedBy, actions }) => ({
                  objectId,
                  name,
                  state,
                  actions,
                  people,
                  bearers,
                  asked,
                  askedBy,
                }),
              )
            : undefined,
      },
    },
  },
  commons: {
    order: 80,
    actions: {
      lift: { fields: ["objectId", "personId"], optional: ["confirm"] },
      "hold-for": { fields: ["objectId", "personId"] },
      "leg-up": { fields: ["personId", "exit"] },
      steady: { fields: ["personId", "exit"] },
      "hold-open": { fields: ["personId", "exit"] },
      accept: { fields: [], optional: ["personId", "help", "objectId", "exit", "confirm"] },
      decline: { fields: [], optional: ["personId", "help", "objectId", "exit"] },
      "let-go": { fields: [], optional: ["confirm"] },
      "ask-hold": { fields: ["objectId", "personId"] },
      "accept-hold": { fields: ["holdId"] },
      "decline-hold": { fields: ["holdId"] },
      "end-hold": { fields: ["holdId"] },
    },
    schemas: { help: kind("lift", "leg-up", "steady", "hold-open") },
    description:
      "; ask someone here (personId) to lift an object (objectId), give a leg-up, steady or hold-open a way (exit). Accept or decline with their personId, help kind and objectId or exit. Omit any of these when only one visible request matches. Use hold-for with objectId and personId to ask a resident to hold a carried item for you. See wayHelp for your part at a way. Use let-go to end help and take back held items when possible. Moving with a shared lift takes all bearers. Use ask-hold with objectId and personId to free your hands. Use holdId to accept-hold, decline-hold or end-hold",
  },
};
