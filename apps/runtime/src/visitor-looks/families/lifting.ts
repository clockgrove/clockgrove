import { type Holder, openLifts, personaHolder, sameHolder } from "@clockgrove/domain";
import {
  identifiableItem,
  pendingLift,
  remembersVisitorExit,
  sensesOf,
  visitorBodySenses,
  visitorDark,
  visitorItem,
  visitorItemById,
  visitorsOf,
} from "@clockgrove/kernel";
import { actsOf, type LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    lifting: true;
  }
  interface LookFields {
    readonly wayHelp: readonly {
      readonly help: string;
      readonly exit: string;
      readonly state: string;
      readonly personId?: string;
      readonly personName?: string;
    }[];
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
  acts({ installed: { policy }, state, visitor, authorization }) {
    const { personaId } = visitor;
    const isSelf = (one: Holder) => sameHolder(one, personaHolder(personaId));
    const lifts = openLifts(state);
    const visitors = visitorsOf(state);
    const body = visitors.body({ ...visitor, principalId: authorization.principalId });
    const here = body?.spaceId;
    const support = state.waySupport?.filter((one) => one.spaceId === here) ?? [];
    const room = here ? policy.spaces.find((room) => room.id === here) : undefined;
    const ways =
      room?.exits.filter((exit) => {
        if (!here || !(exit.way?.high || exit.way?.steady)) return false;
        const senses = sensesOf(visitors, body);
        return (
          exit.lit ||
          !visitorDark(policy, here, state, senses) ||
          remembersVisitorExit(policy, { personaId, senses }, room, exit)
        );
      }) ?? [];
    const held = support.some((one) => one.by === personaId || (one.agreed && isSelf(one.helper)));
    return [
      ...(ways.some((e) => e.way?.high) ? actsOf("leg-up") : []),
      ...(ways.some((e) => e.way?.steady) ? actsOf("steady", "hold-open") : []),
      ...support.flatMap((one) =>
        !one.agreed && isSelf(one.helper)
          ? ["accept", "decline"].map((kind) => ({ kind, help: one.help }))
          : [],
      ),
      ...(policy.mobility ? actsOf("lift") : []),
      ...(lifts.some(({ asked }) => asked.some(isSelf))
        ? ["accept", "decline"].map((kind) => ({ kind, help: "lift" }))
        : []),
      ...(held || lifts.some(({ bearers }) => bearers.some(isSelf)) ? actsOf("let-go") : []),
    ];
  },
  looks: [
    {
      order: 74,
      show({ view, state, person, visitor: { personaId }, sight: { policy, observer } }) {
        const self = personaHolder(personaId);
        const isSelf = (one: Holder) => sameHolder(one, self);
        const lit =
          visitorBodySenses(policy).includes("sight") &&
          !visitorDark(policy, view.spaceId, state, observer.senses);
        const seen = (id: string) => {
          const item = visitorItemById(policy, id);
          return item && visitorItem(policy, observer, item, lit);
        };
        const lifts = openLifts(state).flatMap((lift) => {
          const { objectId, people, bearers, asked, up } = lift;
          const unknown = asked.some(isSelf) && !identifiableItem(policy, observer, objectId, lit);
          const thing = unknown
            ? { id: pendingLift(lift, self), name: "something" }
            : seen(objectId);
          const inIt = [...bearers, ...asked].some(isSelf);
          const here = state.entities.some(
            (one) => one.objectId === objectId && one.spaceId === view.spaceId,
          );
          // A request gives a way to answer. Only bearers have a hand on the load.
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
                  return [{ id, name: unknown ? "Someone" : name }];
                }
                if (unknown) return [];
                const character = seen(one.objectId);
                return character ? [{ id: character.id, name: character.name }] : [];
              }),
            },
          ];
        });
        const wayHelp = (state.waySupport ?? []).flatMap(
          ({ spaceId, by, helper, help, exit, agreed }) => {
            if (spaceId !== view.spaceId || !(by === personaId || isSelf(helper))) return [];
            const other = isSelf(helper) ? personaHolder(by) : helper;
            const participant =
              other.kind === "persona" ? person(other.personaId) : seen(other.objectId);
            return [
              {
                help,
                exit,
                state: isSelf(helper)
                  ? agreed
                    ? "helping"
                    : "asked"
                  : agreed
                    ? "ready"
                    : "waiting",
                ...(participant && { personId: participant.id, personName: participant.name }),
              },
            ];
          },
        );
        return { ...(lifts.length && { lifts }), ...(wayHelp.length && { wayHelp }) };
      },
    },
  ],
};
