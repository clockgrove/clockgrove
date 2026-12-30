import {
  type AttributionEnvelope,
  type CommandEnvelope,
  type CommandId,
  decodeOpaqueId,
  type EventId,
  type SimTimeMs,
} from "@clockgrove/contracts";
import {
  applyKeptClosures,
  closuresHere,
  type PlaceCargo,
  type PlaceDeclaration,
  type PlaceDeparture,
  type PlaceEventData,
  type PlayerCrossing,
  placeOfSpace,
  undoneFactOf,
} from "@clockgrove/domain";
import {
  canonicalBytes,
  type PlaceCrossing,
  type RecallRequest,
  recallRequestOf,
  sha256Hex,
} from "@clockgrove/kernel";
import { TRUSTED_ID_PREFIX } from "../authority-decision.js";
import { decodeCanonicalNode } from "../canonical-node.js";
import type { StoredEvent } from "../journal-reader.js";
import {
  CLOCK_POLICY_CHANGED,
  decodeTimelineClockPolicy,
  isWorldClockControl,
  type TimelineClockPolicy,
} from "../timeline-clock.js";
import { decodeStayEnded, type EndedPlayer, stayEndingOf } from "../visitor/ending.js";
import { VISITOR_COMMONS, VISITOR_ENDED, VISITOR_TRANSITION } from "../visitor/events.js";
import { isRecord } from "../visitor/reading.js";
import { homeOf } from "../world-places.js";
import { TRUSTED_COMMAND_ISSUED_AT, type WorldCommandRequest } from "./types.js";

// What one place of a world records because of what another recorded
// ([places](../../../../docs/protocols/places.md)).

/**
 * Events a place can answer. The journal reader narrows these by fact and clock scope.
 */
export const PLACE_MESSAGE_EVENTS = Object.freeze([
  VISITOR_COMMONS,
  VISITOR_TRANSITION,
  VISITOR_ENDED,
  "place.departed",
  "place.refused",
  CLOCK_POLICY_CHANGED,
  "weather.changed",
] as const);

/** A recorded event as a place's owner reads it back from the journal to answer it. */
export interface RecordedPlaceEvent {
  readonly eventId: EventId;
  readonly commandId: CommandId;
  readonly type: string;
  readonly spaceId: string;
  readonly simulationTime: bigint;
  readonly payload: unknown;
  /** Whose event it is, for one a player makes. */
  readonly player?: EndedPlayer;
  readonly rootActionId: AttributionEnvelope["causalRootActionId"];
}

/** The type of the command that records a changed clock in each other place. */
export const PLACE_CLOCK = "place.clock";

/**
 * Only undo and recall requests leave the commons, and only a departure for good is told of a visitor.
 * Local pace changes stay local.
 */
export const isForOtherPlaces = ({
  type,
  payload,
}: Pick<RecordedPlaceEvent, "type" | "payload">): boolean => {
  if (type === VISITOR_COMMONS)
    return !!(
      recallRequestOf((payload as { fact?: unknown }).fact) ??
      undoneFactOf((payload as { readonly fact?: unknown }).fact)
    );
  if (type === VISITOR_TRANSITION || type === VISITOR_ENDED)
    return isRecord(payload) && payload.forGood !== undefined && payload.elsewhere === undefined;
  if (type !== CLOCK_POLICY_CHANGED) return true;
  const { reason } = payload as { readonly reason: unknown };
  return reason === PLACE_CLOCK || isWorldClockControl(reason);
};

/** One event for one place, which answers it once. */
export type PlaceMessage = Readonly<{
  /** The event answered, which is the cause of what is recorded. */
  eventId: EventId;
  toPlaceId: string;
  /** The space the place's owner is named by. */
  toSpaceId: string;
  /** World time of the event, which nothing recorded because of it comes before. */
  at: SimTimeMs;
  rootActionId: RecordedPlaceEvent["rootActionId"];
  /** The command that recorded the event answered. */
  commandId: CommandId;
  /** The line of a world that can go back, as the event was read: it is answered on no other. */
  undoLine?: bigint;
  /** How many answers of this place to the event undos took back: the next is another command. */
  takenBack?: number;
}> &
  (
    | Readonly<{ kind: "arrive" | "return"; crossing: PlaceCrossing }>
    | Readonly<{ kind: "recall"; request: RecallRequest }>
    | Readonly<{ kind: "clock"; clockPolicy: TimelineClockPolicy }>
    | Readonly<{ kind: "weather"; rainIntensity: number }>
    | Readonly<{ kind: "ended"; player: EndedPlayer; by?: string }>
    /** Recorded with the undo itself: its delivery finds the receipt, and wakes the place's owner to it. */
    | Readonly<{ kind: "undo" }>
  );

