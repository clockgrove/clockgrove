import { decodeOpaqueId } from "@clockgrove/contracts";
import { borneBy, personaHolder, visitorKey, type WorldBehaviorPack } from "@clockgrove/domain";
import {
  firstRousing,
  followBinding,
  sensesOf,
  standingResponse,
  visitorsOf,
} from "@clockgrove/kernel";
import { decodeCanonicalNode } from "../canonical-node.js";
import type { JournalEventDraft, JournalExecuteRequest } from "../journal.js";
import { computePayloadHash } from "../journal-verification.js";
import { plainValue } from "../partition-state.js";
import type { ActPerception } from "../visitor/act.js";
import { visitorOf } from "../visitor/bodies.js";
import { VISITOR_HEARING, VISITOR_TRANSITION } from "../visitor/events.js";
import type { InstalledVisitorPolicy } from "../visitor/family.js";
import { isRecord } from "../visitor/reading.js";
import { familiesOf } from "../visitor/registered.js";
import { decodeVisitorTransition } from "../visitor/transitions.js";
import { decodeWorldContinuation, encodeWorldContinuation } from "../world-continuation.js";
import { appendControl } from "./record.js";
import type { LockedPartitionState, WorldCommandAppend } from "./types.js";
import { runVisit } from "./visit.js";

function semantic(event: JournalEventDraft) {
  const { payload } = event;
  if (!isRecord(payload) || !payload.kernelEvent) return event;
  const told = plainValue(decodeCanonicalNode(payload.kernelEvent as never));
  return isRecord(told) ? { ...event, payload: told.payload } : event;
}

