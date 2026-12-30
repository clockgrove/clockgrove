// package-export: *

import type { ObjectId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import { isAsh } from "./ash.js";
import { visitorBodySenses } from "./body-senses.js";
import { visibleInjury } from "./damage-matter.js";
import { useConditions } from "./effects.js";
import { visitorDark } from "./light.js";
import {
  type CarryingMap,
  feltMass,
  VISITOR_BODY_KIND,
  visitorFact,
  visitorFactRecord,
} from "./loads.js";
import { type FactValue, factInWords, THING_FACTS_SENSED } from "./plain-facts.js";
import type { MobilityState } from "./possessions.js";
import { type Here, visitorInView } from "./reach.js";
import type { ExaminedFact } from "./sensed-facts.js";
import { ALTERED, type Reading } from "./thing-readings.js";
import { nameReading, visitorItem, visitorItemById } from "./things.js";

/** What looking closely or lifting told one player. Nothing in it says that more was left untold. */
export interface Examined {
  /** The subject by the public handle this player names it by. */
  readonly targetId: string;
  readonly name: string;
  readonly proper?: true;
  readonly article?: string;
  readonly text: string;
  readonly facts: readonly Reading[];
}

function hiddenByTouch(policy: CarryingMap, id: ObjectId) {
  return visitorBodySenses(policy).includes("touch")
    ? THING_FACTS_SENSED.touch.filter((fact) => visitorFactRecord(policy, id, fact)?.secret)
    : [];
}

/** Only a physical pickup attempt can reveal the hidden qualities of the thing itself. */
export function feltOnLift(
  policy: CarryingMap,
  current: MobilityState,
  visitor: Here,
  id: ObjectId,
  contact: "pickup" | "together" | { containerId: ObjectId } = "pickup",
): Examined | undefined {
  const hidden = hiddenByTouch(policy, id);
  if (!hidden.length) return;
  const reached = visitorInView(policy, current, visitor, visitor.spaceId)?.get(id);
  if (!reached || reached.held) return;
  if (contact === "pickup" && !reached.loose) return;
  if (
    typeof contact === "object" &&
    reached.entity.containment?.containerId !== contact.containerId
  )
    return;
  const item = visitorItemById(policy, id);
  const view =
    item &&
    visitorItem(
      policy,
      visitor,
      item,
      !visitorDark(policy, visitor.spaceId, current.state, visitor.senses),
      reached.entity,
    );
  if (!view) return;
  return liftReading(policy, current.state, reached.entity, view.id, view, hidden);
}

/** A bearer guided to the load by another can feel it without learning its identity. */
export function feltByBearer(policy: CarryingMap, state: WorldState, id: ObjectId, handle: string) {
  const hidden = hiddenByTouch(policy, id);
  if (!hidden.length) return;
  const entity = state.entities.find((thing) => thing.objectId === id);
  return entity && liftReading(policy, state, entity, handle, { name: "something" }, hidden);
}

function liftReading(
  policy: CarryingMap,
  state: WorldState,
  entity: WorldState["entities"][number],
  targetId: string,
  named: Pick<Examined, "name" | "proper" | "article">,
  hidden: ReturnType<typeof hiddenByTouch>,
): Examined | undefined {
  const id = entity.objectId;
  const strength = visitorFact(policy, VISITOR_BODY_KIND, "strength");
  const facts: ExaminedFact[] = [];
  for (const fact of hidden) {
    if (isAsh(state, id) && fact !== "mass") continue;
    const injury = fact === "condition" ? visibleInjury(policy, entity, true).injury : undefined;
    const value = injury ?? visitorFact(policy, id, fact);
    if (value === undefined) continue;
    if (
      fact === "condition" &&
      !injury &&
      useConditions(entity.useCondition).some((change) => ALTERED.has(change.value))
    )
      continue;
    const felt =
      fact === "mass"
        ? feltMass(policy, state, id, true)
        : fact === "material"
          ? (entity.physics?.material ?? value)
          : value;
    if (felt !== undefined)
      facts.push({ fact, senses: ["touch"], ...factInWords(fact, felt as FactValue, strength) });
  }
  if (!facts.length) return;
  return {
    targetId,
    name: named.name,
    ...nameReading(named),
    facts,
    text: facts.map(({ words }) => words).join(" "),
  };
}
