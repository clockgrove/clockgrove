import { personaHolder } from "@clockgrove/domain";
import { hasLessons, knownTo, tirednessOf } from "@clockgrove/kernel";
import { actsOf, type LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    knowing: true;
  }
  interface LookFields {
    /** In a world with know-how: what the visitor knows how to do, by the id teaching it names. */
    readonly knowHow: ReturnType<typeof knownTo>;
    /** In a world where work tires: how tired the visitor is; at `limit` they can do no more. */
    readonly tiredness: { readonly level: number; readonly limit: number };
  }
}

export const knowingLookFamily: LookFamily<"knowing"> = {
  id: "knowing",
  acts: ({ installed: { policy, facts } }) =>
    hasLessons({ ...policy, ...(facts && { facts }) }) ? actsOf("teach", "read") : [],
  looks: [
    {
      order: 72,
      show({ state, visitor, authorization, sight: { policy, facts } }) {
        const self = personaHolder(visitor.personaId);
        const { tiredness } = policy;
        const map = { ...policy, ...(facts && { facts }) };
        return {
          ...(hasLessons(map) && {
            knowHow: knownTo(
              {
                ...map,
                gameActor: { ...visitor, principalId: authorization.principalId },
              },
              state,
              self,
            ),
          }),
          ...(tiredness && {
            tiredness: { level: tirednessOf(policy, state, self), limit: tiredness.limit },
          }),
        };
      },
    },
  ],
};
