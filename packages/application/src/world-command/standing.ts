import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  borneBy,
  type PersonEventData,
  personaHolder,
  SPATIAL_MAX_TIME,
  type VisitorBody,
  type VisitorIdentity,
  visitorKey,
  type WorldBehaviorPack,
} from "@clockgrove/domain";
import { firstRousing, standingResponse, visitorsOf } from "@clockgrove/kernel";
import { decodeCanonicalNode } from "../canonical-node.js";
import type { JournalEventDraft, JournalExecuteRequest } from "../journal.js";
import { computePayloadHash } from "../journal-verification.js";
import { plainValue } from "../partition-state.js";
import type { ActPerception } from "../visitor/act.js";
import { visitorOf } from "../visitor/bodies.js";
import { VISITOR_HEARING, VISITOR_TRANSITION } from "../visitor/events.js";
import type { InstalledVisitorPolicy } from "../visitor/family.js";
import { followersOf } from "../visitor/party.js";
import { isRecord } from "../visitor/reading.js";
import { refusalRecord } from "../visitor/refusal-record.js";
import { decodeVisitorTransition } from "../visitor/transitions.js";
import { decodeWorldContinuation, encodeWorldContinuation } from "../world-continuation.js";
import { actFor, attributedTo, withActs } from "./acting.js";
import { visitorActKind } from "./play-time.js";
import { appendControl } from "./record.js";
import { jobOf, nextJob, pressing, spentSupply } from "./standing-work.js";
import type { LockedPartitionState, WorldCommandAppend } from "./types.js";

function semantic(event: JournalEventDraft) {
  const { payload } = event;
  if (!isRecord(payload) || !payload.kernelEvent) return event;
  const told = plainValue(decodeCanonicalNode(payload.kernelEvent as never));
  return isRecord(told) ? { ...event, payload: told.payload } : event;
}

/** One visitor's way into a room, out of it or both, with the event that recorded it. */
interface Crossing {
  readonly event: JournalEventDraft;
  readonly visitor: VisitorIdentity;
  readonly from?: string;
  readonly to?: string;
  readonly exit?: string;
}

/** Everyone the act's events moved. Those who carry a thing together have one event for them all. */
function crossingsOf(
  events: readonly JournalEventDraft[],
  before: readonly VisitorBody[],
): readonly Crossing[] {
  return events.flatMap((event): Crossing[] => {
    if (event.type === VISITOR_TRANSITION) {
      const visitor = visitorOf(event.attribution);
      const way = decodeVisitorTransition(event);
      if (way.kind === "moved" && way.crossing === "returns") return [];
      if (way.kind === "left") return [{ event, visitor, from: way.spaceId }];
      return [
        {
          event,
          visitor,
          to: way.spaceId,
          ...(way.kind === "moved" && { from: way.fromSpaceId, exit: way.exit }),
        },
      ];
    }
    if (event.type !== "lift.carried") return [];
    const { bearers, fromSpaceId, spaceId, exit } = semantic(event).payload as Extract<
      PersonEventData,
      { type: "lift.carried" }
    >["payload"];
    return before
      .filter(
        (body) =>
          body.spaceId === fromSpaceId &&
          bearers.some((one) => one.kind === "persona" && one.personaId === body.personaId),
      )
      .map((visitor) => ({ event, visitor, from: fromSpaceId, to: spaceId, exit }));
  });
}

