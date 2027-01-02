import { decodeOpaqueId, type SpaceId } from "@clockgrove/contracts";
import {
  borneBy,
  createWorldState,
  type GamePerson,
  personaHolder,
  rememberedPlaces,
  type StayEnding,
  samePerson,
  type Track,
  type VisitorBody,
  visitedPlace,
  type WorldState,
  walkTracks,
} from "@clockgrove/domain";
import {
  arrivalExit,
  commonsVisitorMap,
  observedMove,
  type PlaceHalf,
  placeAfter,
  placeBefore,
  type VisitorMap,
  type VisitorTransition,
  visitorAudience,
  visitorInventory,
  visitorWitnesses,
  walkMarks,
} from "@clockgrove/kernel";
import { type CanonicalNode, decodeCanonicalNode } from "../canonical-node.js";
import { computePayloadHash } from "../journal-verification.js";
import { PartitionStateIntegrityError } from "../partition-state.js";

import type { VisitorAct } from "./act.js";
import { stayEndingOf } from "./ending.js";

type WitnessedVisit = VisitorTransition &
  Pick<VisitorBody, "places"> & {
    readonly arrivalWay?: string;
    readonly tracks?: readonly Track[];
    readonly playerNeeds?: true;
    /** How they were when they left the world from another of its places. */
    readonly from?: PersonAsLeft;
    /** Present when the player gave up the right to come back, or was removed. */
    readonly forGood?: StayEnding;
    readonly heardArrivals?: readonly string[];
    readonly heardDepartures?: readonly string[];
    readonly arrivals: readonly string[];
    readonly departures: readonly string[];
  };

export function witnessedVisit(
  transition: VisitorTransition,
  state: WorldState,
  actor:
    | "no-visitor-map"
    | (Pick<
        VisitorAct,
        "principalId" | "worldMembershipId" | "personaId" | "perception" | "senses"
      > &
        Partial<Pick<VisitorAct, "current">> & {
          readonly policy: VisitorMap;
          readonly installed?: Pick<VisitorAct["installed"], "facts">;
          readonly crossingInventory?: readonly string[];
          readonly sharedPassenger?: boolean;
        }),
  after = state,
): WitnessedVisit {
  if (actor !== "no-visitor-map") {
    const act = actor;
    const at = (room: SpaceId | null, world: WorldState) =>
      room ? visitorAudience(world, room, act, act.perception?.policy) : { seen: [], heard: [] };
    const into = at(placeAfter(transition), after);
    const origin =
      transition.kind === "moved" && transition.crossing && transition.crossing !== "departs"
        ? null
        : placeBefore(transition);
    const from = at(origin, state);
    // Sight already accounts for ordinary footsteps. Keep both senses for a noisy crossing.
    const footsteps = ({ seen, heard }: ReturnType<typeof at>) => {
      if (transition.kind === "moved" && transition.laden) return heard;
      const visible = new Set(seen);
      return heard.filter((id) => !visible.has(id));
    };
    const heardArrivals = footsteps(into),
      heardDepartures = footsteps(from);
    const inventory = () => {
      if (act.crossingInventory) return act.crossingInventory;
      const held = visitorInventory(act.current?.possessions ?? [], act.personaId);
      const lift =
        transition.kind === "moved" &&
        transition.crossing === "departs" &&
        borneBy(state, personaHolder(act.personaId), transition.fromSpaceId);
      return lift ? [...held, lift.objectId] : held;
    };
    const map =
      transition.kind === "moved"
        ? commonsVisitorMap(
            act.policy,
            state.commons,
            act.personaId,
            state.simulationTime,
            transition.fromSpaceId,
          )
        : act.policy;
    const arrivalWay =
      act.perception &&
      transition.kind === "moved" &&
      transition.exit &&
      (into.seen.length || heardArrivals.length) &&
      arrivalExit(map, transition);
    const places = observedMove(
      act.policy,
      act,
      state,
      after,
      origin,
      placeAfter(transition),
      act.senses,
    );
    return {
      ...transition,
      ...(places.length && { places }),
      ...(arrivalWay && { arrivalWay }),
      ...(transition.kind === "moved" &&
        transition.exit &&
        !act.sharedPassenger &&
        walkMarks(
          act.installed?.facts ? { ...map, facts: act.installed.facts } : map,
          state,
          transition,
          undefined,
          inventory(),
        )),
      arrivals: into.seen,
      departures: from.seen,
      ...(heardArrivals.length && { heardArrivals }),
      ...(heardDepartures.length && { heardDepartures }),
    };
  }
  if (transition.kind === "left")
    return {
      ...transition,
      arrivals: [],
      departures: visitorWitnesses(state, transition.spaceId).arrivals,
    };
  return {
    ...transition,
    ...visitorWitnesses(
      state,
      transition.spaceId,
      transition.kind === "moved" ? transition.fromSpaceId : undefined,
    ),
  };
}

