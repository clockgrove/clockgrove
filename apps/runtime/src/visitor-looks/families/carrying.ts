import { publicVisitorInventory } from "@clockgrove/application";
import { borneBy, personaHolder, visitorKey } from "@clockgrove/domain";
import {
  bodyOf,
  carriedLoad,
  LOAD_WORDS,
  type LoadBand,
  VISITOR_BODY_KIND,
  visitorDark,
  visitorInventory,
  visitorItem,
  visitorItemById,
} from "@clockgrove/kernel";
import { type LivingScene, livingLook } from "../../visitor-look.js";
import { actsOf, type LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    carrying: true;
  }
  interface LookFields {
    readonly gifts: readonly {
      id: string;
      incoming: boolean;
      personId: string;
      personName: string;
      name?: string;
    }[];
    readonly load: { band: LoadBand; words: string };
    readonly carried: LivingScene["carried"];
    readonly loadGrams: number;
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
      show: (read) => {
        const {
          view,
          state,
          person,
          visitor,
          authorization,
          sight: { policy, possessions, observer },
        } = read;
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
        const key = visitorKey({ ...visitor, principalId: authorization.principalId });
        const gifts = (state.gifts ?? []).flatMap((g) => {
          const incoming = visitorKey(g.to) === key;
          if (g.spaceId !== view.spaceId || (!incoming && visitorKey(g.from) !== key)) return [];
          const who = person((incoming ? g.from : g.to).personaId);
          const item = visitorItemById(policy, g.objectId);
          const shown =
            item &&
            visitorItem(
              policy,
              observer,
              item,
              !visitorDark(policy, view.spaceId, state, observer.senses),
            );
          return [
            {
              id: g.id,
              incoming,
              personId: who.id,
              personName: who.name,
              ...(shown && { name: shown.name }),
            },
          ];
        });
        return {
          ...(gifts.length && { gifts }),
          ...(policy.carrying && { loadGrams: load?.mass ?? 0 }),
          ...(held.length && { carried: livingLook(read).carried }),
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