/** Only a follower’s successful move can trigger further responses, and only from their followers. */
export function withStanding(
  request: JournalExecuteRequest,
  locked: LockedPartitionState,
  step: WorldCommandAppend,
  behavior: WorldBehaviorPack,
  installed: InstalledVisitorPolicy,
  began: bigint,
  /** What the world declares of perception: a response is perceived as the act by hand is. */
  perception: ActPerception | undefined,
  wallTime?: () => bigint,
): WorldCommandAppend {
  if (!step.after || !step.state || !locked.visitorRoles) return step;
  const active = locked.document.state.visitors?.filter(
    (body) => body.standing && "instruction" in body.standing,
  );
  if (!active?.length) return step;
  const acting = { request, locked, behavior, installed, perception, wallTime };
  let after = step.after;
  let state = step.state;
  const events = [...step.events];
  const privateResponses: string[] = [...(step.privateResponses ?? [])];
  const caller = request.command.attribution;
  const { rousing } = installed.policy;
  const firstMark = rousing?.length ? firstRousing(rousing, step.events.map(semantic)) : undefined;
  const crossings = crossingsOf(step.events, locked.document.state.visitors ?? []);
  const refusals: object[] = [];
  const responses: WorldCommandAppend[] = [];
  const previous = locked.continuation?.record.standing;
  const from = previous?.from ?? began;
  const endings = new Map(previous?.endings.map((item) => [item.cause, item]));
  const time = step.events.reduce(
    (latest, event) => (event.simulationTime > latest ? event.simulationTime : latest),
    step.state.simulationTime,
  );
  const followers = followersOf(active);
  const moved = new Set(crossings.map(({ visitor }) => visitorKey(visitor)));
  const leads = new Map<string, Crossing>();
  const queue = [...active];
  const waiting = new Set<string>();
  const lead = (crossing: Crossing) => {
    if (crossing.exit === undefined) return;
    for (const follower of followers(crossing.visitor)) {
      const key = visitorKey(follower);
      if (moved.has(key) || follower.spaceId !== crossing.from) continue;
      leads.set(key, crossing);
      if (waiting.delete(key)) queue.push(follower);
    }
  };
  for (const crossing of crossings) lead(crossing);
  for (const original of queue) {
    const visitors = visitorsOf(after.state);
    const body = visitors.body(original);
    if (
      !body?.spaceId ||
      !body.standing ||
      !("instruction" in body.standing) ||
      body.standing.cause !== original.standing?.cause
    )
      continue;
    const { cause, instruction, due: deadline } = body.standing;
    const { principalId, worldMembershipId, personaId, spaceId } = body;
    const key = visitorKey(body);
    const roles = locked.visitorRoles[key];
    const boundLeader = body.standing.leader;
    const leader = instruction.kind === "follow" && leads.get(key);
    // Whoever was carried here themselves was not waiting here for the others.
    const arrival = crossings.find(
      ({ visitor, to }) =>
        to === spaceId && original.spaceId === spaceId && visitorKey(visitor) !== key,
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
    const job =
      instruction.kind === "work"
        ? jobOf(instruction, { installed, locked, behavior, personaId })
        : undefined;
    const work = () => {
      if (instruction.kind !== "work") return;
      const need = pressing(body, behavior);
      if (need) return { ended: need };
      if (instruction.until !== undefined && time >= BigInt(instruction.until))
        return { ended: "The time you set for work has come." };
      if (!job || deadline === undefined) return { ended: "You cannot do that work here." };
      if (time < BigInt(deadline)) return;
      if (time === SPATIAL_MAX_TIME) return { ended: "No more time remains." };
      const busy = locked.clockPolicy?.shared?.busy.find((item) => item.personaId === personaId);
      if (busy && busy.until > time - job.takes)
        return { ended: "You were busy doing something else." };
      return job;
    };
    const stopped = instruction.kind === "follow" ? step.stoppedFollowers?.get(key) : undefined;
    const response =
      endings.get(cause) ??
      (stopped !== undefined ? { ended: stopped } : undefined) ??
      (mark
        ? { ended: mark.text }
        : !locked.physicalBranch && after.state.games?.over !== undefined
          ? { ended: "This world's game has ended, and the world with it." }
          : !roles
            ? { ended: "You can no longer act here." }
            : instruction.kind === "work"
              ? work()
              : standingResponse(instruction, {
                  time,
                  lifted: !!lifted,
                  elapsed: time > from,
                  arrival: !!arrival,
                  sound: !!sound,
                  ...(leader &&
                    leader.from === spaceId &&
                    leader.exit !== undefined && { exit: leader.exit }),
                }));
    if (!response) {
      if (instruction.kind === "follow") waiting.add(key);
      continue;
    }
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
      if ("ended" in response && response.ended !== undefined)
        endings.set(cause, { cause, ended: response.ended, by });
      continue;
    }
    const attributed = attributedTo(request, body, cause);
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
    let completed = false;
    const act = (): WorldCommandAppend => {
      if ("ended" in response && response.ended !== undefined) return end(response.ended);
      if (!roles || borneBy(after.state, personaHolder(personaId), spaceId))
        return end("You cannot do that now.");
      const result = actFor(acting, after, events.length, {
        body: { ...body, spaceId },
        roles,
        act: response,
        cause,
      });
      if (result.outcome === "rejected") {
        const refusal = refusalRecord(result, visitorActKind(response.type, response.payload));
        if (refusal)
          refusals.push({
            principalId,
            worldMembershipId,
            personaId,
            cause,
            ...refusal,
            ...(result.projectionDelta as object),
          });
        const answer = result.stableResult;
        if (
          job &&
          isRecord(answer) &&
          isRecord(answer.refusal) &&
          typeof answer.refusal.reason === "string"
        )
          return end(answer.refusal.reason);
        return end("You cannot do that now.");
      }
      completed = true;
      return result;
    };
    const collect = (result: WorldCommandAppend) => {
      if (!result.after || !result.state)
        throw new TypeError("standing response requires a locked world");
      after = result.after;
      state = result.state;
      responses.push(result);
      privateResponses.push(...(result.privateResponses ?? []));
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
    };
    const result = act();
    collect(result);
    if (completed && instruction.kind === "follow") {
      moved.add(key);
      for (const crossing of crossingsOf(result.events, []))
        if (visitorKey(crossing.visitor) === key) lead(crossing);
    }
    if (completed && instruction.kind === "work" && job) {
      const count = instruction.count;
      const stop = count === 1 ? "You finished the work you asked for." : spentSupply(result);
      const next = count === undefined ? instruction : { ...instruction, count: count - 1 };
      const due = nextJob(next, time, job.takes);
      collect(
        stop || BigInt(due) <= time
          ? end(stop ?? "No more time remains.")
          : appendControl(
              attributed,
              { ...locked, document: after },
              "visitor.standing",
              { cause, instruction: next, due },
              {},
              events.length,
            ),
      );
    }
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
  const settled = withActs(acting, step, responses, { after, state, events, privateResponses });
  if (!refusals.length) return settled;
  const delta = settled.projectionDelta;
  const prior = isRecord(delta) && Array.isArray(delta.refusals) ? delta.refusals : [];
  return {
    ...settled,
    projectionDelta: { ...(delta as object), refusals: [...prior, ...refusals] },
  };
}
