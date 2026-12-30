import { sentenceName } from "@clockgrove/contracts";
import { commonsClaimsOf } from "@clockgrove/domain";
import { commonsVisitorMap, visitorRoomSight } from "@clockgrove/kernel";
import { lapseNotice } from "@clockgrove/simulator";
import { livingLook } from "../../visitor-look.js";
import { actsOf, type LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    commons: true;
  }
  interface LookFields {
    /** The visitor's own spaces whose claims lapse untended, each with its notice once it is due. */
    readonly claims: readonly {
      spaceId: string;
      name: string;
      lapsesAt: string;
      notice?: string;
    }[];
    /** In a world with commons: the objects visitors made in this space, by id. */
    readonly made: readonly { id: string; name: string; description: string }[];
    /** In a world with commons: the open proposals, town-wide, with the ids a vote names. */
    readonly proposals: readonly {
      id: string;
      settingId: string;
      optionId: string;
      yes: number;
      no: number;
    }[];
  }
}

export const commonsLookFamily: LookFamily<"commons"> = {
  id: "commons",
  acts({ installed: { policy }, state, visitor: { personaId } }) {
    if (!policy.commons) return [];
    const mine = commonsClaimsOf(state, personaId).map(({ id }) => id);
    return [
      ...actsOf("claim", "make", "name", "propose"),
      ...(mine.length > 0 ? actsOf("keep", "build") : []),
      ...mine.flatMap((spaceId) =>
        ["release", "describe", "share", "access"].map((kind) => ({ kind, spaceId })),
      ),
      ...(state.commons?.proposals ?? []).map(({ proposalId }) => ({ kind: "vote", proposalId })),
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
        return made.length > 0 ? { made } : {};
      },
    },
    {
      order: 60,
      show({ state, sight: { policy } }) {
        // Proposals are the town's business, open to every resident wherever they stand.
        const proposals = policy.commons
          ? (state.commons?.proposals ?? []).map(
              ({ proposalId, settingId, optionId, yes, no }) => ({
                id: proposalId,
                settingId,
                optionId,
                yes: yes.length,
                no: no.length,
              }),
            )
          : [];
        return proposals.length > 0 ? { proposals } : {};
      },
    },
  ],
};
