import type { EventId, ObjectId, SimTimeMs } from "@clockgrove/contracts";
import {
  type CharacterEventData,
  CONFRONTATION_COMMAND_DEFINITIONS,
  cargoOf,
  entityIsActive,
  exchangesBrokenOff,
  heldInPlace,
  isCharacter,
  isCharacterText,
  LIFECYCLE_MAX_ENTRIES,
  openExchanges,
  type PlaceDeparture,
  type PlaceEventData,
  type PlayerCrossing,
  pendingTaskOf,
  solidEnd,
  type VisitorBody,
  visitorKey,
  WORLD_MAX_THINGS,
  type WorldBehaviorPolicy,
  type WorldState,
  withContents,
  withEntities,
} from "@clockgrove/domain";
import { isBroughtArchetype } from "../brought.js";
import { invalid, type RegistrationResult } from "../execute/refusal.js";
import { CommandRegistry, type HandlerOutput } from "../execute/registry.js";
import { WORLD_OWNER } from "../reducers/world.js";
import { cancelSchedule, upsertSchedule } from "../scheduler.js";
import { liftingPersonas, type Scope, surfaceScope } from "../scopes.js";
import { fasteningCondition } from "../visitor/fastenings.js";
import { recallPlacement } from "../visitor/recall.js";
import { residentTracks } from "../visitor/resident-tracks.js";
import { waterAt, worldContinuousAt } from "./continuous.js";
import { thingsInWorld } from "./executing.js";
import type {
  WorldCommandRegistry,
  WorldContext,
  WorldHandlerExtra,
  WorldKernelInput,
} from "./input.js";
import { endDwells, findThing, goesAsOne, refuse, settleLeaving } from "./leaving.js";
import { immediateCommandResult, physicalEmitter } from "./results.js";
import { decisionSchedule, decisionsOf } from "./schedules.js";
import { gestatingCount } from "./things.js";

const CONFRONTATION_TYPES: ReadonlySet<string> = new Set(
  CONFRONTATION_COMMAND_DEFINITIONS.map(({ type }) => type),
);

/** A room of another place of the world, as a departure to it names it. */
export interface OtherRoom {
  readonly spaceId: PlaceDeparture["toSpaceId"];
  readonly frameId: PlaceDeparture["toFrameId"];
  readonly placeId: string;
}

/** A player as they leave for another place, by the way they take, and who they are there. */
export interface LeavingPlayer extends PlayerCrossing {
  readonly companions?: PlaceDeparture["cargo"]["companions"];
  readonly body: VisitorBody & { readonly spaceId: PlaceDeparture["fromSpaceId"] };
}

/** The recorded departure an arrival or a return answers, as its owner read it from the journal. */
export interface PlaceCrossing {
  readonly departureEventId: EventId;
  readonly departedAt: SimTimeMs;
  readonly departure: PlaceDeparture;
  /** Why this place turns an arrival away, once it has found that it cannot hold it. */
  readonly refuse?: string;
  /** The other place's refusal, which a return answers. */
  readonly refusal?: { readonly eventId: EventId; readonly check: string };
}

const PLACE_COMMANDS = {
  /** Sends someone or something to a room of another place. */
  "place.depart": ["objectId", "toSpaceId", "reason"],
  /** Only a place's owner gives itself these, with the recorded departure (`input.crossing`). */
  "place.arrive": ["departureEventId"],
  "place.return": ["departureEventId"],
} as const;
export type PlaceCommandType = keyof typeof PLACE_COMMANDS;
export const PLACE_COMMAND_TYPES = Object.freeze(Object.keys(PLACE_COMMANDS) as PlaceCommandType[]);

function validatePayload(type: PlaceCommandType, payload: unknown): void {
  const keys: readonly string[] = PLACE_COMMANDS[type];
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) invalid("payload");
  const fields = payload as Record<string, unknown>;
  if (fields.schemaVersion !== 1) invalid("payload.schemaVersion");
  if (Object.keys(fields).some((key) => key !== "schemaVersion" && !keys.includes(key)))
    invalid("payload");
  for (const key of keys) {
    const value = fields[key];
    if (key === "reason" ? !isCharacterText(value) : typeof value !== "string" || value === "")
      invalid(`payload.${key}`);
  }
}

const strings = (values: readonly unknown[]): readonly string[] =>
  values.filter((value): value is string => typeof value === "string");

