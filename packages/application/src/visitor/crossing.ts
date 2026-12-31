import {
  type PlaceDeclaration,
  placeOfSpace,
  type VisitorIdentity,
  type WorldBehaviorPolicy,
  type WorldState,
} from "@clockgrove/domain";
import {
  createDeterministicIdSource,
  executeWorldKernel,
  restoreNamedRandomState,
  type VisitorTransition,
  type WorldKernelInput,
} from "@clockgrove/kernel";
import { PlacesUnreadError } from "../world-command/errors.js";
import type { WorldCommandAppend } from "../world-command/types.js";
import { type ElsewhereInWorld, WORLD_COMMAND_ID_STREAM } from "../world-command/types.js";
import { homeOf, roomsElsewhere } from "../world-places.js";
import { refused, type VisitorAct } from "./act.js";
import { VISITOR_TRANSITION } from "./events.js";
import { travellingParty } from "./party.js";
import { witnessedVisit } from "./transitions.js";

// A player's own way into another place of the world ([places](../../../../docs/protocols/places.md)).

/** Whether a room is out of the place whose state this is; never in a world of one place. */
export const outOfPlace = (
  policy: Pick<WorldBehaviorPolicy, "places">,
  { place }: Pick<WorldState, "place">,
  spaceId: string,
): boolean => place !== undefined && placeOfSpace(policy, spaceId)?.placeId !== place.placeId;

/** Give a hypothetical walk the same destination frame as a real departure. */
export function withRoomFrame(
  state: WorldState,
  frameId: WorldState["spatialFrames"][number]["frameId"],
): WorldState {
  if (state.spatialFrames.some((frame) => frame.frameId === frameId)) return state;
  // Only the remote frame's existence matters for the ordinary mobility judgment.
  const { parentFrameId: _, parentTransform: _transform, ...frame } = state.spatialFrames[0]!;
  const spatialFrames = [...state.spatialFrames, { ...frame, frameId: frameId }].sort(
    (left, right) => (left.frameId < right.frameId ? -1 : 1),
  );
  return { ...state, spatialFrames };
}

/** What a way into another place answers whoever may not take it so. */
export const leadsOut = (why: string): WorldCommandAppend => ({
  ...refused({ code: "other-place", reason: `That way leads out of this place. ${why}` }),
  visitorDenial: "policy-denied",
});

/** Who the player is in the place they go to: only the rooms players act there by count. */
function memberOf(
  { places = [] }: Pick<WorldBehaviorPolicy, "places">,
  to: PlaceDeclaration | undefined,
  entrySpaceId: string,
  { memberships }: ElsewhereInWorld,
) {
  if (to === undefined) return undefined;
  const rooms = to === places[0] ? [entrySpaceId, homeOf(to)] : [homeOf(to)];
  return rooms
    .map((room) => memberships.find(({ spaceId }) => spaceId === room))
    .find((member) => member !== undefined);
}

/**
 * The player leaves for a room of another place, with all they hold and lead: nobody is here any more
 * who was, and the event that says so holds them. What their hands and the way allow is judged as for
 * any other room.
 */
