import {
  type Holder,
  invitation,
  openLifts,
  personaHolder,
  sameHolder,
  visitorKey,
} from "@clockgrove/domain";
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
import { recognisesVisitorsAt } from "../../scene-perceptions.js";
import { actsOf, type Look, type LookFamily, type LookFields } from "../family.js";

type Participant = { readonly id: string; readonly name: string };
type HelpAction =
  | { readonly kind: "let-go" }
  | {
      readonly kind: "accept" | "decline";
      readonly help: string;
      readonly personId: string;
      readonly exit?: string;
      readonly objectId?: string;
    };
const release = [{ kind: "let-go" }] as const;
const replies = (
  personId: string,
  help: string,
  target: { exit: string } | { objectId: string },
): HelpAction[] =>
  (["accept", "decline"] as const).map((kind) => ({ kind, personId, help, ...target }));

declare module "../family.js" {
  interface LookFamilies {
    lifting: true;
  }
  interface LookFields {
    readonly holdsFor: readonly {
      readonly holdId: string;
      readonly agreed: boolean;
      readonly asker: Participant;
      readonly helper?: Participant;
      readonly name?: string;
    }[];
    readonly wayHelp: readonly {
      readonly actions: readonly HelpAction[];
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
      readonly bearers: readonly Participant[];
      readonly asked?: readonly Participant[];
      readonly askedBy?: Participant;
      readonly actions: readonly HelpAction[];
    }[];
  }
}

type LiftView = Pick<Look, "state" | "person" | "introductions"> & {
  view: Pick<Look["view"], "spaceId">;
  visitor: Pick<Look["visitor"], "personaId" | "worldMembershipId">;
  authorization: Pick<Look["authorization"], "principalId">;
  resources: Pick<Look["resources"], "resources">;
  sight: Pick<Look["sight"], "policy" | "observer">;
};