/** Whoever leaves with their room; an arrival, the room they come to or stood in. */
const crossingScope: Scope = (payload, input) => {
  const { crossing } = input;
  if (crossing === undefined)
    return {
      things: strings([payload.objectId]),
      named: strings([payload.objectId, ...(input.along ?? [])]),
      // Whether a lift holds is asked of where its bearers stand.
      personas: liftingPersonas(input.partition.state),
      timed: true,
    };
  const { departure, refusal } = crossing;
  return { spaces: [refusal === undefined ? departure.toSpaceId : departure.fromSpaceId] };
};

/** Check a follower's baggage independently, then the entire cargo at departure. */
export function departureClearance(
  state: WorldState,
  policy: WorldBehaviorPolicy,
  passages: WorldKernelInput["passages"],
  moving: ReadonlySet<string>,
  party: ReadonlySet<string>,
) {
  if (!goesAsOne(state, moving)) return { path: "payload.toSpaceId", check: undefined };
  const held = heldInPlace(policy, state, moving, party);
  if (held !== undefined) return { path: "payload.objectId", check: `place.held-by-${held}` };
  // What a player brought is shown, found and deleted by the place it was brought into.
  if (
    state.entities.some(
      ({ objectId: id, archetypeId }) => moving.has(id) && isBroughtArchetype(archetypeId),
    )
  )
    return { path: "payload.objectId", check: "place.held-by-media" };
  const fastenings = (passages?.fastenings ?? []).flatMap(({ on, ...item }) =>
    "entityId" in on ? [{ ...item, on }] : [],
  );
  // What is tied to a thing that stays, stays with it.
  if (
    fastenings.some(
      (item) =>
        item.to !== undefined &&
        solidEnd(state, item.on.entityId) &&
        solidEnd(state, item.to) &&
        moving.has(item.on.entityId) !== moving.has(item.to) &&
        fasteningCondition(state.fastenings ?? {}, item) === "fastened",
    )
  )
    return { path: "payload.objectId", check: "place.held-by-fastening" };
  // So does what a water of this place is let in or held back by.
  const { waters = [] } = state.elements ?? {};
  if (
    fastenings.some(
      ({ id, on }) =>
        moving.has(on.entityId) &&
        waters.some(({ driver }) => typeof driver === "object" && driver.fasteningId === id),
    )
  )
    return { path: "payload.objectId", check: "place.held-by-water" };
  return { fastenings };
}

/**
 * Sends `objectId`, or the player, with all they carry and `along`, to a room of another place. What is recorded of
 * them is settled to now and leaves with them in the one event, so they are nowhere else from here on.
 */
