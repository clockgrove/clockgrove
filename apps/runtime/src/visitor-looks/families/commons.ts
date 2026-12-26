import { commonsClaimsOf } from "@clockgrove/domain";
import { commonsVisitorMap, isSightless, UNSEEN, visitorDark } from "@clockgrove/kernel";
import { lapseNotice } from "@clockgrove/simulator";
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
    see: (map, { state: { commons, simulationTime }, personaId, anchor }) =>
      commonsVisitorMap(map, commons, personaId, simulationTime, anchor ?? undefined),
  },
  looks: [
    {
      order: 5,
      show({ state, visitor: { personaId }, sight: { policy } }) {
        const claims = commonsClaimsOf(state, personaId).map((claim) => {
          const name = policy.spaces.find(({ id }) => id === claim.id)?.name ?? "your place";
          const notice = lapseNotice(claim, name, state.simulationTime);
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
      show({ view, state, sight: { policy, observer } }) {
        // Made objects are local things: the dark hides them as it hides the room's entities.
        const made =
          policy.commons && !visitorDark(policy, view.spaceId, state, observer.senses)
            ? (state.commons?.objects ?? [])
                .filter(({ spaceId }) => spaceId === view.spaceId)
                .map(({ objectId, name, description }) => ({
                  id: objectId,
                  name,
                  description: isSightless(policy) ? UNSEEN : description,
                }))
                .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
            : [];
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
