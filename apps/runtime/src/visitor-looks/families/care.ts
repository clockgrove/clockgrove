import { careOffers, fatalScene } from "@clockgrove/application";
import {
  canOfferMatter,
  playerCondition,
  type VisitorMap,
  visitorHandle,
  visitorItemById,
  visitorsOf,
} from "@clockgrove/kernel";
import { readFatalQuestion } from "@clockgrove/persistence";
import { livingLook } from "../../visitor-look.js";
import { behaviorPolicy } from "../../visitor-plot.js";
import { harmActs } from "../care-acts.js";
import type { LookFamily } from "../family.js";
import { peopleHere } from "../people.js";

type Condition = NonNullable<ReturnType<typeof playerCondition>>;
declare module "../family.js" {
  interface LookFamilies {
    care: true;
  }
  interface LookFields {
    readonly condition: Omit<Condition, "worn"> & {
      worn: string[];
      text: string;
      harmQuestion?: string;
      fatalQuestion?: NonNullable<Awaited<ReturnType<typeof readFatalQuestion>>>;
    };
    readonly care: readonly { act: { kind: string }; says: string }[];
  }
}

const HARM_SAYS = {
  present: "agree to harm while present only",
  "including-away": "agree to harm including while away",
  withdraw: "withdraw harm agreement",
} as const;

function harmQuestion(needs: NonNullable<VisitorMap["playerNeeds"]>) {
  const steps = needs.harmSteps;
  if (!steps) return;
  const risks = [
    steps.blow && `a blow from a player or resident costs ${steps.blow}`,
    steps.fall && `a falling object costs ${steps.fall}`,
    steps.collapse && `a collapse costs ${steps.collapse}`,
    steps.deepWater && `deep water costs ${steps.deepWater}`,
    ...(steps.battles ?? []).map((b) => `losing ${b.gameId} costs ${b.loss}`),
  ].filter(Boolean);
  const death =
    (needs.setback ? "you die and wake again" : "death is permanent") +
    (needs.finalDeath ? ". Everyone’s saved points are erased and death cannot be undone" : "");
  return `You can be hurt here. Out of 10000 health, ${risks.join(", ")}. Repeated injuries can take you to zero. At zero, you decide whether to take a fatal step. If you confirm, ${death}. Everyone present must agree. Do you agree to harm while present only, including while away, or neither? Without your agreement these injuries are refused. You can withdraw at any time.`;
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
      playerOnly: true,
      async show(look) {
        const {
          state,
          visitor,
          authorization,
          sight: { policy, observer, facts },
          resources,
          view,
        } = look;
        if (!policy.playerNeeds) {
          return policy.tiredness && look.clockPolicy?.time === "play"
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
        const question = harmQuestion(policy.playerNeeds);
        const fatalQuestion =
          condition.fatal && !body?.needs?.diedBy && !body?.steppedOut
            ? await readFatalQuestion(
                look.client,
                authorization,
                fatalScene(state, act, look.head),
                [state, act, look.head],
              )
            : undefined;
        const personal = {
          condition: {
            ...condition,
            ...(fatalQuestion && { fatalQuestion }),
            worn,
            text: feeling(condition),
            ...(question && { harmQuestion: question }),
          },
        };
        if (body?.needs?.diedBy || body?.steppedOut) return personal;
        const map = { ...policy, ...(facts && { facts }) };
        const things = [...shown].flatMap(([id, thing]) => {
          const item = visitorItemById(policy, id);
          const seen = inView.get(id);
          return seen?.held &&
            item &&
            visitorHandle(policy, item) === thing.id &&
            canOfferMatter(map, seen.entity)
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
        for (const act of harmActs(policy)) care.push({ act, says: HARM_SAYS[act.choice] });
        if (look.clockPolicy?.time === "play") care.push({ act: { kind: "rest" }, says: "rest" });
        if (
          "game" in policy &&
          policy.game &&
          typeof policy.game === "object" &&
          "harm" in policy.game &&
          policy.game.harm === true
        ) {
          if (condition.fatal) care.push({ act: { kind: "fatal" }, says: "take the fatal step" });
          else if (!body?.needs?.injury?.lasting)
            care.push({ act: { kind: "lasting" }, says: "accept a lasting injury" });
        }
        return { ...personal, care };
      },
    },
  ],
};