export function departTo(
  context: WorldContext,
  {
    objectId,
    player,
    along,
    room,
    reason,
  }: {
    readonly objectId?: ObjectId;
    readonly player?: LeavingPlayer;
    readonly along: readonly ObjectId[];
    readonly room: OtherRoom;
    readonly reason: string;
  },
): HandlerOutput<WorldState, WorldHandlerExtra> {
  const { state, input } = context;
  const { policy } = input.pack.pack;
  const goer = objectId === undefined ? [] : [objectId];
  const moving = withContents(state.entities, [...goer, ...along]);
  const party = new Set<string>(
    player
      ? [player.body.personaId, ...(player.companions ?? []).map((one) => one.body.personaId)]
      : [],
  );
  const travellerRoot = objectId && findThing(state, objectId);
  let leaving = state;
  if (input.recall && travellerRoot && travellerRoot.containment?.containerId) {
    const { containerId: _, ...containment } = travellerRoot.containment;
    leaving = {
      ...state,
      entities: withEntities(state.entities, [[objectId!, { ...travellerRoot, containment }]]),
    };
  }
  const clearance = departureClearance(leaving, policy, input.passages, moving, party);
  if ("path" in clearance) return refuse(clearance.path, clearance.check);
  const { fastenings } = clearance;
  const traveller = objectId === undefined ? undefined : findThing(state, objectId)!;

  const changes = settleLeaving(context, moving, [
    ...openExchanges(state).flatMap((open) =>
      party.has(open.personaId)
        ? [
            {
              type: "exchange.ended" as const,
              payload: { actorId: open.actorId, personaId: open.personaId, by: "player" as const },
            },
          ]
        : [],
    ),
    ...exchangesBrokenOff(state, moving, objectId && { objectId, reason }).filter(
      ({ payload }) => !party.has(payload.personaId),
    ),
  ]);
  const settle = physicalEmitter(context);
  const { simulationTime } = state;
  for (const { objectId: id } of state.ecology?.waterHolders ?? []) {
    if (!moving.has(id)) continue;
    const water = waterAt(context.workingState(), id, simulationTime, policy);
    if (water !== undefined) settle({ type: "resource.weather-integrated", payload: water });
  }
  for (const plant of worldContinuousAt(context.workingState(), policy, simulationTime, moving)
    .plants)
    settle({ type: "growth.integrated", payload: { ...plant, integratedAt: simulationTime } });
  if (objectId !== undefined && isCharacter(traveller))
    (settle as (event: CharacterEventData) => void)({
      type: "character.left",
      payload: { objectId, toSpaceId: room.spaceId, reason },
    });
  const theirs = decisionsOf(changes.schedules).filter(({ payload }) =>
    moving.has(payload.objectId),
  );
  const fromSpaceId = player?.body.spaceId ?? traveller!.spaceId;
  const fromDeepWater =
    input.search?.map.playerNeeds?.harmSteps?.deepWater &&
    state.elements?.water.some(([space, depth]) => space === fromSpaceId && depth === "deep");
  const wearer =
    input.recall && objectId && state.visitors?.find((body) => body.needs?.worn.includes(objectId));
  (settle as (event: PlaceEventData) => void)({
    type: "place.departed",
    payload: {
      ...(objectId !== undefined && { objectId }),
      ...(player && {
        player: { as: player.as, memberSpaceId: player.memberSpaceId, exit: player.exit },
      }),
      ...(along.length > 0 && { along }),
      ...(input.ground && input.residentExit && { residentExit: input.residentExit }),
      ...(isCharacter(traveller) &&
        residentTracks(input.ground, state, traveller, room.spaceId, along, {
          crossing: "departs",
          exit: input.residentExit,
        })),
      ...(input.recall && { recall: true }),
      ...(wearer && { wornBy: visitorKey(wearer) }),
      fromPlaceId: state.place!.placeId,
      fromSpaceId,
      ...(fromDeepWater && { fromDeepWater: true }),
      toPlaceId: room.placeId,
      toSpaceId: room.spaceId,
      toFrameId: room.frameId,
      reason,
      cargo: cargoOf(
        context.workingState(),
        moving,
        theirs.map(({ payload, dueAt }) => ({ objectId: payload.objectId, dueAt })),
        fastenings.filter(({ on }) => moving.has(on.entityId)).map(({ id }) => id),
        player?.body,
        player?.companions,
      ),
    },
  });
  endDwells(context, changes, moving, "object.retired");
  for (const { id } of theirs) {
    changes.scheduleMutations.push({ kind: "cancel", scheduleId: id });
    changes.schedules = cancelSchedule(changes.schedules, id);
  }
  return immediateCommandResult(context, changes);
}

function runDepart(context: WorldContext): HandlerOutput<WorldState, WorldHandlerExtra> {
  const { state, input } = context;
  const { objectId, toSpaceId, reason } = context.payload as Record<string, string>;
  const room = input.otherRooms?.find(({ spaceId }) => spaceId === toSpaceId);
  if (state.place === undefined || room === undefined) return refuse("payload.toSpaceId");
  if (input.player !== undefined)
    return departTo(context, {
      player: input.player,
      along: input.along ?? [],
      room,
      reason: reason!,
    });
  const traveller = findThing(state, objectId!);
  if (
    traveller === undefined ||
    !entityIsActive(traveller) ||
    (!input.recall && traveller.containment?.containerId !== undefined) ||
    traveller.useCondition?.lead !== undefined ||
    pendingTaskOf(state, traveller.objectId) !== undefined
  )
    return refuse("payload.objectId");
  return departTo(context, {
    objectId: traveller.objectId,
    along: input.along ?? [],
    room,
    reason: reason!,
  });
}

