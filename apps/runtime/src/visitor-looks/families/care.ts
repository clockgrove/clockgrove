import { careOffers } from "@clockgrove/application";
import { playerCondition, visitorHandle, visitorItemById, visitorsOf } from "@clockgrove/kernel";
import { livingLook } from "../../visitor-look.js";
import { behaviorPolicy } from "../../visitor-plot.js";
import type { LookFamily } from "../family.js";
import { peopleHere } from "../people.js";

type Condition = NonNullable<ReturnType<typeof playerCondition>>;
declare module "../family.js" {
  interface LookFamilies {
    care: true;
  }
  interface LookFields {
    readonly condition: Omit<Condition, "worn"> & { worn: string[]; text: string };
    readonly care: readonly { act: { kind: string }; says: string }[];
  }
}

function feeling(condition: Condition) {
  const feelings = [
    condition.hungry ? "hungry" : "fed",
    condition.thirsty ? "thirsty" : "hydrated",
    condition.wet ? "wet" : "dry",
    condition.cold ? "cold" : condition.warm ? "warm" : "comfortable",
    condition.ill ? "ill" : "free of illness",
    condition.injured ? "hurt" : "unhurt",
    condition.tired ? "tired" : "rested",
  ];
  const changes = condition.thresholds.map(
    ({ need, entered, at }) => `At ${at} ms you ${entered ? "became" : "stopped being"} ${need}.`,
  );
  return [
    `You feel ${feelings.join(", ")}.`,
    ...(condition.fatal
      ? ["Your health has fallen to zero."]
      : condition.critical
        ? ["Your health is critical."]
        : []),
    ...changes,
  ].join(" ");
}

export const careLookFamily: LookFamily<"care"> = {
  id: "care",
  looks: [
    {
      order: 72,
      async show(look) {
        const {
          state,
          visitor,
          authorization,
          sight: { policy, observer },
          resources,
          view,
        } = look;
        if (look.guest && !look.playingGuest) return {};
        if (!policy.playerNeeds) {
          return policy.tiredness?.warm && look.playingGuest && look.clockPolicy?.time === "play"
            ? { care: [{ act: { kind: "rest" }, says: "rest" }] }
            : {};
        }
        const act = {
          ...visitor,
          principalId: authorization.principalId,
          spaceId: view.spaceId,
          senses: observer.senses,
        };
        const body = visitorsOf(state).body(act);
        const behavior = body?.needs && behaviorPolicy(resources);
        const condition = behavior && playerCondition(state, behavior, act);
        if (!condition) return {};
        const { shown, inView } = livingLook(look);
        const worn = condition.worn.flatMap((id) => shown.get(id)?.id ?? []);
        const personal = { condition: { ...condition, worn, text: feeling(condition) } };
        if (!look.playingGuest || body?.needs?.diedBy || body?.steppedOut) return personal;
        const things = [...shown].flatMap(([id, thing]) => {
          const item = visitorItemById(policy, id);
          const seen = inView.get(id);
          return seen?.held && item && visitorHandle(policy, item) === thing.id
            ? [{ ...thing, held: true, entity: seen.entity, objectId: seen.entity.objectId }]
            : [];
        });
        const people = (await peopleHere(look, true)).map(look.person);
        const care = careOffers({
          act,
          state,
          policy,
          things,
          people,
          personaId: visitor.personaId,
        }).map(({ act, says }) => ({ act, says }));
        if (look.clockPolicy?.time === "play") care.push({ act: { kind: "rest" }, says: "rest" });
        if (
          condition.fatal &&
          "game" in policy &&
          policy.game &&
          typeof policy.game === "object" &&
          "harm" in policy.game &&
          policy.game.harm === true
        )
          care.push({ act: { kind: "fatal" }, says: "take the fatal step" });
        return { ...personal, care };
      },
    },
  ],
};