export const liftingLookFamily: Omit<LookFamily<"lifting">, "looks"> & {
  readonly looks: readonly { order: number; show(view: LiftView): Partial<LookFields> }[];
} = {
  id: "lifting",
  acts({ installed: { policy }, state, visitor, authorization }) {
    const { personaId } = visitor;
    const isSelf = (one: Holder) => sameHolder(one, personaHolder(personaId));
    const lifts = openLifts(state);
    const visitors = visitorsOf(state);
    const body = visitors.body({ ...visitor, principalId: authorization.principalId });
    const here = body?.spaceId;
    const support =
      state.waySupport?.filter(
        (one) => one.spaceId === here || one.by === personaId || one.agreed,
      ) ?? [];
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
    const held =
      state.entities.some((item) => item.heldFor === personaId) ||
      support.some((one) => one.by === personaId || (one.agreed && isSelf(one.helper)));
    return [
      ...(ways.some((e) => e.way?.high) ? actsOf("leg-up") : []),
      ...(ways.some((e) => e.way?.steady) ? actsOf("steady", "hold-open") : []),
      ...support.flatMap((one) =>
        !one.agreed && isSelf(one.helper)
          ? ["accept", "decline"].map((kind) => ({ kind, help: one.help }))
          : [],
      ),
      ...(policy.mobility ? actsOf("lift") : []),
      ...(policy.mobility && policy.entities.some(({ manner }) => manner?.heeds?.includes("hold"))
        ? actsOf("hold-for")
        : []),
      ...(lifts.some(({ asked }) => asked.some(isSelf))
        ? ["accept", "decline"].map((kind) => ({ kind, help: "lift" }))
        : []),
      ...(held || lifts.some(({ bearers }) => bearers.some(isSelf)) ? actsOf("let-go") : []),
    ];
  },
  looks: [
    {
      order: 74,
      show({
        view,
        state,
        resources,
        person,
        introductions,
        visitor,
        authorization,
        sight: { policy, observer },
      }: LiftView) {
        if (!state.lifts && !state.waySupport && !state.holdsFor) return {};
        const { personaId } = visitor;
        const self = personaHolder(personaId);
        const isSelf = (one: Holder) => sameHolder(one, self);
        const lit =
          visitorBodySenses(policy).includes("sight") &&
          !visitorDark(policy, view.spaceId, state, observer.senses);
        const recognise =
          lit && recognisesVisitorsAt(state, resources, view.spaceId, personaId, "sight");
        const seen = (id: string) => {
          const item = visitorItemById(policy, id);
          return item && visitorItem(policy, observer, item, lit);
        };
        const participant = (one: Holder): Participant | undefined => {
          if (one.kind === "persona") {
            const { id, name } = person(one.personaId);
            return {
              id,
              name: recognise || isSelf(one) || introductions?.has(id) ? name : "Someone",
            };
          }
          const character = identifiableItem(policy, observer, one.objectId, lit);
          return character && { id: character.id, name: character.name };
        };
        const key = visitorKey({ ...visitor, principalId: authorization.principalId });
        const holdsFor = (state.holdsFor ?? []).flatMap((h) => {
          if (visitorKey(h.asker) !== key && (!h.player || visitorKey(h.player) !== key)) return [];
          const named = (id: string) => {
            const { id: publicId, name } = person(id);
            return { id: publicId, name };
          };
          const helper =
            h.helper.kind === "persona" ? named(h.helper.personaId) : participant(h.helper);
          const thing = seen(h.objectId);
          return [
            {
              holdId: h.id,
              agreed: h.agreed,
              asker: named(h.asker.personaId),
              ...(helper && { helper }),
              ...(thing && { name: thing.name }),
            },
          ];
        });
        const participants = (people: readonly Holder[]) =>
          people.flatMap((one) => participant(one) ?? []);
        const lifts = openLifts(state).flatMap((lift) => {
          const { objectId, people, bearers, asked, up } = lift;
          const ask = invitation(lift, self);
          const askedBy =
            ask &&
            (participant(ask.by) ?? {
              id: pendingLift(lift, self),
              name: "Someone",
            });
          const unknown = !identifiableItem(policy, observer, objectId, lit);
          const thing = unknown
            ? { id: ask ? pendingLift(lift, self) : "shared-load", name: "something" }
            : seen(objectId);
          const inIt = [...bearers, ...asked].some(isSelf);
          const here = state.entities.some(
            (one) => one.objectId === objectId && one.spaceId === view.spaceId,
          );
          // A request gives a way to answer. Only bearers have a hand on the load.
          if (!here || !thing || !(inIt || (up && recognise))) return [];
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
              bearers: participants(bearers),
              ...(askedBy && { askedBy }),
              ...(bearers.some(isSelf) && asked.length && { asked: participants(asked) }),
              actions: askedBy
                ? replies(askedBy.id, "lift", { objectId: thing.id })
                : bearers.some(isSelf)
                  ? release
                  : [],
            },
          ];
        });
        const room = policy.spaces.find((one) => one.id === view.spaceId);
        const wayHelp = (state.waySupport ?? []).flatMap(
          ({ spaceId, by, helper, help, exit: name, reply, agreed }) => {
            if (by !== personaId && !(isSelf(helper) && (agreed || spaceId === view.spaceId)))
              return [];
            const other = isSelf(helper) ? personaHolder(by) : helper;
            const who = participant(other);
            const way = spaceId === view.spaceId && room?.exits.find((one) => one.name === name);
            const known =
              by === personaId ||
              (room &&
                way &&
                (lit ||
                  (way.lit && visitorBodySenses(policy).includes("sight")) ||
                  remembersVisitorExit(policy, observer, room, way)));
            const exit = known ? name : (reply ?? "a way");
            return [
              {
                help,
                exit,
                actions: isSelf(helper) && !agreed ? replies(by, help, { exit }) : release,
                state: isSelf(helper)
                  ? agreed
                    ? "helping"
                    : "asked"
                  : agreed
                    ? "ready"
                    : "waiting",
                ...(who && { personId: who.id, personName: who.name }),
              },
            ];
          },
        );
        return {
          ...(holdsFor.length && { holdsFor }),
          ...(lifts.length && { lifts }),
          ...(wayHelp.length && { wayHelp }),
        };
      },
    },
  ],
};