/** Why this place cannot hold who has come; `undefined` when it can. */
function turnedAway(state: WorldState, { departure, refuse: found }: PlaceCrossing) {
  if (found !== undefined) return found;
  const { cargo, toFrameId, toPlaceId } = departure;
  if (toPlaceId !== state.place?.placeId) return "place.other";
  if (!state.spatialFrames.some(({ frameId }) => frameId === toFrameId)) return "place.no-room";
  const arriving = new Set([
    departure.player?.as.principalId,
    ...(cargo.companions ?? []).map((one) => one.as.principalId),
  ]);
  if (
    cargo.entities.some(({ objectId }) => findThing(state, objectId) !== undefined) ||
    state.visitors?.some(
      (body) =>
        arriving.has(body.principalId) && (body.spaceId !== null || body.steppedOut !== undefined),
    )
  )
    return "place.already-here";
  // Births to come keep their room, here and among those who have come.
  const births =
    gestatingCount(state) +
    (cargo.lifecycle ?? []).filter(({ gestation }) => gestation !== null).length;
  if (thingsInWorld(state) + cargo.entities.length + births <= WORLD_MAX_THINGS) return undefined;
  const actors = [...state.entities, ...cargo.entities].filter(({ actor }) => actor !== undefined);
  return actors.length + births > LIFECYCLE_MAX_ENTRIES ? "place.actors-full" : "place.things-full";
}

function runAnswer(context: WorldContext): HandlerOutput<WorldState, WorldHandlerExtra> {
  const { state, input } = context;
  const { crossing } = input;
  const returns = (context.command.type as string) === "place.return";
  const { departureEventId } = context.payload as unknown as { departureEventId: string };
  if (
    crossing?.departureEventId !== departureEventId ||
    returns !== (crossing.refusal !== undefined) ||
    crossing.departedAt > state.simulationTime
  )
    return refuse("payload.departureEventId");
  const emit: (event: PlaceEventData) => "harm.consent" | undefined = physicalEmitter(context);
  const { departure, departedAt } = crossing;
  const { objectId, player, cargo, fromPlaceId, fromSpaceId } = departure;
  const answers = {
    ...(objectId !== undefined && { objectId }),
    departureEventId: crossing.departureEventId,
  };
  if (crossing.refusal !== undefined) {
    const { eventId: refusalEventId, check } = crossing.refusal;
    emit({
      type: "place.returned",
      payload: {
        ...{ ...answers, departedAt, refusalEventId, check, cargo },
        ...(player && { fromSpaceId: departure.toSpaceId }),
        ...(departure.wornBy && { wornBy: departure.wornBy }),
      },
    });
  } else {
    const turnAway = (check: string) => {
      emit({ type: "place.refused", payload: { ...answers, fromPlaceId, check } });
      return immediateCommandResult(context);
    };
    const check = turnedAway(state, crossing);
    if (check !== undefined) return turnAway(check);
    const frame = state.spatialFrames.find(({ frameId }) => frameId === departure.toFrameId)!;
    const actor = objectId && cargo.entities.find((one) => one.objectId === objectId);
    let arriving = cargo;
    let pose: PlaceDeparture["cargo"]["entities"][number]["pose"] = {
      frameId: frame.frameId,
      frameVersion: frame.version,
      coordinates: frame.origin,
    };
    if (departure.recall && actor && actor.carriage && actor.containment) {
      const { last: _last, ...carriage } = actor.carriage;
      pose = carriage.pose;
      const { heldBy: _held, heldFor: _for, ...root } = actor;
      const { containerId: _container, ...base } = actor.containment;
      const map = input.search?.map;
      const combined = {
        ...state,
        entities: withEntities(
          state.entities,
          cargo.entities.map((t) => [t.objectId, t] as const),
        ),
      };
      const destination =
        map &&
        recallPlacement(map, combined, actor, new Set(cargo.entities.map((t) => t.objectId)))
          .containerId;
      const returned = {
        ...root,
        carriage,
        containment: { ...base, ...(destination && { containerId: destination }) },
      };
      arriving = { ...cargo, entities: cargo.entities.map((t) => (t === actor ? returned : t)) };
    }
    const denied = emit({
      type: "place.arrived",
      payload: {
        ...answers,
        ...(actor &&
          isCharacter(actor) &&
          residentTracks(input.ground, state, actor, departure.toSpaceId, departure.along ?? [], {
            crossing: "arrives",
            exit: departure.residentExit,
          })),
        departedAt,
        fromPlaceId,
        fromSpaceId,
        spaceId: departure.toSpaceId,
        pose,
        ...(player && { player }),
        cargo: arriving,
      },
    });
    if (denied) return turnAway(denied);
  }
  let { schedules } = input;
  const scheduleMutations = [];
  for (const { objectId: id, dueAt } of cargo.decisions ?? []) {
    const item = decisionSchedule(
      context.workingState(),
      id,
      input.ids.next("ScheduleId"),
      (dueAt + state.simulationTime - departedAt) as SimTimeMs,
    );
    scheduleMutations.push({
      kind: "upsert" as const,
      scheduleId: item.id,
      dueAt: item.dueAt,
      payload: item.payload,
      item,
    });
    schedules = upsertSchedule(schedules, item);
  }
  return immediateCommandResult(context, { schedules, scheduleMutations });
}