/** What stays with a person whichever place they next stand in. */
export type PersonAsLeft = Pick<
  VisitorBody,
  "playerName" | "needs" | "knowHow" | "lessons" | "tiredUntil" | "moves" | "stallPaidOnce"
>;

function placeHalf(value: unknown): PlaceHalf {
  if (value !== "departs" && value !== "arrives" && value !== "returns")
    throw new PartitionStateIntegrityError("malformed-document");
  return value;
}

/** Whether `actorId` is a character a visitor in `spaceId` can address now. */
export function characterPresent(state: WorldState, spaceId: SpaceId, actorId: string) {
  return visitorWitnesses(state, spaceId).arrivals.includes(actorId);
}

/** The witnesses an event names, each a decoded object id. */
export function witnessIds(value: unknown) {
  if (!Array.isArray(value)) throw new PartitionStateIntegrityError("malformed-document");
  return value.map((id) => decodeOpaqueId(id, "ObjectId"));
}

// One transition can observe only the room left and the room entered.
const observations = visitedPlace.array().max(2);
/** Game placement and recovery move the body as part of their own journal fact. */
export function rememberPlacement(state: WorldState, by: GamePerson, places: unknown) {
  if (places === undefined) return state;
  const views = observations.safeParse(places);
  if (!views.success) throw new PartitionStateIntegrityError("malformed-document");
  const visitors = state.visitors?.map((body) =>
    samePerson(body, by) ? { ...body, ...rememberedPlaces(body, views.data) } : body,
  );
  return createWorldState({ ...state, ...(visitors && { visitors }) });
}

export function decodeVisitorTransition(event: unknown): WitnessedVisit {
  if (typeof event !== "object" || !event || !("payload" in event) || !("payloadHash" in event))
    throw new PartitionStateIntegrityError("malformed-document");
  const { payload, payloadHash } = event;
  if (
    typeof payload !== "object" ||
    !payload ||
    !("kind" in payload) ||
    !("spaceId" in payload) ||
    !("arrivals" in payload) ||
    !("departures" in payload) ||
    computePayloadHash(payload) !== payloadHash
  )
    throw new PartitionStateIntegrityError("malformed-document");
  const spaceId = decodeOpaqueId(payload.spaceId, "SpaceId");
  const places = "places" in payload ? observations.safeParse(payload.places) : undefined;
  if (places && !places.success) throw new PartitionStateIntegrityError("malformed-document");
  const details = {
    ...(places && { places: places.data }),
    ...("heardArrivals" in payload && { heardArrivals: witnessIds(payload.heardArrivals) }),
    ...("heardDepartures" in payload && { heardDepartures: witnessIds(payload.heardDepartures) }),
  };
  const arrivals = witnessIds(payload.arrivals);
  const departures = witnessIds(payload.departures);
  if (payload.kind === "joined" && departures.length === 0)
    return {
      kind: "joined",
      spaceId,
      ...details,
      arrivals,
      departures,
      ...("playerNeeds" in payload &&
        payload.playerNeeds === true && { playerNeeds: true as const }),
      ...("from" in payload && {
        from: decodeCanonicalNode(payload.from as CanonicalNode) as PersonAsLeft,
      }),
    };
  if (
    payload.kind === "left" &&
    arrivals.length === 0 &&
    Object.keys(payload).length === 4 + Object.keys(details).length + Number("forGood" in payload)
  )
    return {
      kind: "left",
      spaceId,
      arrivals,
      departures,
      ...details,
      ...("forGood" in payload && { forGood: stayEndingOf(payload.forGood) }),
    };
  if (
    payload.kind === "moved" &&
    "exit" in payload &&
    typeof payload.exit === "string" &&
    "fromSpaceId" in payload
  ) {
    const fromSpaceId = decodeOpaqueId(payload.fromSpaceId, "SpaceId");
    const tracks = "tracks" in payload ? walkTracks.safeParse(payload.tracks) : undefined;
    if (
      tracks &&
      (!tracks.success ||
        tracks.data.some((track) =>
          track.direction === "toward"
            ? track.spaceId !== fromSpaceId || track.exit !== payload.exit
            : track.spaceId !== spaceId,
        ))
    )
      throw new PartitionStateIntegrityError("malformed-document");
    return {
      kind: "moved",
      ...details,
      arrivals,
      departures,
      spaceId,
      exit: payload.exit,
      ...("arrivalWay" in payload &&
        typeof payload.arrivalWay === "string" && { arrivalWay: payload.arrivalWay }),
      ...(tracks && { tracks: tracks.data }),
      fromSpaceId,
      ...("laden" in payload && payload.laden === true && { laden: true as const }),
      ...("crossing" in payload && { crossing: placeHalf(payload.crossing) }),
    };
  }
  throw new PartitionStateIntegrityError("malformed-document");
}
