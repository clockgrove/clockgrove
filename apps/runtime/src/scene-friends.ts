import {
  decodeVisitorSense,
  type MobilityPayload,
  type StoredEvent,
  VISITOR_SENSE,
} from "@clockgrove/application";
import type { SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { parseOwningFact, type WorldState } from "@clockgrove/domain";
import type { visitorItem } from "@clockgrove/kernel";

export function claimedThing(payload: unknown) {
  const fact = (payload as { fact?: { action?: unknown } })?.fact;
  if (fact?.action !== "own-pass") return;
  const pass = parseOwningFact(fact);
  return pass?.action === "own-pass" && pass.by === "claim" ? pass.objectId : undefined;
}

/** Name things through this witness's discoveries and groups, never through the doer's receipt. */
export async function describeHandling(
  event: StoredEvent,
  actor: WorldPersonaId,
  here: SpaceId,
  state: WorldState,
  shown: (id: string) => Promise<ReturnType<typeof visitorItem>>,
  person: (id: string) => { name: string },
  lightChanged: boolean,
) {
  const who = person(actor).name;
  const claim = claimedThing(event.payload);
  if (claim) {
    if (!state.entities.some((e) => e.objectId === claim && e.spaceId === here)) return;
    const thing = await shown(claim);
    if (!thing) return;
    return { text: `${who} claims ${thing.name}.`, targetId: thing.id };
  }
  if (event.type === VISITOR_SENSE) {
    const fact = decodeVisitorSense(event);
    if (
      fact.kind !== "light-changed" ||
      !state.entities.some((e) => e.objectId === fact.objectId && e.spaceId === here)
    )
      return;
    const thing = await shown(fact.objectId);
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
  const thing = await shown(action.objectId);
  const what = thing?.name ?? "something";
  const targetId = thing?.id;
  switch (action.kind) {
    case "pickup":
      return { text: `${who} takes ${what}.`, targetId };
    case "drop":
      return { text: `${who} drops ${what}.`, targetId };
    case "placeInContainer":
      return {
        text: `${who} puts ${what} in ${(await shown(action.containerId))?.name ?? "something"}.`,
        targetId,
      };
    case "removeFromContainer":
      return {
        text: `${who} takes ${what} from ${(await shown(action.containerId))?.name ?? "something"}.`,
        targetId,
      };
    case "give": {
      const to = action.recipient;
      const name =
        to.kind === "persona" ? person(to.personaId).name : (await shown(to.objectId))?.name;
      return { text: `${who} gives ${what} to ${name ?? "someone"}.`, targetId };
    }
  }
}
