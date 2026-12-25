import type { GuestFamily } from "../family.js";
import { list } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    owning: true;
  }
  interface GuestLook {
    /** Whose each thing here is: one left out is nobody's. */
    readonly owners?: readonly {
      readonly id: unknown;
      readonly name: unknown;
      readonly whose: unknown;
      readonly by: unknown;
      readonly yours?: unknown;
      readonly allowed?: unknown;
      readonly lapsesAt?: unknown;
      readonly notice?: unknown;
    }[];
  }
}

export const owningGuestFamily: GuestFamily<"owning"> = {
  id: "owning",
  look: {
    fields: {
      owners: {
        order: 56,
        value: ({ owners }) =>
          Array.isArray(owners)
            ? list(owners).map(({ id, name, whose, by, yours, allowed, lapsesAt, notice }) => ({
                id,
                name,
                whose,
                by,
                ...(yours !== undefined && { yours }),
                ...(allowed !== undefined && { allowed }),
                ...(lapsesAt !== undefined && { lapsesAt }),
                ...(notice !== undefined && { notice }),
              }))
            : undefined,
      },
    },
  },
  commons: {
    actions: {
      "own-claim": { order: 260, fields: ["objectId"] },
      "own-keep": { order: 270, fields: ["objectId"] },
      "own-release": { order: 280, fields: ["objectId"] },
      "own-allow": { order: 290, fields: ["objectId", "to"] },
      "own-disallow": { order: 300, fields: ["objectId", "to"] },
    },
    description: {
      order: 50,
      text: "; or say whose a thing is (`objectId`): claim one in your hands that is nobody's, tend that claim, give it up, or let someone here (`to`) do as they like with a thing of yours, or no longer let them. Harm to what `owners` says is another's needs their yes",
    },
  },
};
