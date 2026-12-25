import { commonsVisitorMap, visitorDark } from "@clockgrove/kernel";
import type { LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    commons: true;
  }
  interface LookFields {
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
  // Built rooms, their exits and closures, as this persona's moves read them.
  map: {
    order: 20,
    see: (map, { state: { commons, simulationTime }, personaId, anchor }) =>
      commonsVisitorMap(map, commons, personaId, simulationTime, anchor ?? undefined),
  },
  looks: [
    {
      order: 50,
      show({ view, state, sight: { policy, observer } }) {
        // Made objects are local things: the dark hides them as it hides the room's entities.
        const made =
          policy.commons && !visitorDark(policy, view.spaceId, state, observer.senses)
            ? (state.commons?.objects ?? [])
                .filter(({ spaceId }) => spaceId === view.spaceId)
                .map(({ objectId, name, description }) => ({ id: objectId, name, description }))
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
