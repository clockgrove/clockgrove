import type { ThingElements } from "@clockgrove/domain";
import {
  visitorDark,
  visitorHandle,
  visitorInView,
  visitorItem,
  visitorItemById,
} from "@clockgrove/kernel";
import { actsOf, type LookFamily } from "../family.js";

type Reading = Pick<ThingElements, "heat" | "wetness" | "ash" | "holds" | "amount"> & {
  id: string;
};
declare module "../family.js" {
  interface LookFamilies {
    elements: true;
  }
  interface LookFields {
    readonly elements: readonly Reading[];
  }
}

export const elementsLookFamily: LookFamily<"elements"> = {
  id: "elements",
  acts: ({ state }) => (state.elements ? actsOf("pour", "hold") : []),
  looks: [
    {
      order: 71,
      show({ state, view, sight: { policy, possessions, observer } }) {
        if (
          !state.elements ||
          visitorDark(policy, view.spaceId, state, observer.senses) ||
          (policy.bodySenses && !policy.bodySenses.includes("sight"))
        )
          return {};
        const elements: Reading[] = [];
        for (const [id, { held, loose }] of visitorInView(
          policy,
          { state, possessions },
          observer,
          view.spaceId,
        ) ?? []) {
          const reading = state.elements.things[id];
          if (policy.secretElements?.has(id) || !reading || (!held && !loose)) continue;
          const item = visitorItemById(policy, id);
          if (!item) continue;
          const shown = visitorItem(policy, observer, item, true);
          if (!shown || shown.id !== visitorHandle(policy, item)) continue;
          const { heat, wetness, ash, holds, amount } = reading;
          elements.push({
            id: shown.id,
            heat,
            wetness,
            ...(ash && { ash }),
            ...(holds && { holds, amount: amount! }),
          });
        }
        return elements.length ? { elements } : {};
      },
    },
  ],
};
