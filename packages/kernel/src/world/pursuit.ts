import {
  decodeOpaqueId,
  type ObjectId,
  type SimTimeMs,
  type SpaceId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import {
  entityIsActive,
  isCharacter,
  type Pursuit,
  type PursuitEventData,
  visitorKey,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import type { WorldPerceptionPolicy } from "../cognition/perceptions.js";
import { declaredActors } from "../perception/declarations.js";
import { keptFromSense, resolveVisitorSpeechAudience } from "../perception/resolver.js";
import { sensesOf, visitorsOf } from "../visitor/bodies.js";
import { goingAlong } from "../visitor/characters.js";
import { lighting } from "../visitor/light.js";
import { bodyKind, type CarryingMap, visitorFact } from "../visitor/loads.js";
import { routes } from "../visitor/routes.js";
import { pursuersOf, visitorItemById } from "../visitor/things.js";
import { characterRooms } from "./character.js";
import type { WorldContext, WorldKernelInput } from "./input.js";
import { MAX_TIME } from "./limits.js";
import { executeWorldKernel } from "./nested.js";

interface Signal {
  readonly cause: string;
  readonly visitorKey: string;
  readonly personaId: WorldPersonaId;
  readonly spaceId: SpaceId | undefined;
  readonly coverId?: ObjectId | undefined;
  readonly heard?: ReadonlySet<string>;
  /** The key of another visitor whom the act took out of play: nobody can go after them any more. */
  readonly removed?: string | undefined;
  /** The visitor died by the act: whoever went after them stops, and nobody starts. */
  readonly died?: boolean;
}

/** Only a loose, present thing still screens a visitor. */
// package-export
export function screenedByCover(
  state: WorldState,
  spaceId: SpaceId,
  coverId: ObjectId | undefined,
) {
  return (
    coverId !== undefined &&
    state.entities.some(
      (thing) =>
        thing.objectId === coverId &&
        thing.spaceId === spaceId &&
        !thing.heldBy &&
        !thing.containment?.containerId &&
        entityIsActive(thing),
    )
  );
}

function observe(
  state: WorldState,
  map: CarryingMap,
  actor: WorldEntity,
  signal: Signal,
  perception?: WorldPerceptionPolicy,
): Pick<Pursuit, "spaceId" | "sense" | "sourceId"> | undefined {
  const { personaId, spaceId, coverId, heard } = signal;
  if (!spaceId || !isCharacter(actor) || actor.containment?.containerId) return;
  const local = actor.spaceId === spaceId;
  const senses = visitorFact(map, bodyKind(actor), "senses");
  const uses = (sense: string) => !Array.isArray(senses) || senses.includes(sense);
  const kept = (modality: "sight" | "smell") =>
    perception !== undefined && keptFromSense(perception.policy, actor.objectId, modality);
  const held = state.entities.filter(
    (thing) =>
      thing.heldBy?.kind === "persona" &&
      thing.heldBy.personaId === personaId &&
      entityIsActive(thing) &&
      !thing.containment?.containerId,
  );
  if (uses("sight") && (!perception || declaredActors(perception).has(actor.objectId))) {
    const flame = held.find(
      (thing) => thing.burning || state.elements?.things[thing.objectId]?.heat === "burning",
    );
    if (
      flame &&
      (local || map.spaces.find((room) => room.id === spaceId)?.lights?.includes(actor.spaceId)) &&
      !kept("sight")
    )
      return { spaceId, sense: "light", sourceId: flame.objectId };
    if (
      local &&
      !screenedByCover(state, spaceId, coverId) &&
      !lighting(map, state, sensesOf(visitorsOf(state), undefined)).dark(spaceId) &&
      (!perception ||
        resolveVisitorSpeechAudience(state, spaceId, personaId, "sight", perception.policy).has(
          actor.objectId,
        ))
    )
      return { spaceId, sense: "sight" };
  }
  if (uses("hearing") && heard?.has(actor.objectId)) return { spaceId, sense: "sound" };
  if (local && uses("smell")) {
    const scent = held.find((thing) => visitorItemById(map, thing.objectId)?.smell);
    if (scent && !kept("smell")) return { spaceId, sense: "smell", sourceId: scent.objectId };
  }
  return;
}

function lost(last: Pursuit, reason: string): PursuitEventData {
  return { type: "pursuit.lost", payload: { ...last, status: "lost", nextAt: null, reason } };
}

function notice(
  state: WorldState,
  map: CarryingMap,
  actor: WorldEntity,
  signal: Signal,
  pace: number,
  last: Pursuit | undefined,
  stepping: boolean,
  perception?: WorldPerceptionPolicy,
): PursuitEventData | undefined {
  const { objectId } = actor;
  const clue = observe(state, map, actor, signal, perception);
  const same = last?.visitorKey === signal.visitorKey ? last : undefined;
  if (!clue && (!same || same.status === "lost")) return;
  if (!clue && same && stepping && actor.spaceId === same.spaceId) return lost(same, "trail-ended");
  const observation = clue
    ? { objectId, personaId: signal.personaId, visitorKey: signal.visitorKey, ...clue }
    : same!;
  const found = clue && actor.spaceId === clue.spaceId;
  const status = found ? "found" : "searching";
  if (
    !stepping &&
    same &&
    same.status === status &&
    same.spaceId === observation.spaceId &&
    same.sense === observation.sense &&
    same.sourceId === observation.sourceId
  )
    return;
  // A new cue can redirect the next stride, never postpone or accelerate it.
  const due = (!stepping ? same?.nextAt : null) ?? state.simulationTime + BigInt(pace);
  if (!found && due > MAX_TIME)
    return lost({ ...observation, cause: signal.cause, nextAt: null, status }, "end-of-time");
  return {
    type: found && same?.status !== "found" ? "pursuit.found" : "pursuit.tracked",
    payload: {
      ...observation,
      cause: signal.cause,
      status,
      nextAt: found ? null : (due as SimTimeMs),
      reason: clue?.sense ?? (stepping ? "search" : "last-known-place"),
    },
  };
}

/** Only the acting visitor can leave a new cue. An unheard, unseen crossing never supplies a destination. */
// package-export
export function pursuitSignals(
  state: WorldState,
  map: CarryingMap,
  signal: Signal,
  perception?: WorldPerceptionPolicy,
): PursuitEventData[] {
  const events: PursuitEventData[] = [];
  for (const { id, pursuitMs } of pursuersOf(map)) {
    if (!pursuitMs) continue;
    const actor = state.entities.find((thing) => thing.objectId === id);
    if (!isCharacter(actor)) continue;
    const last = state.pursuits?.find((p) => p.objectId === id);
    if (last && last.status !== "lost" && last.visitorKey !== signal.visitorKey) {
      if (last.visitorKey !== signal.removed) continue;
      events.push(lost({ ...last, cause: signal.cause }, "trail-ended"));
    }
    if (signal.died) {
      if (last && last.status !== "lost" && last.visitorKey === signal.visitorKey)
        events.push(lost({ ...last, cause: signal.cause }, "trail-ended"));
      continue;
    }
    const event = notice(state, map, actor, signal, pursuitMs, last, false, perception);
    if (event) events.push(event);
  }
  return events;
}

export function nextPursuit(state: WorldState, through: bigint, busy: (id: string) => boolean) {
  let next: Pursuit | undefined;
  for (const row of state.pursuits ?? [])
    if (
      !busy(row.objectId) &&
      row.nextAt !== null &&
      row.nextAt <= through &&
      (!next || row.nextAt < next.nextAt!)
    )
      next = row;
  return next;
}

export function afterSearch(
  state: WorldState,
  last: Pursuit,
  map: CarryingMap | undefined,
  blocked: boolean,
  perception?: WorldPerceptionPolicy,
) {
  const actor = state.entities.find((thing) => thing.objectId === last.objectId);
  const pace = map && visitorItemById(map, last.objectId)?.pursuitMs;
  if (!map || !pace || !isCharacter(actor) || blocked) return lost(last, "blocked");
  const body = state.visitors?.find((body) => visitorKey(body) === last.visitorKey && body.spaceId);
  return notice(
    state,
    map,
    actor,
    {
      cause: last.cause,
      visitorKey: last.visitorKey,
      personaId: last.personaId,
      spaceId: body?.spaceId ?? undefined,
      coverId: body?.coverId,
    },
    pace,
    last,
    true,
    perception,
  )!;
}

/** A search knows only the last observed room. Check the actual way and load again at every stride. */
export function searchMove(
  context: WorldContext,
  state: WorldState,
  schedules: WorldKernelInput["schedules"],
  last: Pursuit,
  mover: string | undefined,
) {
  const { input } = context;
  const map = input.search?.map;
  const actor = state.entities.find((thing) => thing.objectId === last.objectId);
  if (!map || !isCharacter(actor) || actor.objectId === mover) return;
  if (actor.spaceId === last.spaceId) return [];
  return characterWalk(context, state, schedules, actor, map, last.spaceId)?.events;
}

export function characterWalk(
  context: WorldContext,
  state: WorldState,
  schedules: WorldKernelInput["schedules"],
  actor: WorldEntity,
  map: NonNullable<WorldKernelInput["search"]>["map"],
  destination: string,
  exit?: string,
) {
  const { input, command } = context;
  // A walk within one place may take no shortcut through another.
  const here = ({ frameId }: { readonly frameId: string }) =>
    !state.place || state.spatialFrames.some((frame) => frame.frameId === frameId);
  const rooms = characterRooms(
    map,
    map.spaceDefinitions.flatMap(({ id, frame }) =>
      frame && (here(frame) || (exit !== undefined && id === destination)) ? [{ id, frame }] : [],
    ),
    state,
  );
  const ways = new Map(
    rooms.map(({ id, exits }) => [id, { exits: exits.map((to) => ({ name: to, to })) }]),
  );
  const first =
    exit === undefined
      ? routes(ways, actor.spaceId, ways.size).get(destination)?.exit
      : destination;
  if (!first) return;
  const toSpaceId = decodeOpaqueId(first, "SpaceId");
  const along = goingAlong(
    map,
    { state, possessions: visitorsOf(state).held() },
    actor,
    toSpaceId,
    false,
    exit,
  );
  if (!along) return;
  const { continuation: _continuation, ...base } = input;
  const attribution = { ...input.attribution, effectiveActorId: actor.objectId };
  const { authorityDecisionId: _decision, ...intent } = attribution;
  const nested = executeWorldKernel({
    ...base,
    rooms,
    along,
    byCharacter: true,
    attribution,
    schedules,
    simulationTime: state.simulationTime,
    partition: { ...input.partition, state, revision: state.revision },
    input: {
      kind: "command",
      command: {
        ...command,
        attribution: intent,
        simulationTime: state.simulationTime,
        expected: { partitionRevision: state.revision },
        type: "character.go",
        payload: {
          schemaVersion: 1,
          toSpaceId,
          reason: exit === undefined ? "Following a trail." : "Walking a round.",
        },
      },
    },
  } as unknown as WorldKernelInput);
  return nested.ok ? nested.result : undefined;
}