const kernelEventOf = <T>({ payload }: Pick<RecordedPlaceEvent, "payload">): T =>
  decodeCanonicalNode((payload as { readonly kernelEvent: unknown }).kernelEvent) as T;

type Recorded<Type extends PlaceEventData["type"]> = Extract<PlaceEventData, { type: Type }>;

/** What the travellers bring when an undo restored their departure but kept a later closure. */
export function cargoAfterUndo(cargo: PlaceCargo, fact: unknown) {
  return applyKeptClosures(cargo, closuresHere(cargo, undoneFactOf(fact)?.closures));
}

/** The departure a refusal answers, whose traveller goes back. */
export function refusedDeparture(refusal: RecordedPlaceEvent): EventId {
  return kernelEventOf<Recorded<"place.refused">>(refusal).payload.departureEventId;
}

/** Who the player on the way is where they go, and by which room's membership, by an event of `PLACE_MESSAGE_EVENTS`; nobody mostly. */
export function crossingPlayer(event: Pick<RecordedPlaceEvent, "type" | "payload">):
  | (PlayerCrossing & {
      readonly companions?: readonly Pick<PlayerCrossing, "as" | "memberSpaceId">[];
    })
  | undefined {
  const departure = departingPlayers(event);
  if (!departure?.player) return undefined;
  const { player, cargo } = departure;
  return cargo.companions
    ? {
        ...player,
        companions: cargo.companions.map(({ as, memberSpaceId }) => ({ as, memberSpaceId })),
      }
    : player;
}

export function departingPlayers(
  event: Pick<RecordedPlaceEvent, "type" | "payload">,
): PlaceDeparture | undefined {
  if (event.type === "place.departed")
    return kernelEventOf<Recorded<"place.departed">>(event).payload;
  return undefined;
}

/** Where a world that can go back stood as an event was read, and the answers to it taken back, by place. */
export interface AnsweredOn {
  readonly undoLine: bigint;
  readonly takenBack: ReadonlyMap<string, number>;
}

/**
 * The command by which a player who joins again last left the world from another of its places: they are
 * as it left them, so it is their joining's cause.
 */
export function rejoinCause({
  type,
  payload,
  causationId,
}: Pick<StoredEvent, "type" | "payload" | "causationId">): CommandId | undefined {
  if (type !== VISITOR_TRANSITION || causationId === undefined) return undefined;
  if ((payload as { readonly kind?: unknown }).kind !== "joined") return undefined;
  return decodeOpaqueId(causationId.slice(0, causationId.lastIndexOf(":event:")), "CommandId");
}

/**
 * The messages an event is for other places. `departed` is the departure a refusal answers.
 */
export function placeMessages(
  places: readonly PlaceDeclaration[],
  event: RecordedPlaceEvent,
  departed?: RecordedPlaceEvent,
  line?: AnsweredOn,
): readonly PlaceMessage[] {
  const from = placeOfSpace({ places }, event.spaceId);
  const to = (place: PlaceDeclaration) => ({
    eventId: event.eventId,
    toPlaceId: place.placeId,
    toSpaceId: homeOf(place),
    at: event.simulationTime as SimTimeMs,
    rootActionId: event.rootActionId,
    commandId: event.commandId,
    ...(line && { undoLine: line.undoLine, takenBack: line.takenBack.get(homeOf(place)) ?? 0 }),
  });
  const named = (placeId: string) => {
    const place = places.find((item) => item.placeId === placeId);
    if (place === undefined) throw new TypeError("a traveller crosses between declared places");
    return place;
  };
  if (event.type === "place.departed") {
    const { payload: departure } = kernelEventOf<Recorded<"place.departed">>(event);
    return [
      {
        ...to(named(departure.toPlaceId)),
        kind: "arrive",
        crossing: {
          departureEventId: event.eventId,
          departedAt: event.simulationTime as SimTimeMs,
          departure,
        },
      },
    ];
  }
  if (event.type === "place.refused") {
    const { payload: refused } = kernelEventOf<Recorded<"place.refused">>(event);
    if (departed?.eventId !== refused.departureEventId)
      throw new TypeError("a refusal is read with its departure");
    const { payload: departure } = kernelEventOf<Recorded<"place.departed">>(departed);
    return [
      {
        ...to(named(departure.fromPlaceId)),
        kind: "return",
        crossing: {
          departureEventId: departed.eventId,
          departedAt: departed.simulationTime as SimTimeMs,
          departure,
          refusal: { eventId: event.eventId, check: refused.check },
        },
      },
    ];
  }
  if (event.type === VISITOR_COMMONS) {
    const request = recallRequestOf((event.payload as { fact?: unknown }).fact);
    if (request) {
      const owner = placeOfSpace({ places }, request.from);
      if (!owner) throw new TypeError("missing recall source");
      return [{ ...to(owner), kind: "recall", request }];
    }
    return places
      .filter((place) => place !== from)
      .map((place) => ({ ...to(place), kind: "undo" }) as const);
  }
  if (event.type === VISITOR_TRANSITION || event.type === VISITOR_ENDED) {
    if (!isForOtherPlaces(event)) return [];
    const ended = event.type === VISITOR_ENDED ? decodeStayEnded(event.payload) : undefined;
    const player = ended?.player ?? event.player;
    if (!player) throw new TypeError("a departure is read with its player");
    const { by } =
      ended?.forGood ?? stayEndingOf((event.payload as { readonly forGood: unknown }).forGood);
    return places
      .filter((place) => place !== from)
      .map((place) => ({ ...to(place), kind: "ended", player, ...(by && { by }) }) as const);
  }
  const others = places.slice(1).map(to);
  const first = places[0];
  if (event.type === CLOCK_POLICY_CHANGED) {
    if (first === undefined || !isForOtherPlaces(event)) return [];
    const clockPolicy = decodeTimelineClockPolicy(
      decodeCanonicalNode((event.payload as { readonly clockPolicy: unknown }).clockPolicy),
    );
    // The end of a game stops the world wherever it was played. The first place hears of it and hands
    // it on like its own controls, so every place takes the clock's changes in that one order.
    if (from === first) return others.map((other) => ({ ...other, kind: "clock", clockPolicy }));
    const { reason } = event.payload as { readonly reason: unknown };
    return reason === PLACE_CLOCK ? [] : [{ ...to(first), kind: "clock", clockPolicy }];
  }
  if (event.type === "weather.changed" && from === first) {
    const { payload } = kernelEventOf<{ payload: { rainIntensity: number } }>(event);
    return others.map((other) => ({
      ...other,
      kind: "weather",
      rainIntensity: payload.rainIntensity,
    }));
  }
  return [];
}

