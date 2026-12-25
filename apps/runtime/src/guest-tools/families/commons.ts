import type { GuestFamily } from "../family.js";
import { kind, list, text } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    commons: true;
  }
  interface GuestLook {
    readonly made?: readonly {
      readonly id: unknown;
      readonly name: unknown;
      readonly description: unknown;
    }[];
    /** The visitor's own claims here that lapse untended. */
    readonly claims?: readonly {
      readonly spaceId: unknown;
      readonly name: unknown;
      readonly lapsesAt: unknown;
      readonly notice?: unknown;
    }[];
    readonly proposals?: readonly {
      readonly id: unknown;
      readonly settingId: unknown;
      readonly optionId: unknown;
      readonly yes: unknown;
      readonly no: unknown;
    }[];
  }
}

export const commonsGuestFamily: GuestFamily<"commons"> = {
  id: "commons",
  look: {
    fields: {
      made: {
        order: 40,
        value: ({ made }) =>
          Array.isArray(made)
            ? list(made).map(({ id, name, description }) => ({ id, name, description }))
            : undefined,
      },
      claims: {
        order: 45,
        value: ({ claims }) =>
          Array.isArray(claims)
            ? list(claims).map(({ spaceId, name, lapsesAt, notice }) => ({
                spaceId,
                name,
                lapsesAt,
                ...(notice !== undefined && { notice }),
              }))
            : undefined,
      },
      proposals: {
        order: 50,
        value: ({ proposals }) =>
          Array.isArray(proposals)
            ? list(proposals).map(({ id, settingId, optionId, yes, no }) => ({
                id,
                settingId,
                optionId,
                yes,
                no,
              }))
            : undefined,
      },
    },
  },
  commons: {
    actions: {
      claim: { order: 10, fields: [] },
      keep: { order: 12, fields: [] },
      release: { order: 14, fields: ["spaceId"] },
      build: { order: 20, fields: ["exit", "returnExit", "name", "description"] },
      describe: { order: 30, fields: ["spaceId", "name", "description"] },
      share: { order: 40, fields: ["spaceId", "personaId"] },
      access: { order: 50, fields: ["spaceId", "entry"], optional: ["admit"] },
      make: { order: 60, fields: ["recipeId"] },
      name: { order: 70, fields: ["objectId", "name", "description"] },
      propose: { order: 80, fields: ["settingId", "optionId"] },
      vote: { order: 90, fields: ["proposalId", "choice"] },
    },
    schemas: {
      entry: kind("open", "invited"),
      choice: kind("yes", "no"),
      admit: { type: "array", items: text },
    },
    description: {
      order: 10,
      text: " claim a plot or a room no one owns, tend the claim you stand in (`keep`), give one up (`release`), build rooms on its lots from a space you own, describe them and set who may enter, make things from the town's materials by recipe and name them, propose and vote on settings such as the market's hours",
    },
  },
};
