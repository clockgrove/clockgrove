import type { ThingElements } from "@clockgrove/domain";
import {
  anotherOwner,
  type ExaminedFact,
  elementImpressions,
  placeElementFacts,
  playerCondition,
  sensedElements,
  visitorBodySenses,
  visitorHandle,
  visitorInventory,
  visitorItemById,
  visitorRoomSight,
  visitorsOf,
} from "@clockgrove/kernel";
import { installedPerceptionPolicy } from "../../scene-perceptions.js";
import { livingLook } from "../../visitor-look.js";
import { behaviorPolicy } from "../../visitor-plot.js";
import { actsOf, type LookFamily } from "../family.js";

type Reading = Pick<ThingElements, "heat" | "wetness" | "ash" | "holds" | "amount"> & {
  id: string;
};
declare module "../family.js" {
  interface LookFamilies {
    elements: true;
  }
  interface LookFields {
    readonly elementFacts: readonly (ExaminedFact & { subject: string })[];
    readonly waterLevels: readonly import("@clockgrove/contracts").WaterReading[];
    readonly fireCues: readonly { cue: "firelight" | "smoke" | "crackling"; exit?: string }[];
    /** Water heard from the next room; what is here is among `elementCues`. */
    readonly waterCues: readonly { cue: "floodwater" | "splashing"; exit?: string }[];
    readonly elementCues: readonly import("@clockgrove/contracts").ElementCue[];
    readonly self: { wetness: number; warm: boolean; cold: boolean };
    readonly elements: readonly Reading[];
  }
}

export const elementsLookFamily: LookFamily<"elements"> = {
  id: "elements",
  acts: ({ state }) => (state.elements ? actsOf("pour", "hold") : []),
  looks: [
    {
      order: 71,
      show(look) {
        const {
          state,
          view,
          authorization,
          resources,
          visitor,
          sight: { policy, possessions, observer, facts },
        } = look;
        const senses = visitorBodySenses(policy);
        const touch = senses.includes("touch");
        const who = { ...visitor, principalId: authorization.principalId };
        const needs = touch && state.visitors?.length && visitorsOf(state).body(who)?.needs;
        const behavior = needs && behaviorPolicy(resources);
        const condition = behavior && playerCondition(state, behavior, who, policy);
        const self =
          needs && condition
            ? { self: { wetness: needs.wetness, warm: condition.warm, cold: condition.cold } }
            : {};

        if (!state.elements && !facts) return self;
        const { dark, visible } = visitorRoomSight(policy, view.spaceId, state, observer.senses);

        const available = senses.filter((sense) => sense !== "sight" || visible);
        const elementFacts = placeElementFacts(
          facts ? { ...policy, facts } : policy,
          state,
          view.spaceId,
          available,
        ).map((fact) => ({ subject: "here", ...fact }));
        const readings = () => (elementFacts.length ? { elementFacts } : {});
        if (!state.elements) return { ...self, ...readings() };
        const observerId = `scene:${visitor.personaId}`;
        const impression = elementImpressions(state, installedPerceptionPolicy(resources), [], {
          map: policy,
          observerId,
          spaceId: view.spaceId,
          dark,
          senses,
        }).get(observerId);
        const waterCues = impression?.waterCues.filter(({ exit }) => exit);
        const ambient = {
          ...self,
          ...(impression?.fireCues.length && { fireCues: impression.fireCues }),
          ...(waterCues?.length && { waterCues }),
          ...(impression?.cues.length && { elementCues: impression.cues }),
          ...(impression?.waterLevels.length && { waterLevels: impression.waterLevels }),
        };
        const held = new Set<string>(visitorInventory(possessions, observer.personaId));
        const elements: Reading[] = [];
        const fuels = new Map(state.elements.fuels?.map((fuel) => [fuel.id, fuel]));
        const { shown, inView } = livingLook(look);
        for (const [id, thing] of shown) {
          if (!visible && !held.has(id) && !available.includes("smell")) continue;
          const reading = state.elements.things[id];
          const item = visitorItemById(policy, id);
          if (
            !reading ||
            !item ||
            policy.secretElements?.has(id) ||
            thing.id !== visitorHandle(policy, item)
          )
            continue;
          const publicOnly =
            inView.get(id)?.carriedOpenly || anotherOwner(policy, state, id, observer);
          const sensed = sensedElements(
            reading,
            publicOnly ? undefined : fuels.get(id),
            publicOnly
              ? available.filter((s) => s === "sight")
              : visible || held.has(id)
                ? available
                : available.filter((sense) => sense === "smell"),
          );
          for (const fact of sensed) elementFacts.push({ subject: thing.id, ...fact });
          // The compact client row requires both readings.
          if (!sensed.some((f) => f.fact === "heat") || !sensed.some((f) => f.fact === "wetness"))
            continue;
          const { heat, wetness, ash, holds, amount } = reading;
          elements.push({
            id: thing.id,
            heat,
            wetness,
            ...(visible && ash && { ash }),
            ...(!publicOnly && visible && holds && { holds, amount: amount! }),
          });
        }
        return { ...ambient, ...readings(), ...(elements.length && { elements }) };
      },
    },
  ],
};
