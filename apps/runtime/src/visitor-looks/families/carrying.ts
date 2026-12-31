import { publicVisitorInventory } from "@clockgrove/application";
import { handsOnWays, personaHolder, visitorKey } from "@clockgrove/domain";
import {
  carryingFor,
  LOAD_WORDS,
  type Load,
  type LoadBand,
  playerAbilities,
  playerMap,
  UNITS_PER_HAND,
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
    readonly abilities: ReturnType<typeof playerAbilities>;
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

function loadWords(load: Load, reserved: number) {
  if (!reserved) return LOAD_WORDS[load.band];
  const support =
    reserved === 1 ? "You have one hand on a way." : `You have ${reserved} hands on ways.`;
  const full = load.units >= load.body.hands * UNITS_PER_HAND;
  return [
    load.units || load.felt ? LOAD_WORDS[load.band] : "",
    support,
    full ? "You have no hands free." : "",
  ]
    .filter(Boolean)
    .join(" ");
}

export const carryingLookFamily: LookFamily<"carrying"> = {
  id: "carrying",
  map: { order: 5, see: (policy, { identity, state }) => playerMap(policy, state, identity) },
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
        const holder = personaHolder(observer.personaId);
        const reserved = handsOnWays(state, holder);
        const capacity = carryingFor(policy, state, holder, undefined, reserved);
        const load =
          capacity.checked && (reserved || held.length || capacity.shared.length)
            ? capacity.load(held)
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
          ...(policy.bodies && { abilities: playerAbilities(policy, state, visitor) }),
          ...(gifts.length && { gifts }),
          ...(policy.carrying && { loadGrams: load?.mass ?? 0 }),
          ...(held.length && { carried: livingLook(read).carried }),
          ...(load &&
            (reserved || load.units || load.felt) && {
              load: { band: load.band, words: loadWords(load, reserved) },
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
