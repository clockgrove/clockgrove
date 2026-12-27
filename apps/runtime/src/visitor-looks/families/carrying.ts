import { publicVisitorInventory } from "@clockgrove/application";
import { borneBy, personaHolder } from "@clockgrove/domain";
import {
  bodyOf,
  carriedLoad,
  LOAD_WORDS,
  type LoadBand,
  VISITOR_BODY_KIND,
  visitorInventory,
} from "@clockgrove/kernel";
import { actsOf, type LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    carrying: true;
  }
  interface LookFields {
    readonly load: { band: LoadBand; words: string };
    readonly inventory: readonly string[];
  }
}

export const carryingLookFamily: LookFamily<"carrying"> = {
  id: "carrying",
  // Whom to ask, and to do what, is told by the same rules as doing it oneself.
  acts: ({ installed: { policy } }) =>
    policy.mobility
      ? [
          ...actsOf("carry", "use", "ask"),
          ...(policy.mobility.archetypes.some((item) => item.container)
            ? actsOf("put", "take-out")
            : []),
        ]
      : [],
  looks: [
    {
      order: 70,
      show: ({ view, state, sight: { policy, possessions, observer } }) => {
        const held = visitorInventory(possessions, observer.personaId);
        const shared = policy.carrying && borneBy(state, personaHolder(observer.personaId));
        const load =
          policy.carrying && (held.length || shared)
            ? carriedLoad(
                policy,
                state,
                bodyOf(policy, VISITOR_BODY_KIND),
                held,
                shared ? [shared.objectId] : [],
              )
            : undefined;
        return {
          ...(load &&
            (load.units || load.felt) && {
              load: { band: load.band, words: LOAD_WORDS[load.band] },
            }),
          ...((policy.mobility || policy.games?.some((game) => game.starts)) && {
            inventory: publicVisitorInventory(
              policy,
              { state, possessions },
              view.spaceId,
              observer,
            ),
          }),
        };
      },
    },
  ],
};
