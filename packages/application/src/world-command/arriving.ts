import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  type Holder,
  type PlaceCargo,
  type VisitorBody,
  type VisitorIdentity,
  visitorKey,
  type WorldBehaviorPack,
} from "@clockgrove/domain";
import {
  bodyOf,
  carriedLoad,
  followBinding,
  sensesOf,
  standingResponse,
  VISITOR_BODY_KIND,
  type VisitorTransition,
  visitorInventory,
  visitorMatches,
  visitorNames,
  visitorsOf,
} from "@clockgrove/kernel";
import type { JournalExecuteRequest } from "../journal.js";
import { computePayloadHash } from "../journal-verification.js";
import { type ActPerception, actMap } from "../visitor/act.js";
import { VISITOR_TRANSITION } from "../visitor/events.js";
import type { InstalledVisitorPolicy } from "../visitor/family.js";
import { thingFields } from "../visitor/names.js";
import { pursuedBy } from "../visitor/pursuit.js";
import { isRecord } from "../visitor/reading.js";
import { namedPersona } from "../visitor/recipients.js";
import { witnessedVisit } from "../visitor/transitions.js";
import { attributedTo, withActs } from "./acting.js";
import { departingPlayers, type PlaceMessage } from "./place-message.js";
import { appendControl } from "./record.js";
import type { LockedPartitionState, WorldCommandAppend } from "./types.js";

/**
 * Record each crossing under the player's own identity. The move already recorded the
 * initiator's departure. Arrival and compensation place everyone from the same envelope.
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
  const source = departed ?? brought;
  const departure = departed
    ? departingPlayers(departed)
    : message && "crossing" in message
      ? message.crossing.departure
      : undefined;
  if (!source || !departure?.player || !departure.cargo.visitor) return step;
  const { player, cargo, toSpaceId: to } = departure;
  const back = message?.kind === "return";
  const party = [
    ...(!departed ? [{ body: departure.cargo.visitor, as: player.as }] : []),
    ...(cargo.companions ?? []),
  ];
  if (!party.length) return step;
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
    // Cargo still uses the identities from before the crossing.
    const holds = (holder: Holder) =>
      holder.kind === "persona" && holder.personaId === body.personaId;
    const lift = cargo.lifts?.find(({ bearers }) => bearers.some(holds));
    const crossingInventory = cargo.entities.flatMap(({ objectId, heldBy }) =>
      heldBy && holds(heldBy) ? [objectId] : [],
    );
    if (lift) crossingInventory.push(lift.objectId);
    const visitor = back || departed ? body : as;
    const after = current.after!;
    const state = after.state;
    const from = body.spaceId!;
    const policy = actMap(
      { ...installed.policy, ...(installed.facts && { facts: installed.facts }) },
      state,
      visitor.personaId,
      back || departed ? from : to,
    );
    const laden =
      !departed &&
      policy.carrying &&
      (state.lifts?.some(
        (lift) =>
          lift.up &&
          lift.bearers.some((one) => one.kind === "persona" && one.personaId === visitor.personaId),
      ) ||
        carriedLoad(
          policy,
          state,
          bodyOf(policy, VISITOR_BODY_KIND),
          visitorInventory(visitorsOf(state).held(), visitor.personaId),
        ).band !== "easy");
    const transition: VisitorTransition = {
      ...(laden && { laden: true }),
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
        witnessedVisit(transition, state, {
          ...visitor,
          senses: sensesOf(visitorsOf(state), visitor),
          crossingInventory,
          sharedPassenger: !!lift && visitorKey(body) !== visitorKey(departure.cargo.visitor),
          policy,
          perception,
        }),
        {
          causationId: decodeOpaqueId(source.eventId, "CausationId"),
          ...(!departed &&
            pursuedBy(installed.facts, {
              policy,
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
    if (brought && !back && body.standing && "instruction" in body.standing) {
      const standing = continued(
        body.standing,
        party,
        departure.cargo,
        state.simulationTime,
        source.eventId,
        (payload) => {
          // Recipes select their ingredients from the worker's hands at each completion.
          if (isRecord(payload.action) && payload.action.kind === "amount-make")
            return crossingInventory.length > 0;
          const operands = workThings(payload);
          if (!operands.length) return false;
          const visitors = visitorsOf(state);
          const { choices } = visitorNames(
            policy,
            { state, possessions: visitors.held() },
            { ...visitor, senses: sensesOf(visitors, visitor) },
            to,
          );
          return operands.every((word) => {
            const matches = visitorMatches(choices, word);
            return (
              matches.length === 1 &&
              matches[0]!.held &&
              crossingInventory.includes(matches[0]!.entity.objectId)
            );
          });
        },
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
  carried: (payload: Record<string, unknown>) => boolean,
) {
  const { cause, instruction, leader } = standing;
  if (instruction.kind === "work") {
    if (instruction.until !== undefined && time >= BigInt(instruction.until))
      return { cause, ended: "The time you set for work has come.", by };
    const { payload } = instruction;
    if (!carried(payload))
      return { cause, ended: "You did not bring what you need for that work.", by };
    const target = namedPersona(payload);
    if (!target) return standing;
    const recipient = party.find(({ body }) => body.personaId === target.personaId);
    if (!recipient || recipient.as.personaId === target.personaId) return standing;
    const rebound = rebindRecipient(payload, recipient.as.personaId);
    return { ...standing, instruction: { ...instruction, payload: rebound } };
  }
  if (instruction.kind === "until") {
    const response = standingResponse(instruction, {
      time,
      elapsed: false,
      arrival: false,
      sound: false,
    });
    if (response?.ended) return { cause, ended: response.ended, by };
  }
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

function workThings(payload: Record<string, unknown>): string[] {
  const action = isRecord(payload.action) ? payload.action : payload;
  return Object.entries(action).flatMap(([field, value]) => {
    if (field === "objectIds" && Array.isArray(value))
      return value.filter((word): word is string => typeof word === "string");
    if (typeof value !== "string") return [];
    return thingFields.has(field) || field.endsWith("ObjectId") ? [value] : [];
  });
}

function rebindRecipient(payload: Record<string, unknown>, personaId: string) {
  const { action, recipient } = payload;
  if (isRecord(action)) {
    if (action.kind === "amount-give" || action.kind === "own-allow")
      return { ...payload, action: { ...action, to: personaId } };
    if (action.kind === "ask-hold")
      return { ...payload, action: { ...action, personId: personaId } };
    for (const field of ["recipient", "at"]) {
      const target = action[field];
      if (isRecord(target) && target.kind === "persona")
        return { ...payload, action: { ...action, [field]: { ...target, personaId } } };
    }
  }
  return isRecord(recipient) ? { ...payload, recipient: { ...recipient, personaId } } : payload;
}
