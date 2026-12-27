import {
  decodeVisitorSense,
  type FasteningPayload,
  type MobilityPayload,
  type StoredEvent,
  VISITOR_BROUGHT,
  VISITOR_FASTENING,
  VISITOR_MOBILITY,
  VISITOR_REFEREE,
  VISITOR_REPLIED,
  VISITOR_SENSE,
  VISITOR_USE,
  VISITOR_WRITTEN,
  type VisitorRefereePayload,
  type VisitorUsePayload,
  visitorOf,
} from "@clockgrove/application";
import type { SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { parseOwningFact, type WorldState } from "@clockgrove/domain";
import { type VisitorMap, type visitorItem, visitorsOf } from "@clockgrove/kernel";

export function claimedThing(payload: unknown) {
  const fact = (payload as { fact?: { action?: unknown } })?.fact;
  if (fact?.action !== "own-pass") return;
  const pass = parseOwningFact(fact);
  return pass?.action === "own-pass" && pass.by === "claim" ? pass.objectId : undefined;
}

/** A committed act with a resolved thing, never a command's guessed name or a lock id. */
export function thingAct(
  event: StoredEvent,
  before: WorldState,
  after: WorldState,
  policy: VisitorMap,
) {
  const act = (id: string, spaceId: string, past: string, present: string, other?: string) => ({
    id,
    spaceId,
    past,
    present,
    other,
  });
  switch (event.type) {
    case VISITOR_FASTENING: {
      const { latch, targetId: forced, outcome, bar } = event.payload as FasteningPayload;
      if (bar) return act(bar.targetId, bar.spaceId, "barred", "bars", bar.objectId);
      const on = latch && policy.fastenings?.find((one) => one.id === latch.id)?.on;
      const targetId = on && "entityId" in on ? on.entityId : forced;
      const spaceId = visitorsOf(before).body(visitorOf(event.attribution))?.spaceId;
      if (!targetId || !spaceId) return;
      switch (outcome) {
        case "fastened":
          return act(targetId, spaceId, "fastened", "fastens");
        case "open":
          return act(targetId, spaceId, "unfastened", "unfastens");
        case "forced":
          return act(targetId, spaceId, "forced open", "forces open");
        case "held":
          return act(targetId, spaceId, "tried to force open", "tries to force open");
      }
      return;
    }
    case VISITOR_MOBILITY: {
      const { barTarget, spaceId, action, asked } = event.payload as MobilityPayload;
      if (!asked && barTarget && action.kind === "drop")
        return act(barTarget, spaceId, "barred", "bars", action.objectId);
      return;
    }
    case VISITOR_BROUGHT:
    case VISITOR_WRITTEN:
    case VISITOR_REPLIED: {
      const { objectId, spaceId, answers } = event.payload as {
        objectId: string;
        spaceId: string;
        answers?: string;
      };
      if (event.type === VISITOR_BROUGHT) return act(objectId, spaceId, "brought", "brings");
      if (event.type === VISITOR_WRITTEN) return act(objectId, spaceId, "wrote on", "writes on");
      if (answers) return act(answers, spaceId, "answered", "answers", objectId);
      return;
    }
    case VISITOR_REFEREE: {
      const { transition } = (event.payload as VisitorRefereePayload).effect;
      if (transition?.condition?.broken)
        return act(transition.targetId, transition.spaceId, "broke", "breaks");
      return;
    }
    case VISITOR_USE: {
      const { use, asked, condition, targetId, spaceId } = event.payload as
        | VisitorUsePayload
        | { use: "hit"; targetId: string; spaceId: string; asked?: never; condition?: never };
      if (asked || !use) return;
      if (use === "tear") return act(targetId, spaceId, "tore up", "tears up");
      if (
        condition?.broken ||
        (use === "hit" &&
          before.entities.some((e) => e.objectId === targetId) &&
          !after.entities.some((e) => e.objectId === targetId))
      )
        return act(targetId, spaceId, "broke", "breaks");
      return;
    }
  }
  return undefined;
}

/** Only a placement can supply the answer to who left a thing. */
export function placedThing(event: StoredEvent) {
  if (event.type !== VISITOR_MOBILITY) return;
  const { action, asked } = event.payload as MobilityPayload;
  if (
    asked ||
    (action.kind !== "drop" && action.kind !== "give" && action.kind !== "placeInContainer")
  )
    return;
  return action.objectId;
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
  claim?: string,
) {
  const who = person(actor).name;
  if (claim) {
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
