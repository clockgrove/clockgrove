import type { GuestFamily } from "../family.js";
import { list } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    elements: true;
  }
  interface GuestLook {
    readonly fireCues?: readonly unknown[];
    readonly waterCues?: readonly unknown[];
    readonly elementFacts?: readonly unknown[];
    readonly waterLevels?: readonly unknown[];
    readonly self?: unknown;
    readonly elements?: readonly unknown[];
  }
}
export const elementsGuestFamily: GuestFamily<"elements"> = {
  id: "elements",
  answered({ value }) {
    return Array.isArray(value.elementOutcomes)
      ? { elementOutcomes: value.elementOutcomes }
      : undefined;
  },
  look: {
    fields: {
      fireCues: {
        order: 36,
        value: ({ fireCues }) =>
          Array.isArray(fireCues)
            ? list(fireCues).map(({ cue, exit }) => ({ cue, exit }))
            : undefined,
      },
      waterCues: {
        order: 36,
        value: ({ waterCues }) =>
          Array.isArray(waterCues)
            ? list(waterCues).map(({ cue, exit }) => ({ cue, exit }))
            : undefined,
      },
      elementFacts: {
        order: 36,
        value: ({ elementFacts }) =>
          Array.isArray(elementFacts)
            ? list(elementFacts).map(({ subject, fact, value, senses, words }) => ({
                subject,
                fact,
                value,
                senses,
                words,
              }))
            : undefined,
      },
      waterLevels: {
        order: 36,
        value: ({ waterLevels }) =>
          Array.isArray(waterLevels)
            ? list(waterLevels).map(({ level, description }) => ({ level, description }))
            : undefined,
      },
      self: { order: 37, value: (seen) => seen.self },
      elements: {
        order: 36,
        value: ({ elements }) =>
          Array.isArray(elements)
            ? list(elements).map(({ id, heat, wetness, ash, holds, amount }) => ({
                id,
                heat,
                wetness,
                ash,
                holds,
                amount,
              }))
            : undefined,
      },
    },
  },
  commons: {
    order: 90,
    actions: {
      pour: { fields: ["objectId"], optional: ["into"] },
      hold: { fields: ["objectId", "targetId"], optional: ["confirm"] },
    },
    description:
      "; pour a carried holder (objectId) onto the ground or into another thing (into), or hold a carried flame (objectId) to a thing (targetId)",
  },
};
