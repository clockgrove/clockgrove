import type { ThingElements } from "@clockgrove/domain";
import {
  elementImpressions,
  visitorBodySenses,
  visitorDark,
  visitorHandle,
  visitorInView,
  visitorItem,
  visitorItemById,
} from "@clockgrove/kernel";
import { installedPerceptionPolicy } from "../../scene-perceptions.js";
import { actsOf, type LookFamily } from "../family.js";

type Reading = Pick<ThingElements, "heat" | "wetness" | "ash" | "holds" | "amount"> & {
  id: string;
};
declare module "../family.js" {
  interface LookFamilies {
    elements: true;
  }
  interface LookFields {
    readonly waterLevels: readonly import("@clockgrove/contracts").WaterReading[];
    readonly elementCues: readonly import("@clockgrove/contracts").ElementCue[];
    readonly elements: readonly Reading[];
  }
}

export const elementsLookFamily: LookFamily<"elements"> = {
  id: "elements",
  acts: ({ state }) => (state.elements ? actsOf("pour", "hold") : []),
  looks: [
    {
      order: 71,
      show({ state, view, resources, visitor, sight: { policy, possessions, observer } }) {
        if (!state.elements) return {};
        const dark = visitorDark(policy, view.spaceId, state, observer.senses);
        const senses = visitorBodySenses(policy);
        const observerId = `scene:${visitor.personaId}`;
        const impression = elementImpressions(state, installedPerceptionPolicy(resources), [], {
          map: policy,
          observerId,
          spaceId: view.spaceId,
          dark,
          senses,
        }).get(observerId);
        const ambient = {
          ...(impression?.cues.length && { elementCues: impression.cues }),
          ...(impression?.waterLevels.length && { waterLevels: impression.waterLevels }),
        };
        if (dark || !senses.includes("sight")) return ambient;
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
        return elements.length ? { ...ambient, elements } : ambient;
      },
    },
  ],
};
