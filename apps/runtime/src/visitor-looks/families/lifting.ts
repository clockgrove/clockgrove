import { type Holder, openLifts, personaHolder, sameHolder } from "@clockgrove/domain";
import { visitorDark, visitorItem, visitorItemById } from "@clockgrove/kernel";
import { actsOf, type LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    lifting: true;
  }
  interface LookFields {
    /**
     * What people here lift together: `carrying` once as many hold it as it takes, `asked` when this
     * visitor may accept or decline it, else `waiting` for the others' answers.
     */
    readonly lifts: readonly {
      readonly objectId: string;
      readonly name: string;
      readonly state: "carrying" | "asked" | "waiting";
      /** How many it takes. */
      readonly people: number;
      readonly bearers: readonly { readonly id: string; readonly name: string }[];
    }[];
  }
}

export const liftingLookFamily: LookFamily<"lifting"> = {
  id: "lifting",
  acts({ installed: { policy }, state, visitor: { personaId } }) {
    const isSelf = (one: Holder) => sameHolder(one, personaHolder(personaId));
    const lifts = openLifts(state);
    return [
      ...(policy.mobility ? actsOf("lift") : []),
      ...(lifts.some(({ asked }) => asked.some(isSelf))
        ? ["accept", "decline"].map((kind) => ({ kind, help: "lift" }))
        : []),
      ...(lifts.some(({ bearers }) => bearers.some(isSelf)) ? actsOf("let-go") : []),
    ];
  },
  looks: [
    {
      order: 74,
      show({ view, state, person, visitor: { personaId }, sight: { policy, observer } }) {
        const self = personaHolder(personaId);
        const isSelf = (one: Holder) => sameHolder(one, self);
        const lit = !visitorDark(policy, view.spaceId, state, observer.senses);
        const seen = (id: string) => {
          const item = visitorItemById(policy, id);
          return item && visitorItem(policy, observer, item, lit);
        };
        const lifts = openLifts(state).flatMap(({ objectId, people, bearers, asked, up }) => {
          const thing = seen(objectId);
          const inIt = [...bearers, ...asked].some(isSelf);
          const here = state.entities.some(
            (one) => one.objectId === objectId && one.spaceId === view.spaceId,
          );
          // Whoever is in it knows of it in the dark; others see only what is lifted.
          if (!here || !thing || !(inIt || (up && lit))) return [];
          return [
            {
              objectId: thing.id,
              name: thing.name,
              state: up
                ? ("carrying" as const)
                : asked.some(isSelf)
                  ? ("asked" as const)
                  : ("waiting" as const),
              people,
              bearers: bearers.flatMap((one) => {
                if (one.kind === "persona") {
                  const { id, name } = person(one.personaId);
                  return [{ id, name }];
                }
                const character = seen(one.objectId);
                return character ? [{ id: character.id, name: character.name }] : [];
              }),
            },
          ];
        });
        return lifts.length > 0 ? { lifts } : {};
      },
    },
  ],
};
