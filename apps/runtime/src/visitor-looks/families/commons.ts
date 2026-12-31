import { sentenceName } from "@clockgrove/contracts";
import { commonsClaimsOf, commonsSettings, recipeAllowance } from "@clockgrove/domain";
import { commonsVisitorMap, commonsVoteReason, visitorRoomSight } from "@clockgrove/kernel";
import { lapseNotice } from "@clockgrove/simulator";
import { livingLook } from "../../visitor-look.js";
import { actsOf, type LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    commons: true;
  }
  interface LookFields {
    readonly writers: import("../../guest-citations.js").WritingSources;
    readonly recipeLimits: readonly {
      recipeId: string;
      name: string;
      remaining: number;
      renewsAt: string;
    }[];
    /** The visitor's own spaces whose claims lapse untended, each with its notice once it is due. */
    readonly claims: readonly {
      spaceId: string;
      name: string;
      lapsesAt: string;
      notice?: string;
    }[];
    /** In a world with commons: the objects visitors made in this space, by id. */
    readonly made: readonly { id: string; name: string; description: string }[];
    readonly settings: ReturnType<typeof commonsSettings>;
    /** Open proposals across the world, with the ids a vote names. */
    readonly proposals: readonly {
      id: string;
      settingId: string;
      optionId: string;
      yes: number;
      no: number;
      closesAt: string;
      needed: number;
      eligible: boolean;
      reason?: string;
    }[];
  }
}

export const commonsLookFamily: LookFamily<"commons"> = {
  id: "commons",
  acts({ installed: { policy }, state, visitor: { personaId }, roles }) {
    const rules = policy.commons;
    if (!rules) return [];
    const builder = roles.some((role) => rules.builderRoles.includes(role));
    const resident = roles.some((role) => rules.residentRoles.includes(role));
    // Even without the builder role, a co-owner may release their share.
    const mine = (state.commons?.owners ?? []).filter(({ personaIds }) =>
      personaIds.includes(personaId),
    );
    const rooms = new Set(state.commons?.rooms.map(({ spaceId }) => spaceId));
    return [
      ...(builder && rules.claimable.length ? actsOf("claim") : []),
      ...(builder && mine.length ? actsOf("keep") : []),
      ...(builder && mine.length && rules.lots.length ? actsOf("build") : []),
      ...mine.flatMap(({ spaceId }) =>
        [
          "release",
          "exclude",
          "unexclude",
          ...(builder ? ["share"] : []),
          ...(builder && rooms.has(spaceId) ? ["describe", "access"] : []),
        ].map((kind) => ({ kind, spaceId })),
      ),
      ...(resident && rules.recipes.length ? actsOf("make", "name") : []),
      ...(resident && rules.settings.length ? actsOf("propose") : []),
      ...(resident
        ? (state.commons?.proposals ?? []).map(({ proposalId }) => ({ kind: "vote", proposalId }))
        : []),
    ];
  },
  // Built rooms, their exits and closures, as this persona's moves read them.
  map: {
    order: 20,
    see: (map, { state: { commons, simulationTime }, identity: { personaId }, anchor }) =>
      commonsVisitorMap(map, commons, personaId, simulationTime, anchor ?? undefined),
  },
  looks: [
    {
      order: 5,
      show({ state, visitor: { personaId }, sight: { policy, observer } }) {
        const claims = commonsClaimsOf(state, personaId).map((claim) => {
          const sight = visitorRoomSight(policy, claim.id, state, observer.senses);
          const place = sight.visible
            ? (policy.spaces.find(({ id }) => id === claim.id) ?? { name: "your place" })
            : { name: sight.unseenName };
          const { name } = place;
          const notice = lapseNotice(claim, sentenceName(place), state.simulationTime);
          return {
            spaceId: claim.id,
            name,
            lapsesAt: claim.deadline.toString(),
            ...(notice && { notice }),
          };
        });
        return claims.length > 0 ? { claims } : {};
      },
    },
    {
      order: 50,
      show(look) {
        const { made } = livingLook(look);
        const {
          state,
          visitor: { personaId },
          roles,
          sight: {
            policy: { commons },
          },
        } = look;
        const recipeLimits =
          commons && roles?.some((role) => commons.residentRoles.includes(role))
            ? commons.recipes.flatMap((recipe) => {
                const allowance = recipeAllowance(recipe, state, personaId);
                return allowance
                  ? [
                      {
                        recipeId: recipe.id,
                        name: recipe.name,
                        remaining: allowance.remaining,
                        renewsAt: String(allowance.renewsAt),
                      },
                    ]
                  : [];
              })
            : [];
        const { rooms, objects } = state.commons ?? {};
        const room = rooms?.find((room) => room.spaceId === look.view.spaceId);
        const shown = new Set(made.map((item) => item.id));
        const authors =
          objects?.flatMap((item) =>
            shown.has(item.objectId) && item.descriptionBy
              ? [[item.objectId, item.descriptionBy] as const]
              : [],
          ) ?? [];
        return {
          ...((room?.descriptionBy || authors.length) && {
            writers: {
              ...(room?.descriptionBy && { place: room.descriptionBy }),
              ...(authors.length && { made: Object.fromEntries(authors) }),
            },
          }),
          ...(made.length > 0 && { made }),
          ...(recipeLimits.length && { recipeLimits }),
          ...(room && {
            description: look.view.description,
          }),
        };
      },
    },
    {
      order: 60,
      show({ state, visitor, roles = [], sight: { policy } }) {
        const settings = commonsSettings(policy.commons, state.commons);
        const proposals = (state.commons?.proposals ?? []).map((proposal) => {
          const { proposalId, settingId, optionId, yes, no, closesAt, needed } = proposal;
          const reason = commonsVoteReason(
            policy.commons!,
            state.commons!,
            {
              personaId: visitor.personaId,
              roles,

              now: state.simulationTime,
              visitors: state.visitors ?? [],
            },
            proposal,
          );
          return {
            id: proposalId,
            settingId,
            optionId,
            yes: yes.length,
            no: no.length,
            closesAt,
            needed,
            eligible: !reason,
            ...(reason && { reason }),
          };
        });
        return {
          ...(settings.length > 0 && { settings }),
          ...(proposals.length > 0 && { proposals }),
        };
      },
    },
  ],
};
