import {
  type AttributionEnvelope,
  type CommandEnvelope,
  type CommandId,
  decodeOpaqueId,
  type EventId,
  type SimTimeMs,
} from "@clockgrove/contracts";
import {
  type PlaceDeclaration,
  type PlaceEventData,
  type PlayerCrossing,
  placeOfSpace,
} from "@clockgrove/domain";
import { canonicalBytes, type PlaceCrossing, sha256Hex } from "@clockgrove/kernel";
import { TRUSTED_ID_PREFIX } from "../authority-decision.js";
import { decodeCanonicalNode } from "../canonical-node.js";
import type { StoredEvent } from "../journal-reader.js";
import {
  CLOCK_POLICY_CHANGED,
  decodeTimelineClockPolicy,
  isWorldClockControl,
  type TimelineClockPolicy,
} from "../timeline-clock.js";
import { VISITOR_TRANSITION } from "../visitor/events.js";
import { homeOf } from "../world-places.js";
import { TRUSTED_COMMAND_ISSUED_AT, type WorldCommandRequest } from "./types.js";

// What one place of a world records because of what another recorded
// ([places](../../../../docs/protocols/places.md)).

/** Events that another place answers. Of the clock's changes only the world's own are for others. */
export const PLACE_MESSAGE_EVENTS = Object.freeze([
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
  readonly rootActionId: AttributionEnvelope["causalRootActionId"];
}

/** The type of the command that records a changed clock in each other place. */
export const PLACE_CLOCK = "place.clock";

/**
 * Whether an event of `PLACE_MESSAGE_EVENTS` is for others: of the clock's, only the world's are, and
 * what the first place hands on of them.
 */
export const isForOtherPlaces = ({
  type,
  payload,
}: Pick<RecordedPlaceEvent, "type" | "payload">): boolean => {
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
}> &
  (
    | Readonly<{ kind: "arrive" | "return"; crossing: PlaceCrossing }>
    | Readonly<{ kind: "clock"; clockPolicy: TimelineClockPolicy }>
    | Readonly<{ kind: "weather"; rainIntensity: number }>
  );

const kernelEventOf = <T>({ payload }: Pick<RecordedPlaceEvent, "payload">): T =>
  decodeCanonicalNode((payload as { readonly kernelEvent: unknown }).kernelEvent) as T;

type Recorded<Type extends PlaceEventData["type"]> = Extract<PlaceEventData, { type: Type }>;

/** The departure a refusal answers, whose traveller goes back. */
export function refusedDeparture(refusal: RecordedPlaceEvent): EventId {
  return kernelEventOf<Recorded<"place.refused">>(refusal).payload.departureEventId;
}

/** Who the player on the way is where they go, and by which room's membership, by an event of `PLACE_MESSAGE_EVENTS`; nobody mostly. */
export function crossingPlayer(
  event: Pick<RecordedPlaceEvent, "type" | "payload">,
): PlayerCrossing | undefined {
  if (event.type !== "place.departed") return undefined;
  return kernelEventOf<Recorded<"place.departed">>(event).payload.player;
}

/** The command, in the other place, that answers a crossing's event once it is delivered. */
export function crossingAnswer(event: StoredEvent): CommandId | undefined {
  const { eventId, type } = event;
  if (type !== "place.departed" && type !== "place.refused") return undefined;
  const { payload } = kernelEventOf<Recorded<"place.departed" | "place.refused">>(event);
  return placeMessageCommandId({
    eventId,
    toPlaceId: "toPlaceId" in payload ? payload.toPlaceId : payload.fromPlaceId,
  });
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
): readonly PlaceMessage[] {
  const from = placeOfSpace({ places }, event.spaceId);
  const to = (place: PlaceDeclaration) => ({
    eventId: event.eventId,
    toPlaceId: place.placeId,
    toSpaceId: homeOf(place),
    at: event.simulationTime as SimTimeMs,
    rootActionId: event.rootActionId,
    commandId: event.commandId,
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

/** `trusted:place:<digest>`: the one command with which a place answers one event of another. */
export function placeMessageCommandId({
  eventId,
  toPlaceId,
}: Pick<PlaceMessage, "eventId" | "toPlaceId">): CommandId {
  return decodeOpaqueId(
    `${PLACE_MESSAGE_ID_PREFIX}${sha256Hex(canonicalBytes([eventId, toPlaceId]))}`,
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
    message.kind === "weather"
      ? ["world.weather.set", { schemaVersion: 2, rainIntensity: message.rainIntensity }]
      : message.kind === "clock"
        ? [PLACE_CLOCK, { schemaVersion: 1, clockEventId: message.eventId }]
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
