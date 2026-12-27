import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  type PlaceCargo,
  type VisitorBody,
  type VisitorIdentity,
  visitorKey,
  type WorldBehaviorPack,
} from "@clockgrove/domain";
import { followBinding, type VisitorTransition } from "@clockgrove/kernel";
import type { JournalExecuteRequest } from "../journal.js";
import { computePayloadHash } from "../journal-verification.js";
import type { ActPerception } from "../visitor/act.js";
import { VISITOR_TRANSITION } from "../visitor/events.js";
import type { InstalledVisitorPolicy } from "../visitor/family.js";
import { pursuedBy } from "../visitor/pursuit.js";
import { witnessedVisit } from "../visitor/transitions.js";
import { attributedTo, withActs } from "./acting.js";
import { departingPlayers, type PlaceMessage } from "./place-message.js";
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
  const departed = step.events.find((event) => event.type === "place.departed");
  const brought = step.events.find(
    (event) => event.type === "place.arrived" || event.type === "place.returned",
  );
  const departure =
    message && "crossing" in message && brought ? message.crossing.departure : undefined;
  const leaving = departed && departingPlayers(departed);
  const source = departed ?? brought;
  if (!source || (!leaving?.companions?.length && !departure?.player)) return step;
  const back = message?.kind === "return";
  const player = departure?.player ?? leaving!;
  const companions = departure?.cargo.companions ?? leaving?.companions ?? [];
  const party = [
    ...(departure?.cargo.visitor ? [{ body: departure.cargo.visitor, as: player.as }] : []),
    ...companions,
  ];
  const events = [...step.events];
  const acts: WorldCommandAppend[] = [];
  const privateResponses = [...(step.privateResponses ?? [])];
  let current = step;
  function add(act: WorldCommandAppend, hidden: boolean) {
    acts.push(act);
    events.push(...act.events);
    if (hidden) privateResponses.push(...act.events.map((event) => event.eventId));
    current = act;
  }
  for (const { body, as } of party) {
    const visitor = back || departed ? body : as;
    const after = current.after!;
    const state = after.state;
    const to = departure?.toSpaceId ?? leaving!.toSpaceId;
    const from = body.spaceId!;
    const transition: VisitorTransition = {
      kind: "moved",
      fromSpaceId: back ? to : from,
      spaceId: back ? from : to,
      exit: player.exit,
      crossing: departed ? "departs" : back ? "returns" : "arrives",
    };
    const attributed = attributedTo(
      request,
      visitor,
      message?.commandId ?? request.command.commandId,
    );
    add(
      appendControl(
        attributed,
        { ...locked, document: after },
        VISITOR_TRANSITION,
        witnessedVisit(transition, state),
        {
          causationId: decodeOpaqueId(source.eventId, "CausationId"),
          ...(!departed &&
            pursuedBy(installed.facts, {
              policy: installed.policy,
              state,
              behavior,
              perception,
              actor: visitor,
              commandId: request.command.commandId,
              attribution: {
                ...attributed.command.attribution,
                authorityDecisionId: request.authorityDecision.authorityDecisionId,
              },
            })),
        },
        events.length,
      ),
      !!departed,
    );
    if (departure && !back && body.standing && "instruction" in body.standing) {
      const standing = continued(
        body.standing,
        party,
        departure.cargo,
        state.simulationTime,
        source.eventId,
      );
      if (standing !== body.standing)
        add(
          appendControl(
            attributedTo(request, visitor, standing.cause),
            { ...locked, document: current.after! },
            "visitor.standing",
            standing,
            { causationId: decodeOpaqueId(standing.cause, "CausationId") },
            events.length,
          ),
          true,
        );
    }
  }
  return withActs(
    { request, locked, perception },
    step,
    acts.map((act) => ({ ...act, ...(perception && { perceptions: perception }) })),
    { after: current.after!, state: current.state!, events, privateResponses },
  );
}

function continued(
  standing: Extract<NonNullable<VisitorBody["standing"]>, { instruction: unknown }>,
  party: readonly { body: VisitorBody; as: VisitorIdentity }[],
  cargo: PlaceCargo,
  time: bigint,
  by: string,
) {
  const { cause, instruction, leader } = standing;
  if (instruction.kind === "until" && BigInt(instruction.time) <= time)
    return { cause, ended: "The time came.", by };
  if (instruction.kind !== "follow" && instruction.kind !== "lift") return standing;
  for (const { body, as } of party) {
    if (instruction.personaId !== body.personaId) continue;
    const rebound = { ...instruction, personaId: as.personaId };
    if (instruction.kind === "follow" && leader === followBinding(body))
      return { cause, instruction: rebound, leader: followBinding(as) };
    if (instruction.kind === "lift") {
      const item = cargo.entities.find(
        ({ objectId }) => computePayloadHash([visitorKey(body), objectId]) === leader,
      );
      if (item)
        return {
          cause,
          instruction: rebound,
          leader: computePayloadHash([visitorKey(as), item.objectId]),
        };
    }
  }
  return { cause, ended: "You cannot continue that instruction here.", by };
}