/** Each string a payload gives, by itself or as the `id` or a field of what it gives, and where. */
function* namesIn(value: unknown, path = "payload"): Generator<readonly [string, string]> {
  if (typeof value === "string") yield [value, path];
  else if (typeof value === "object" && value !== null)
    for (const [key, item] of Object.entries(value)) yield* namesIn(item, `${path}.${key}`);
}

/** The commands of the production world kernel, by which `outsideRoom` tells what one acts on. */
export const WORLD_COMMANDS: WorldCommandRegistry = new CommandRegistry({ scoped: true });

/**
 * Where a member's own command names what stands in another room of its place than the one its sender
 * was checked for; `undefined` when nothing does. A place runs its rooms as one, so whoever may act in
 * one of them is held to it here. What a command only asks about may be anywhere, and so may what
 * time alone changes; the room someone is sent to is no act in it.
 */
export function outsideRoom(
  input: WorldKernelInput,
  thing: (objectId: string) => WorldState["entities"][number] | undefined,
  /** The rooms of the world and the frame each is laid out in, for a command that names a surface. */
  rooms: readonly { readonly id: string; readonly frame: { readonly frameId: string } }[] = [],
): string | undefined {
  const { asMember, authorizedSpaceId: room, input: stimulus } = input;
  const { place } = input.partition.state;
  if (
    place === undefined ||
    asMember !== true ||
    room === undefined ||
    stimulus.kind !== "command" ||
    input.crossing !== undefined ||
    // An author edits the whole of a world.
    input.branchAuthoringAuthorized === true ||
    input.livePromotionAuthorized === true
  )
    return undefined;
  const elsewhere = (objectId: string | undefined) => {
    const found = objectId === undefined ? undefined : thing(objectId);
    return found !== undefined && found.spaceId !== room;
  };
  if (elsewhere(input.attribution.effectiveActorId)) return "input.attribution";
  const { type } = stimulus.command;
  const payload = stimulus.command.payload as unknown as Readonly<Record<string, unknown>> | null;
  if (typeof payload !== "object" || payload === null) return undefined;
  const { scope } = WORLD_COMMANDS.lookup(type, payload.schemaVersion as number) ?? {};
  if (scope === undefined) return undefined;
  const { policy } = input.pack.pack;
  // Work on a surface changes what the surface is on, and a stretch of ground is in its frame's room.
  const host =
    scope === surfaceScope
      ? policy.surfaces?.zones.find(({ id }) => id === payload.zoneId)?.host
      : undefined;
  if (host !== undefined) {
    const region =
      host.kind === "region"
        ? input.partition.state.spatialRegions?.find(({ regionId }) => regionId === host.regionId)
        : undefined;
    const at =
      host.kind === "object"
        ? thing(host.objectId)?.spaceId
        : rooms.find(({ frame }) => frame.frameId === region?.frameId)?.id;
    if (at !== room) return "payload.zoneId";
  }
  const names = new Map([...namesIn(payload)].reverse());
  const { things = [], spaces = [], timed } = scope(payload, input);
  const encounter = CONFRONTATION_TYPES.has(type)
    ? policy.confrontations?.find(({ id }) => id === payload.id)
    : undefined;
  // An encounter is where it was declared, wherever its outcome sends them both.
  const acted =
    encounter === undefined ? things.filter((id) => !timed || names.has(id)) : [encounter.at];
  const other = acted.find(elsewhere);
  if (other !== undefined) return names.get(other) ?? "payload";
  const own = policy.places?.find(({ placeId }) => placeId === place.placeId)?.spaces;
  const reached = spaces.find((id) => id !== room && names.has(id) && own?.includes(id));
  return reached === undefined ? undefined : names.get(reached);
}

export function registerPlaceCommands(commands: WorldCommandRegistry): RegistrationResult {
  for (const type of PLACE_COMMAND_TYPES) {
    const registered = commands.register({
      type,
      version: 1,
      owner: WORLD_OWNER,
      expectedRevision: "required",
      scope: crossingScope,
      validatePayload: (payload) => validatePayload(type, payload),
      handler: type === "place.depart" ? runDepart : runAnswer,
    });
    if (!registered.ok) return registered;
  }
  return { ok: true };
}
