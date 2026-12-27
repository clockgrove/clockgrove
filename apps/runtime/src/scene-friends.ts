import {
  decodeVisitorSense,
  type MobilityPayload,
  type StoredEvent,
  VISITOR_SENSE,
} from "@clockgrove/application";
import type { SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import {
  type VisitorMap,
  type VisitorObserver,
  visitorItem,
  visitorItemById,
} from "@clockgrove/kernel";

/** Name things through this witness's discoveries and groups, never through the doer's receipt. */
export function describeHandling(
  event: StoredEvent,
  actor: WorldPersonaId,
  here: SpaceId,
  state: WorldState,
  map: VisitorMap,
  observer: VisitorObserver | undefined,
  person: (id: string) => { name: string },
  lightChanged: boolean,
) {
  const shown = (id: string) => {
    const item = visitorItemById(map, id);
    return item && visitorItem(map, observer, item, true);
  };
  const who = person(actor).name;
  if (event.type === VISITOR_SENSE) {
    const fact = decodeVisitorSense(event);
    if (
      fact.kind !== "light-changed" ||
      !state.entities.some((e) => e.objectId === fact.objectId && e.spaceId === here)
    )
      return;
    const thing = shown(fact.objectId);
    return {
      text: `${who} ${fact.burning ? "lights" : "puts out"} ${thing?.name ?? "something"}.`,
      targetId: thing?.id,
    };
  }
  const { action, asked, spaceId, personaId } = event.payload as MobilityPayload;
  if (asked || personaId !== actor) return;
  if (action.kind === "crossSpace") {
    if (here !== spaceId && here !== action.spaceId) return;
    if (!lightChanged) return;
    return { text: `${who} carries a light ${here === spaceId ? "away" : "in"}.` };
  }
  if (spaceId !== here) return;
  const thing = shown(action.objectId);
  const what = thing?.name ?? "something";
  const targetId = thing?.id;
  switch (action.kind) {
    case "pickup":
      return { text: `${who} takes ${what}.`, targetId };
    case "drop":
      return { text: `${who} drops ${what}.`, targetId };
    case "placeInContainer":
      return {
        text: `${who} puts ${what} in ${shown(action.containerId)?.name ?? "something"}.`,
        targetId,
      };
    case "removeFromContainer":
      return {
        text: `${who} takes ${what} from ${shown(action.containerId)?.name ?? "something"}.`,
        targetId,
      };
    case "give": {
      const to = action.recipient;
      const name = to.kind === "persona" ? person(to.personaId).name : shown(to.objectId)?.name;
      return { text: `${who} gives ${what} to ${name ?? "someone"}.`, targetId };
    }
  }
}
