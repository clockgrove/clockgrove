import type { DeedPolicy, SpaceId } from "@clockgrove/contracts";
import {
  type CharacterEventData,
  findEntity,
  freshPrints,
  isCharacter,
  observerCandidates,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import { resolveElementAudience } from "../perception/resolver.js";
import { sensesOf, visitorsOf } from "../visitor/bodies.js";
import { heldByCharacter } from "../visitor/characters.js";
import { livingDoor } from "../visitor/fastenings.js";
import { lighting, visitorDark } from "../visitor/light.js";
import type { VisitorMap } from "../visitor/map.js";
import type { Possession } from "../visitor/possessions.js";
import { visitorInView } from "../visitor/reach.js";
import { residentTracks } from "../visitor/resident-tracks.js";
import { visitorItemById } from "../visitor/things.js";
import { residentUses } from "../visitor/witnesses.js";
import type { WorldKernelInput } from "../world/input.js";
import { deedIdOf, type ObservedDeed } from "./deeds.js";
import type { WorldPerceptionPolicy } from "./perceptions.js";

type Arrival = Extract<CharacterEventData, { type: "character.arrived" }>["payload"];

export function arrivalEvidence(
  state: WorldState,
  people: WorldKernelInput["people"],
  actor: WorldEntity,
  spaceId: SpaceId,
  exit?: string,
) {
  if (!people) return {};
  const { policy, possessions } = people;
  const tracks = residentTracks(
    policy,
    state,
    actor,
    spaceId,
    heldByCharacter(possessions, actor.objectId),
    { exit },
  );
  if (
    !state.fastenings?.forceEvents ||
    !residentUses(policy, actor, "sight") ||
    visitorDark(policy, spaceId, state, sensesOf(visitorsOf(state), undefined))
  )
    return tracks;
  const marks = marksIn(state, people, spaceId);
  return marks.length ? { ...tracks, marks } : tracks;
}

function marksIn(
  state: WorldState,
  {
    policy,
    possessions,
  }: { readonly policy: VisitorMap; readonly possessions: readonly Possession[] },
  spaceId: SpaceId,
) {
  const events = state.fastenings?.forceEvents ?? {};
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
  return marks;
}

/** The force marks that a change of light shows to residents in the room, a lamp's bearer among them. */
export function marksInNewLight(
  before: WorldState,
  state: WorldState,
  { deeds, liftMap: map, policy }: WorldPerceptionPolicy,
  since: number,
) {
  if (!deeds || !map || before === state || !state.fastenings?.forceEvents) return [];
  const was = lighting(map, before, sensesOf(visitorsOf(before), undefined));
  const now = lighting(map, state, sensesOf(visitorsOf(state), undefined));
  const possessions = visitorsOf(state).held();
  return map.spaces.flatMap(({ id }) => {
    if (!was.dark(id) || now.dark(id)) return [];
    const spaceId = id as SpaceId;
    const marks = marksIn(state, { policy: map, possessions }, spaceId);
    if (!marks.length) return [];
    return [...observerCandidates(state.entities, { room: id })].flatMap((observer) => {
      const actor = findEntity(state.entities, observer);
      if (!isCharacter(actor) || !residentUses(map, actor, "sight")) return [];
      const objectId = actor.objectId;
      const found = readMarks(state, before, { marks, objectId, spaceId }, policy, deeds, since);
      return found.length ? [{ observerId: objectId, spaceId, deeds: found }] : [];
    });
  });
}

/** Resolve each clue independently. Seeing a chest need not mean seeing the floor. */
export function readMarks(
  state: WorldState,
  before: WorldState | undefined,
  arrival: Pick<Arrival, "marks" | "objectId" | "spaceId">,
  policy: Readonly<Record<string, unknown>>,
  deeds: DeedPolicy,
  since: number,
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
