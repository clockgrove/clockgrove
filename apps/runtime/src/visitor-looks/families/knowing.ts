import { personaHolder, personIn } from "@clockgrove/domain";
import {
  hasLessons,
  knownTo,
  knownVisitorItem,
  playerTiredness,
  tirednessOf,
  visitorItemById,
} from "@clockgrove/kernel";
import { actsOf, type Look, type LookFamily } from "../family.js";

function lessonsFor({ state, visitor, person, sight: { policy, facts, observer } }: Look) {
  const self = personaHolder(visitor.personaId);
  const lessons = personIn(state, self)?.lessons;
  const nameOf = (id: string) => {
    const item = visitorItemById(policy, id);
    return item && knownVisitorItem(policy, observer, item)?.name;
  };
  return knownTo({ ...policy, ...(facts && { facts }) }, state, self).map((skill) => {
    const lesson = lessons?.find((one) => one.id === skill.id);
    const teacher = lesson?.teacher;
    if (teacher)
      return {
        ...skill,
        by:
          teacher.kind === "persona"
            ? person(teacher.personaId).name
            : (nameOf(teacher.objectId) ?? "someone"),
      };
    if (lesson?.objectId) return { ...skill, by: nameOf(lesson.objectId) ?? "something" };
    const rule =
      skill.source === "worked-out" &&
      policy.knowHow?.find((one) => one.id === skill.id)?.workedOutBy;
    if (!rule) return skill;
    if ("use" in rule) {
      const target = nameOf(rule.targetId);
      return { ...skill, by: { act: rule.use, ...(target && { target }) } };
    }
    return { ...skill, by: { act: "act" in rule ? rule.act : rule.kind } };
  });
}

declare module "../family.js" {
  interface LookFamilies {
    knowing: true;
  }
  interface LookFields {
    /** In a world with know-how: what the visitor knows how to do, by the id teaching it names. */
    readonly knowHow: ReturnType<typeof lessonsFor>;
    /** In a world where work tires: how tired the visitor is; at `limit` they can do no more. */
    readonly tiredness: { readonly level: number; readonly limit: number };
  }
}

export const knowingLookFamily: LookFamily<"knowing"> = {
  id: "knowing",
  acts: ({ installed: { policy, facts } }) =>
    hasLessons({ ...policy, ...(facts && { facts }) }) ? actsOf("teach", "read") : [],
  map: {
    order: 30,
    see: (map, { state, identity }) => (state.games ? { ...map, gameActor: identity } : map),
  },
  looks: [
    {
      order: 72,
      show(look) {
        const {
          state,
          visitor,
          sight: { policy, facts },
        } = look;
        const self = personaHolder(visitor.personaId);
        const tiredness = playerTiredness(policy, state, self);
        const map = { ...policy, ...(facts && { facts }) };
        return {
          ...(hasLessons(map) && {
            knowHow: lessonsFor(look),
          }),
          ...(tiredness && {
            tiredness: { level: tirednessOf(policy, state, self), limit: tiredness.limit },
          }),
        };
      },
    },
  ],
};