export function crossPlaces(
  act: VisitorAct,
  moved: Extract<VisitorTransition, { kind: "moved" }>,
  recovery?: { state: WorldState; payload: object },
): WorldCommandAppend {
  const state = recovery?.state ?? act.state;
  const { installed, behavior, locked, personaId, principalId, spaceId } = act;
  const { elsewhere } = locked;
  if (elsewhere === undefined) throw new PlacesUnreadError();
  if (locked.physicalBranch) return leadsOut("Nobody goes there in a preview.");
  const to = placeOfSpace(behavior.policy, spaceId);
  const member = memberOf(behavior.policy, to, installed.policy.entrySpaceId, elsewhere);
  if (member === undefined) return leadsOut("You have no place of your own where it goes.");
  const body = state.visitors?.find(
    (one) =>
      one.principalId === principalId &&
      one.worldMembershipId === act.worldMembershipId &&
      one.personaId === personaId,
  );
  if (body?.spaceId !== moved.fromSpaceId)
    throw new TypeError("a player crosses from where they are");
  const [room] = roomsElsewhere(behavior.policy, state.place!.placeId, [
    ...(installed.spaceDefinitions ?? []),
  ]).filter((one) => one.spaceId === spaceId);
  if (room === undefined) throw new TypeError("a way leads to an installed room");
  const here = withRoomFrame(state, room.frameId);
  const party = recovery
    ? {
        along: state.entities
          .flatMap((item) =>
            item.spaceId === body.spaceId &&
            item.heldBy?.kind === "persona" &&
            item.heldBy.personaId === personaId
              ? [item.objectId]
              : [],
          )
          .sort(),
        companions: [],
        laden: false,
        jointPersonas: undefined,
        stopped: undefined,
      }
    : travellingParty(
        { ...act, state: here, current: { ...act.current, state: here } },
        body,
        moved,
        (other) => {
          const memberships = elsewhere.company?.get(other.principalId);
          const destination =
            memberships &&
            memberOf(behavior.policy, to, installed.policy.entrySpaceId, {
              ...elsewhere,
              memberships,
            });
          return (
            destination && {
              body: other,
              as: identityOf(destination, other.principalId),
              memberSpaceId: destination.spaceId,
            }
          );
        },
      );
  if ("refusal" in party) return party.refusal;
  if ("blocked" in party) return leadsOut("You cannot take that load through together.");
  const { along, laden, companions } = party;
  const { schedules, randomState } = locked.document;
  const left = executeWorldKernel({
    partition: {
      ...{ schemaVersion: 1, partitionId: state.partitionId, revision: state.revision },
      state,
    },
    input: {
      kind: "command",
      command: {
        ...act.request.command,
        type: "place.depart",
        expected: { partitionRevision: state.revision },
        payload: {
          ...{ schemaVersion: 1, objectId: personaId, toSpaceId: spaceId },
          reason: recovery ? "After a setback." : `By ${moved.exit}.`,
        },
      },
    },
    simulationTime: state.simulationTime,
    attribution: act.attribution,
    policies: {
      schemaVersion: 1,
      policyVersions: { routine: behavior.policy.version },
      policy: behavior.policy,
    },
    pack: {
      ...{ schemaVersion: 1, packId: behavior.packId, packVersion: behavior.packVersion },
      pack: behavior,
    },
    randomState: restoreNamedRandomState(randomState),
    ids: createDeterministicIdSource({
      commandId: act.commandId,
      eventIndex: Number(state.revision),
      randomStream: WORLD_COMMAND_ID_STREAM,
    }),
    schedules,
    otherRooms: [room],
    along,
    passages: installed.policy,
    ...(installed.policy.playerNeeds?.harmSteps?.deepWater && {
      search: { map: installed.policy },
    }),
    player: {
      companions,
      ...{ body, as: identityOf(member, principalId) },
      ...{ memberSpaceId: member.spaceId, exit: moved.exit },
    },
  } as unknown as WorldKernelInput);
  if (!left.ok) {
    const { check, code, path } = left.error;
    if (!check?.startsWith("place.")) throw new TypeError(`${code} at ${path}`);
    if (check === "place.held-by-hold")
      return leadsOut("End the holding before taking the thing to another place.");
    return leadsOut("Something you carry or lead is bound to this place.");
  }
  const { events, state: changed, schedules: remaining } = left.result;
  const transition = { ...moved, crossing: "departs", ...(laden && { laden }) } as const;
  // A remote wake has a witnessed fall, but no walk out of the room.
  const visit = recovery
    ? { ...transition, arrivals: [], departures: [] }
    : witnessedVisit(transition, act.state, act);
  const append = act.append(VISITOR_TRANSITION, visit, {
    ...(recovery && { beforeDeparture: recovery.payload }),
    ...{ lifecycle: events, changed, remaining },
    // From now on they act by the membership that this room of the other place knows them by.
    receipt: { crossing: { spaceId: member.spaceId } },
  });
  return {
    ...append,
    ...(party.jointPersonas && { jointPersonas: party.jointPersonas }),
    ...(party.stopped?.size && { stoppedFollowers: party.stopped }),
  };
}

const identityOf = (
  { worldMembershipId, personaId }: ElsewhereInWorld["memberships"][number],
  principalId: VisitorIdentity["principalId"],
): VisitorIdentity => ({ principalId, worldMembershipId, personaId });