/** Only events of the triggering act are inputs. Responses cannot start a chain of followers. */
export function withStanding(
  request: JournalExecuteRequest,
  locked: LockedPartitionState,
  step: WorldCommandAppend,
  behavior: WorldBehaviorPack,
  installed: InstalledVisitorPolicy,
  began: bigint,
  noticing: ActPerception | undefined,
): WorldCommandAppend {
  if (!step.after || !step.state || !locked.visitorRoles) return step;
  const active = locked.document.state.visitors?.filter(
    (body) => body.standing && "instruction" in body.standing,
  );
  if (!active?.length) return step;
  let after = step.after;
  let state = step.state;
  const events = [...step.events];
  const privateResponses: string[] = [...(step.privateResponses ?? [])];
  const caller = request.command.attribution;
  const { rousing } = installed.policy;
  const firstMark = rousing?.length ? firstRousing(rousing, step.events.map(semantic)) : undefined;
  const crossings = step.events
    .filter((e) => e.type === VISITOR_TRANSITION)
    .map((e) => ({ event: e, way: decodeVisitorTransition(e) }));
  const previous = locked.continuation?.record.standing;
  const from = previous?.from ?? began;
  const endings = new Map(previous?.endings.map((item) => [item.cause, item]));
  const time = step.events.reduce(
    (latest, event) => (event.simulationTime > latest ? event.simulationTime : latest),
    step.state.simulationTime,
  );
  for (const original of active) {
    const visitors = visitorsOf(after.state);
    const body = visitors.body(original);
    if (
      !body?.spaceId ||
      !body.standing ||
      !("instruction" in body.standing) ||
      body.standing.cause !== original.standing?.cause
    )
      continue;
    const { cause, instruction } = body.standing;
    const { principalId, worldMembershipId, personaId, spaceId } = body;
    const key = visitorKey(body);
    const roles = locked.visitorRoles[key];
    const boundLeader = body.standing.leader;
    const leader =
      instruction.kind === "follow" &&
      crossings.find(
        ({ event, way }) =>
          event.attribution.personaId === instruction.personaId &&
          followBinding(visitorOf(event.attribution)) === boundLeader &&
          way.kind === "moved" &&
          way.fromSpaceId === spaceId,
      );
    const arrival = crossings.find(
      ({ event, way }) =>
        way.kind !== "left" &&
        way.spaceId === spaceId &&
        visitorKey(visitorOf(event.attribution)) !== key,
    );
    const sound = step.events.find(
      ({ type, payload }) =>
        type === VISITOR_HEARING &&
        isRecord(payload) &&
        payload.principalId === principalId &&
        payload.worldMembershipId === worldMembershipId &&
        payload.personaId === personaId,
    );
    const lifted =
      instruction.kind === "lift" &&
      step.events.find((event) => {
        if (event.type !== "lift.raised") return false;
        if (event.causationId === cause) return true;
        // An ordinary answer can complete a pending request after the helper becomes able.
        const lift = borneBy(after.state, personaHolder(personaId), spaceId);
        if (
          !lift ||
          !lift.bearers.some((b) => b.kind === "persona" && b.personaId === instruction.personaId)
        )
          return false;
        const { payload } = semantic(event);
        if (!isRecord(payload) || payload.objectId !== lift.objectId) return false;
        return after.state.visitors?.some(
          (partner) =>
            partner.spaceId === spaceId &&
            partner.personaId === instruction.personaId &&
            computePayloadHash([visitorKey(partner), lift.objectId]) === boundLeader &&
            (event.attribution.personaId === personaId
              ? visitorKey(visitorOf(event.attribution)) === key
              : visitorKey(visitorOf(event.attribution)) === visitorKey(partner)),
        );
      });
    const mark = body.steppedOut?.cause === cause ? undefined : firstMark;
    const response =
      endings.get(cause) ??
      (mark
        ? { ended: mark.text }
        : !locked.physicalBranch && after.state.games?.over !== undefined
          ? { ended: "This world's game has ended, and the world with it." }
          : !roles
            ? { ended: "You can no longer act here." }
            : standingResponse(instruction, {
                time,
                lifted: !!lifted,
                elapsed: time > from,
                arrival: !!arrival,
                sound: !!sound,
                ...(leader && leader.way.kind === "moved" && { exit: leader.way.exit }),
              }));
    if (!response) continue;
    const by =
      endings.get(cause)?.by ??
      mark?.event.eventId ??
      (lifted ? lifted.eventId : undefined) ??
      (instruction.kind === "wait"
        ? instruction.perception === "sound"
          ? sound?.eventId
          : arrival?.event.eventId
        : undefined) ??
      request.command.commandId;
    // A continuation is bound to the kernel state. Settle only after its final chunk.
    if (step.continuation) {
      if (response.ended !== undefined) endings.set(cause, { cause, ended: response.ended, by });
      continue;
    }
    const attribution = {
      principalId,
      worldMembershipId,
      personaId,
      effectiveActorId: personaId,
      immediateCauseId: cause,
      causalRootActionId: request.command.attribution.causalRootActionId,
    };
    const attributed = { ...request, command: { ...request.command, attribution } };
    const end = (ended: string) =>
      appendControl(
        attributed,
        { ...locked, document: after },
        "visitor.standing",
        {
          cause,
          ended,
          by,
        },
        {},
        events.length,
      );
    const act = (): WorldCommandAppend => {
      if (response.ended !== undefined) return end(response.ended);
      if (!roles || borneBy(after.state, personaHolder(personaId), spaceId))
        return end("You cannot do that now.");
      const { type, payload } = response;
      const family = familiesOf(type)[0]!;
      const decide = family.decode({ type, payload, installed, personaId });
      if (!decide) throw new TypeError("invalid standing response");
      // The live membership supplies the acting roles, never the leader's or the clock's.
      const acting = {
        ...attributed,
        command: {
          ...attributed.command,
          type,
          payload,
          expected: { partitionRevision: after.state.revision },
        },
      };
      const listeners = (locked.visitorListeners ?? []).flatMap((v) => {
        const here = visitors.body(v)?.spaceId;
        return here ? [{ ...v, spaceId: here }] : [];
      });
      const result = runVisit(
        { admitted: { family, decide }, installed, referee: undefined },
        acting,
        {
          ...locked,
          document: after,
          visitorAnchor: spaceId,
          visitorListeners: listeners,
          holdings: { possessions: visitors.held(), presentPersonas: [] },
        },
        { ...attribution, authorityDecisionId: request.authorityDecision.authorityDecisionId },
        behavior,
        after.state,
        sensesOf(visitors, body),
        undefined,
        visitors.shared(),
        { visitor: body, offset: events.length, roles, noticing },
      );
      if (result.outcome === "rejected") return end("You cannot do that now.");
      return result;
    };
    const result = act();
    if (!result.after || !result.state)
      throw new TypeError("standing response requires a locked world");
    after = result.after;
    state = result.state;
    // A response belongs to its player even when somebody else's command triggered it.
    if (
      caller.principalId !== principalId ||
      caller.worldMembershipId !== worldMembershipId ||
      caller.personaId !== personaId
    )
      for (const event of result.events) privateResponses.push(event.eventId);
    // Whoever goes after the player does so for the response, not for the instruction.
    for (const event of result.events)
      events.push(
        event.type.startsWith("pursuit.")
          ? event
          : { ...event, causationId: decodeOpaqueId(cause, "CausationId") },
      );
  }
  if (step.continuation)
    return {
      ...step,
      continuation: encodeWorldContinuation({
        ...decodeWorldContinuation(step.continuation),
        standing: { from, endings: [...endings.values()] },
      }),
    };
  if (events.length === step.events.length) return step;
  return {
    ...step,
    after,
    state,
    events,
    privateResponses,
    stableResult: {
      ...(step.stableResult as object),
      stateHash: state.stateHash,
      revision: state.revision.toString(),
    },
    ...(state.revision !== step.state.revision && {
      projectionDelta: {
        fromRevision: locked.revision.toString(),
        ...(step.projectionDelta as object),
        toRevision: state.revision.toString(),
      },
    }),
  };
}
