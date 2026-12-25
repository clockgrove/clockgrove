import { holdingView } from "@clockgrove/kernel";
import type { LookFamily } from "../family.js";
import { peopleHere } from "../people.js";

declare module "../family.js" {
  interface LookFamilies {
    holding: true;
  }
  interface LookFields {
    /** What the looker holds unseen, and how many pieces the others here do where a pack says so. */
    readonly holding: NonNullable<ReturnType<typeof holdingView>>;
  }
}

export const holdingLookFamily: LookFamily<"holding"> = {
  id: "holding",
  looks: [
    {
      order: 70,
      async show(look) {
        const { authorization, state, visitor, sight, person } = look;
        if (!state.privateHoldings) return {};
        const { holdings } = sight.policy;
        const you = { ...visitor, principalId: authorization.principalId };
        // Others' hands are counted only for whoever sees them here.
        const here = holdings?.some(({ outside }) => outside === "count")
          ? await peopleHere(look)
          : [];
        const beside = sight.beside
          .filter(({ personaId }) => here.includes(personaId))
          .map((body) => ({ ...body, name: person(body.personaId).name }));
        const holding = holdingView(holdings, state.privateHoldings, you, beside);
        return holding ? { holding } : {};
      },
    },
  ],
};