const PLACE_MESSAGE_ID_PREFIX = `${TRUSTED_ID_PREFIX}place:`;

/** Whether a command answers an event of another place, where its cause is then found. */
export const answersAnotherPlace = (commandId: string): boolean =>
  commandId.startsWith(PLACE_MESSAGE_ID_PREFIX);

/** `trusted:place:<digest>`: the one command with which a place answers one event of another, once more
 * after each answer an undo took back. */
export function placeMessageCommandId({
  eventId,
  toPlaceId,
  takenBack = 0,
}: Pick<PlaceMessage, "eventId" | "toPlaceId" | "takenBack">): CommandId {
  const answered = [eventId, toPlaceId, ...(takenBack > 0 ? [takenBack] : [])];
  return decodeOpaqueId(
    `${PLACE_MESSAGE_ID_PREFIX}${sha256Hex(canonicalBytes(answered))}`,
    "CommandId",
  );
}

/** Every byte derives from the answered event, so a second delivery finds the first one's receipt. */
export function placeMessageCommand(
  request: Pick<WorldCommandRequest, "authorization"> & {
    readonly target: Pick<
      CommandEnvelope<string, unknown>["target"],
      "tenantId" | "worldId" | "timelineId"
    >;
  },
  message: PlaceMessage,
): CommandEnvelope<string, unknown> {
  const { tenantId, worldId, timelineId } = request.target;
  const commandId = placeMessageCommandId(message);
  const [type, payload] =
    message.kind === "recall"
      ? [
          "place.depart",
          {
            schemaVersion: 1,
            objectId: message.request.objectId,
            toSpaceId: message.request.home,
            reason: "Called back to its first place.",
          },
        ]
      : message.kind === "weather"
        ? ["world.weather.set", { schemaVersion: 2, rainIntensity: message.rainIntensity }]
        : message.kind === "clock"
          ? [PLACE_CLOCK, { schemaVersion: 1, clockEventId: message.eventId }]
          : message.kind === "ended"
            ? ["place.ended", { schemaVersion: 1, endedEventId: message.eventId }]
            : message.kind === "undo"
              ? ["place.undo", { schemaVersion: 1, undoneEventId: message.eventId }]
              : [
                  `place.${message.kind}`,
                  { schemaVersion: 1, departureEventId: message.crossing.departureEventId },
                ];
  return {
    schemaVersion: 1,
    commandId,
    type,
    target: { version: 1, tenantId, worldId, timelineId, kind: "world", id: worldId },
    expected: {},
    issuedAt: TRUSTED_COMMAND_ISSUED_AT,
    context: {
      version: 1,
      correlationId: decodeOpaqueId(commandId, "CorrelationId"),
      requestId: commandId,
    },
    attribution: {
      principalId: request.authorization.principalId,
      effectiveActorId: "clockgrove:place",
      causalRootActionId: message.rootActionId,
      immediateCauseId: message.commandId,
    },
    payload,
  } as CommandEnvelope<string, unknown>;
}
