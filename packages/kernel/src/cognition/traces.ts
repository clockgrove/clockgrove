import type { DeedPolicy, SpaceId } from "@clockgrove/contracts";
import {
  type CharacterEventData,
  freshPrints,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import { resolveElementAudience } from "../perception/resolver.js";
import { heldByCharacter } from "../visitor/characters.js";
import { livingDoor, passageHeld } from "../visitor/fastenings.js";
import { walkMarks } from "../visitor/footprints.js";
import { visitorDark } from "../visitor/light.js";
import { bodyKind, type CarryingMap } from "../visitor/loads.js";
import { visitorInView } from "../visitor/reach.js";
import { visitorItemById } from "../visitor/things.js";
import { residentUses } from "../visitor/witnesses.js";
import type { WorldKernelInput } from "../world/input.js";
import { deedIdOf, type ObservedDeed } from "./deeds.js";

type Arrival = Extract<CharacterEventData, { type: "character.arrived" }>["payload"];

/** A destination-only walk takes the first usable way there. */
export function residentTracks(
  policy: CarryingMap | undefined,
  state: WorldState,
  actor: WorldEntity | undefined,
  spaceId: SpaceId,
  inventory: readonly string[],
  crossing?: "departs" | "arrives",
) {
  if (!policy?.facts || !actor) return {};
  const fromSpaceId = actor.spaceId;
  const way = policy.spaces
    .find((room) => room.id === fromSpaceId)
    ?.exits.find(
      (exit) =>
        exit.to === spaceId &&
        !exit.way?.high &&
        !exit.way?.steady &&
        (crossing === "arrives" || !passageHeld(policy, state, fromSpaceId, exit.name)),
    );
  return way
    ? walkMarks(
        policy,
        state,
        { kind: "moved", fromSpaceId, spaceId, exit: way.name, ...(crossing && { crossing }) },
        bodyKind(actor),
        inventory,
      )
    : {};
}

export function arrivalEvidence(
  state: WorldState,
  people: WorldKernelInput["people"],
  actor: WorldEntity,
  spaceId: SpaceId,
) {
  if (!people) return {};
  const { policy, possessions } = people;
  const tracks = residentTracks(
    policy,
    state,
    actor,
    spaceId,
    heldByCharacter(possessions, actor.objectId),
  );
  const events = state.fastenings?.forceEvents;
  if (!events || !residentUses(policy, actor, "sight") || visitorDark(policy, spaceId, state))
    return tracks;
  const local = visitorInView(policy, { state, possessions }, undefined, spaceId);
  const room = policy.spaces.find((one) => one.id === spaceId);
  const marks: { eventId: string; thingId?: string }[] = [];
  for (const { id, on } of policy.fastenings ?? []) {
    if (!Object.hasOwn(events, id) || state.fastenings?.latches[id] !== "broken") continue;
    const eventId = events[id]!;
    if ("entityId" in on) {
      const thing = local?.get(on.entityId);
      const item = visitorItemById(policy, on.entityId);
      if (thing?.loose && !thing.held && item && !item.discoverBy && !item.group)
        marks.push({ eventId, thingId: on.entityId });
    } else if (
      room?.exits.some(
        (exit) => livingDoor(policy, state, spaceId, exit.name)?.fastening?.id === id,
      )
    )
      marks.push({ eventId });
  }
  return marks.length ? { ...tracks, marks } : tracks;
}

/** Resolve each clue independently. Seeing a chest need not mean seeing the floor. */
export function readMarks(
  state: WorldState,
  before: WorldState | undefined,
  arrival: Arrival,
  policy: Readonly<Record<string, unknown>>,
  deeds: DeedPolicy,
): ObservedDeed[] {
  const { marks, objectId, spaceId } = arrival;
  if (!marks || !before) return [];
  const sees = (target?: string) =>
    resolveElementAudience(state, policy, spaceId, target, "sight", {}).some(
      (one) => one.observerId === objectId && one.detailLevel === "full",
    );
  const print = freshPrints(before).find((one) => one.spaceId === spaceId);
  const height =
    print && sees()
      ? ({ small: "short", medium: "ordinary", large: "tall" } as const)[print.size]
      : undefined;
  const confidence = Math.floor((deeds.confidence.seen * 2) / 3);
  const since = Number(state.simulationTime);
  return marks
    .filter((mark) => sees(mark.thingId))
    .map(({ eventId, thingId }) => ({
      deedId: deedIdOf(state.worldId, eventId),
      kind: "forced",
      confidence,
      deed: {
        source: "trace",
        at: since,
        since,
        placeId: spaceId,
        ...(thingId && { thingId }),
        ...(height && { doer: { height, confidence, source: "trace", since } }),
      },
    }));
}
