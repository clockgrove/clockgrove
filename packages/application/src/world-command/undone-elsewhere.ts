import { decodeOpaqueId, type EventId } from "@clockgrove/contracts";
import {
  applyKeptClosures,
  applyKeptPoints,
  closuresHere,
  createWorldState,
  discardedOrders,
  forgetDiscardedOrders,
  type GameDeclaration,
  keptThroughUndo,
  type PlaceDeclaration,
  undoneFactOf,
} from "@clockgrove/domain";
import type { JournalExecuteRequest } from "../journal.js";
import { PartitionStateIntegrityError } from "../partition-state.js";
import { CLOCK_POLICY_CHANGED, clockChange, UNDO, undoneClockPolicy } from "../timeline-clock.js";
import { stillEnded } from "../visitor/ending.js";
import { resumedContinuation } from "../world-continuation.js";
import { placeMessageCommand, placeMessages } from "./place-message.js";
import { appendControl, headOf } from "./record.js";
import { trustedRequest } from "./trusted.js";
import type { LockedPartitionState, PlaceRecord, WorldCommandAppend } from "./types.js";

/**
 * What an undo has each other place of its world record: that its clock goes on from where the whole
 * world went back to, one revision after its last. The command is the one its delivery finds again.
 */
export function undoneElsewhere(
  { authorization, command, route }: JournalExecuteRequest,
  places: readonly PlaceDeclaration[],
  { takenBack: back }: LockedPartitionState,
  { events }: WorldCommandAppend,
  games: readonly GameDeclaration[] | undefined,
): readonly PlaceRecord[] | undefined {
  const [undone] = events;
  if (back === undefined || !("acts" in back) || back.places.length === 0 || !undone || !route)
    return undefined;
  const closures = undoneFactOf((undone.payload as { fact: unknown }).fact)?.closures;
  const { tenantId, worldId, timelineId } = command.target;
  const world = {
    authorization: {
      tenantId: authorization.tenantId,
      principalId: decodeOpaqueId(`system:world:${worldId}`, "PrincipalId"),
      privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
    },
    target: { tenantId, worldId, timelineId },
  };
  const messages = placeMessages(places, {
    eventId: undone.eventId as EventId,
    commandId: command.commandId,
    type: undone.type,
    spaceId: route.spaceId,
    simulationTime: undone.simulationTime,
    payload: undone.payload,
    rootActionId: command.attribution.causalRootActionId,
  });
  return back.places.map((left) => {
    const message = messages.find(({ toSpaceId }) => toSpaceId === left.route.spaceId);
    if (message === undefined) throw new PartitionStateIntegrityError("malformed-document");
    const request: JournalExecuteRequest = {
      ...trustedRequest({ ...world, route: left.route }, placeMessageCommand(world, message)),
      events: [],
      dispatches: [],
      stableResult: null,
      projectionDelta: null,
    };
    return {
      request,
      step: (locked) => {
        if (locked.clockPolicy === undefined)
          throw new PartitionStateIntegrityError("malformed-document");
        const clockPolicy = undoneClockPolicy(
          left.clock,
          locked.clockPolicy,
          back.reached,
          back.wallTime,
        );
        const revision = left.revision + 1n;
        const { state, schedules } = locked.document;
        const kept = keptThroughUndo(games, state.games, left.facts ?? []);
        const edits = discardedOrders(state.games, left.facts ?? []);
        const local = closuresHere(state, closures);
        const { ended } = back;
        const restored = stillEnded(
          applyKeptClosures(
            applyKeptPoints(forgetDiscardedOrders(state, edits.discarded), kept),
            local,
          ),
          ended,
        );
        const changed = createWorldState({ ...restored, revision });
        const fact = {
          action: "undone",
          ...edits,
          acts: back.acts,
          players: back.players,
          engine: back.engine,
          kept,
          ...(local.length && { closures: local }),
          ...(ended?.length && { ended }),
        };
        const append = appendControl(
          request,
          locked,
          CLOCK_POLICY_CHANGED,
          {
            ...clockChange(UNDO, left.clock, clockPolicy),
            revision: revision.toString(),
            ...((kept.length || local.length || edits.discarded || ended?.length) && { fact }),
          },
          {
            changed,
            clockPolicy,
            simulationTime: headOf(locked).simulationTime,
            causationId: decodeOpaqueId(undone.eventId, "CausationId"),
          },
        );
        // An advance the place had not finished at the point goes on from the state it now has.
        if (locked.continuation === undefined) return append;
        if (back.line === undefined) throw new PartitionStateIntegrityError("malformed-document");
        const { record } = locked.continuation;
        return {
          ...append,
          continuation: resumedContinuation(record, back.line, { state: changed, schedules }),
        };
      },
    };
  });
}
