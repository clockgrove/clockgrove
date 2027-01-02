import type { GuestFamily } from "../family.js";
import { kind, list, text } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    commons: true;
  }
  interface GuestLook {
    readonly recipeLimits?: readonly {
      recipeId: unknown;
      name: unknown;
      remaining: unknown;
      renewsAt: unknown;
    }[];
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
    readonly settings?: readonly {
      readonly settingId: unknown;
      readonly name: unknown;
      readonly optionId: unknown;
      readonly label: unknown;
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
      recipeLimits: {
        order: 41,
        value: ({ recipeLimits }) =>
          Array.isArray(recipeLimits)
            ? list(recipeLimits).map(({ recipeId, name, remaining, renewsAt }) => ({
                recipeId,
                name,
                remaining,
                renewsAt,
              }))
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
      settings: {
        order: 49,
        value: ({ settings }) =>
          Array.isArray(settings)
            ? list(settings).map(({ settingId, name, optionId, label }) => ({
                settingId,
                name,
                optionId,
                label,
              }))
            : undefined,
      },
      proposals: {
        order: 50,
        value: ({ proposals }) =>
          Array.isArray(proposals)
            ? list(proposals).map(
                ({ id, settingId, optionId, yes, no, closesAt, needed, eligible, reason }) => ({
                  id,
                  settingId,
                  optionId,
                  yes,
                  no,
                  closesAt,
                  needed,
                  eligible,
                  ...(reason !== undefined && { reason }),
                }),
              )
            : undefined,
      },
    },
  },
  commons: {
    order: 10,
    actions: {
      claim: { fields: [] },
      keep: { fields: [] },
      release: { fields: ["spaceId"] },
      build: { fields: ["exit", "returnExit", "name", "description"] },
      describe: { fields: ["spaceId", "name", "description"] },
      share: { fields: ["spaceId", "personaId"] },
      exclude: {
        fields: ["spaceId", "personaId"],
        played: {
          kind: "exclude",
          description:
            "Keep a player out of a place you hold, even if invited. If inside, they go out with their things. Use their name or id as personaId.",
        },
      },
      unexclude: {
        fields: ["spaceId", "personaId"],
        played: {
          kind: "unexclude",
          description:
            "Lift the exclusion of a player from a place you share. The usual entry rules apply again.",
        },
      },
      access: { fields: ["spaceId", "entry"], optional: ["admit"] },
      make: { fields: ["recipeId"] },
      name: { fields: ["objectId", "name", "description"] },
      propose: { fields: ["settingId", "optionId"] },
      vote: { fields: ["proposalId", "choice"] },
      "tell-vote": { fields: ["characterId", "proposalId", "optionId"] },
    },
    schemas: {
      entry: kind("open", "invited"),
      choice: kind("yes", "no"),
      admit: { type: "array", items: text },
    },
    description:
      " claim a plot or a room no one owns, tend the claim you stand in (`keep`), give one up (`release`), build rooms on its lots from a space you own, describe them and set who may enter, make things from the world's materials by recipe and name them, propose and vote on settings, tell a resident here which option you prefer (`tell-vote`)",
  },
};
