import { decodeOpaqueId } from "@clockgrove/contracts";
import type { WorldBehaviorPack } from "@clockgrove/domain";
import type { VisitorTransition } from "@clockgrove/kernel";
import type { JournalExecuteRequest } from "../journal.js";
import type { ActPerception } from "../visitor/act.js";
import { VISITOR_TRANSITION } from "../visitor/events.js";
import type { InstalledVisitorPolicy } from "../visitor/family.js";
import { pursuedBy } from "../visitor/pursuit.js";
import { witnessedVisit } from "../visitor/transitions.js";
import { attributedTo, withActs } from "./acting.js";
import type { PlaceMessage } from "./place-message.js";
import { appendControl } from "./record.js";
import type { LockedPartitionState, WorldCommandAppend } from "./types.js";

/**
 * `step`, which recorded what another place's event means here, with the player it brought coming in:
 * from the other place, or back from the way there. It is that player's own coming, whoever records it.
 */
export function withPlayer(
  request: JournalExecuteRequest,
  locked: LockedPartitionState,
  step: WorldCommandAppend,
  message: PlaceMessage | undefined,
  { behavior, installed }: { behavior: WorldBehaviorPack; installed: InstalledVisitorPolicy },
  perception: ActPerception | undefined,
): WorldCommandAppend {
  if (message === undefined || !("crossing" in message)) return step;
  const { player, cargo, fromSpaceId, toSpaceId } = message.crossing.departure;
  const brought = step.events.find(
    ({ type }) => type === "place.arrived" || type === "place.returned",
  );
  if (player === undefined || cargo.visitor === undefined || brought === undefined) return step;
  if (!step.after || !step.state) throw new TypeError("a player comes into a locked world");
  const back = message.kind === "return";
  const visitor = back ? cargo.visitor : { ...cargo.visitor, ...player.as };
  const transition: VisitorTransition = {
    kind: "moved",
    fromSpaceId: back ? toSpaceId : fromSpaceId,
    spaceId: back ? fromSpaceId : toSpaceId,
    exit: player.exit,
    crossing: back ? "returns" : "arrives",
  };
  const attributed = attributedTo(request, visitor, message.commandId);
  const { state } = step.after;
  const entered = appendControl(
    attributed,
    { ...locked, document: step.after },
    VISITOR_TRANSITION,
    witnessedVisit(transition, state, {
      ...visitor,
      policy: { ...installed.policy, ...(installed.facts && { facts: installed.facts }) },
      perception,
    }),
    {
      causationId: decodeOpaqueId(brought.eventId, "CausationId"),
      ...pursuedBy(installed.facts, {
        ...{ policy: installed.policy, state, behavior, perception, actor: visitor },
        commandId: request.command.commandId,
        attribution: {
          ...attributed.command.attribution,
          authorityDecisionId: request.authorityDecision.authorityDecisionId,
        },
      }),
    },
    step.events.length,
  );
  if (!entered.after || !entered.state) throw new TypeError("a player comes into a locked world");
  return withActs(
    { request, locked, perception },
    step,
    [{ ...entered, ...(perception && { perceptions: perception }) }],
    {
      after: entered.after,
      state: entered.state,
      events: [...step.events, ...entered.events],
      privateResponses: step.privateResponses ?? [],
    },
  );
}
