import { decodeOpaqueId, type SimTimeMs } from "@clockgrove/contracts";
import { SPATIAL_MAX_TIME, visitorKey } from "@clockgrove/domain";
import {
  firstRousing,
  VISITOR_ACT_KINDS,
  type VisitorMap,
  visitorActLength,
  type WorldSemanticEvent,
} from "@clockgrove/kernel";
import { JOURNAL_EVENT_REGISTRY } from "../event-registry.js";
import type { JournalEventDraft, JournalExecuteRequest } from "../journal.js";
import { computePayloadHash, verifyJournalRequest } from "../journal-verification.js";
import { reportPlay } from "../play-report.js";
import { type BusyEnd, shareTime } from "../shared-time.js";
import { cancelWaits, forgetChoices, proposeSkip, resolveSkip } from "../skip.js";
import {
  CLOCK_POLICY_CHANGED,
  clockChange,
  playedClockPolicy,
  rousedClockPolicy,
  type TimelineClockPolicy,
} from "../timeline-clock.js";
import type { VisitorAct } from "../visitor/act.js";
import { leavesForGood } from "../visitor/ending.js";
import { VISITOR_REFEREE } from "../visitor/families.list.js";
import { isRecord } from "../visitor/reading.js";
import { WorldRousedEarlierError } from "./errors.js";
import {
  KERNEL_EVENT_PRIVACY_CLASS,
  type LockedPartitionState,
  type WorldCommandAppend,
} from "./types.js";

/** The command with the clock it left, recorded after its own events. */
function withClock(
  request: JournalExecuteRequest,
  append: WorldCommandAppend,
  simulationTime: SimTimeMs,
  before: TimelineClockPolicy,
  clockPolicy: TimelineClockPolicy,
): WorldCommandAppend {
  const { command, route, authorityDecision } = request;
  if (route === undefined) throw new TypeError("a world command always has a route");
  const payload = clockChange(command.type, before, clockPolicy);
  const { principalId } = command.attribution;
  const changed: JournalEventDraft = {
    ...route,
    schemaVersion: 2,
    // A command has one such event. A number would tell its player how many private events, such as
    // who heard the act or went after them, stand before it.
    eventId: decodeOpaqueId(`${command.commandId}:event:clock`, "EventId"),
    type: CLOCK_POLICY_CHANGED,
    simulationTime,
    correlationId: command.context.correlationId,
    attribution: {
      ...command.attribution,
      authorityDecisionId: authorityDecision.authorityDecisionId,
    },
    ...(principalId === undefined ? {} : { principalId }),
    policyVersions: { clock: clockPolicy.version.toString() },
    privacyClass: KERNEL_EVENT_PRIVACY_CLASS,
    payloadHash: computePayloadHash(payload),
    payload,
  };
  const events = [...append.events, changed];
  verifyJournalRequest({ ...request, events }, JOURNAL_EVENT_REGISTRY);
  return { ...append, events, clockPolicy };
}

/** The kind of a visitor's act, as its length is declared (`VisitorFamily.lengths`). */
export function visitorActKind(type: string, payload: unknown): string {
  const { action, use } = isRecord(payload) ? payload : {};
  if (
    type === "visitor.try" &&
    isRecord(payload) &&
    typeof payload.type === "string" &&
    payload.type !== "visitor.try"
  )
    return visitorActKind(payload.type, action);
  const named = type.slice("visitor.".length);
  // A use with a length of its own, such as feeding; then the command's, since an asked act is talk.
  for (const kind of [use, named])
    if (typeof kind === "string" && VISITOR_ACT_KINDS.includes(kind)) return kind;
  if (!isRecord(action) || typeof action.kind !== "string") return named;
  // A piece held unseen is played by a commons act; `play` alone is playing a thing's media.
  return named === "commons" && action.kind === "play" ? "play-piece" : action.kind;
}

/** The transaction has made no change: the act waits for its turn, which the world's owner gives it. */
export class VisitorBusyError extends Error {
  constructor(
    readonly policy: TimelineClockPolicy,
    /** When it could start, as things stand. */
    readonly until: bigint,
    /** What keeps them busy now: their own act, or that of someone this act is done with. */
    readonly busy: BusyEnd | undefined,
    /** The waiting act's own kind and length. */
    readonly act: { readonly kind: string; readonly takes: bigint },
  ) {
    super("visitor is still busy");
  }
}

// These are the in-place jobs in the resident work policy (systems/utility/work).
const jobs = new Set([
  "plot-water",
  "plot-harvest",
  "plot-clear",
  "plot-plant",
  "plot-fill",
  "trade-offer",
  "trade-accept",
  "trade-decline",
  "trade-withdraw",
]);

export function ownDuration(policy: VisitorMap, kind: string, workTurn?: bigint) {
  if (kind === "read") return 0n;
  return workTurn !== undefined && jobs.has(kind)
    ? workTurn
    : BigInt(visitorActLength(policy, kind));
}

/** Whoever of `personas` is busy longest past `now`. */
const longestBusy = (
  clock: TimelineClockPolicy,
  now: bigint,
  personas: readonly string[],
): BusyEnd | undefined =>
  (clock.shared?.busy ?? []).reduce<BusyEnd | undefined>(
    (last, item) =>
      personas.includes(item.personaId) && item.until > (last?.until ?? now) ? item : last,
    undefined,
  );

const later = (left: bigint, right: bigint) => (left > right ? left : right);

/** A queued act must be judged against the scene at its start, even if it would fail now. */
export function checkTurn(
  clock: TimelineClockPolicy | undefined,
  now: SimTimeMs,
  persona: string,
  policy: VisitorMap,
  act: { type: string; payload: unknown },
  workTurn?: bigint,
  /** When the last of their acts still waiting ahead of this one ends. */
  behind?: bigint,
) {
  if (!clock || clock.time === "play" || choosesAnAct(act)) return;
  const busy = longestBusy(clock, now, [persona]);
  if (!busy && behind === undefined) return;
  const kind = visitorActKind(act.type, act.payload);
  const takes = ownDuration(policy, kind, workTurn);
  if (behind === undefined && !takes) return;
  const until = later(busy?.until ?? now, behind ?? now);
  throw new VisitorBusyError(clock, until, busy, { kind, takes });
}

/** An attempt in words alone, which may become any act; one that names a thing is a strike. */
export const namesNothing = (payload: unknown) =>
  isRecord(payload) && !("toolId" in payload) && !("targetId" in payload);

/**
 * An attempt in the player's own words: what they come to is read at once. An act they become waits
 * by itself, and a ruled try is refused its time once the referee has answered (`ownTime`).
 */
const choosesAnAct = ({ type, payload }: { type: string; payload: unknown }) =>
  type === VISITOR_REFEREE && namesNothing(payload);

function ownTime(
  request: JournalExecuteRequest,
  clock: TimelineClockPolicy,
  now: SimTimeMs,
  participants: readonly string[],
  act: { readonly kind: string; readonly takes: bigint },
  append: WorldCommandAppend,
  behind: bigint | undefined,
) {
  const { kind, takes: duration } = act;
  const busy = (clock.shared?.busy ?? []).filter(({ until }) => until > now);
  const last = longestBusy(clock, now, participants);
  const free: bigint = later(last?.until ?? now, behind ?? now);
  if (duration && (last || behind !== undefined))
    throw new VisitorBusyError(clock, free, last, act);
  if (!clock.running) return append;
  const end = free + duration > SPATIAL_MAX_TIME ? SPATIAL_MAX_TIME : free + duration;
  const answer = {
    ...append,
    stableResult: { ...(append.stableResult as object), nextFreeAt: end.toString() },
  };
  if (!duration || end === now) return answer;
  for (const personaId of new Set(participants)) busy.push({ personaId, until: end, act: kind });
  return withClock(request, answer, now, clock, {
    ...clock,
    version: clock.version + 1n,
    shared: { start: now, busy },
  });
}

/** Records that a player who left for good permits no skip any more, whether or not the clock runs. */
export function withoutChoices(
  request: JournalExecuteRequest,
  append: WorldCommandAppend,
  now: SimTimeMs,
  clock: TimelineClockPolicy | undefined,
  principalId: string,
): WorldCommandAppend {
  if (append.outcome !== "committed" || append.clockPolicy !== undefined || !clock) return append;
  const next = forgetChoices(clock, principalId);
  return next === clock
    ? append
    : withClock(request, append, now, clock, { ...next, version: clock.version + 1n });
}

type TimedAct = { readonly type: string; readonly payload: unknown };

export function rosterChoice(policy: VisitorMap, { type, payload }: TimedAct) {
  if (type === "visitor.join" && isRecord(payload) && typeof payload.allowSkip === "boolean")
    return payload.allowSkip;
  const { action } = isRecord(payload) ? payload : {};
  if (
    type === "visitor.leave" ||
    (type === "visitor.care" &&
      !policy.playerNeeds?.setback &&
      isRecord(action) &&
      action.kind === "fatal")
  )
    return "gone";
  return undefined;
}

/** Resolve once so the visitor record and the clock spend exactly the same requests. */
export function rosterSkip(player: VisitorAct, act: TimedAct) {
  const { clockPolicy: clock, players, visitorListeners } = player.locked;
  if (clock?.time !== "play" || (!clock.running && !clock.shared)) return;
  const policy = player.installed.policy;
  const choice = rosterChoice(policy, act);
  if (choice === undefined) return;
  const roster = players ?? visitorListeners;
  if (typeof choice === "boolean") {
    const { pending, ready, end, resting } = proposeSkip(clock, roster, player, choice);
    return { next: ready ? playedClockPolicy(ready, end, player.commandId) : pending, resting };
  }
  // A departing player withdraws their own request. Their last act can also run out a wait.
  if (!clock.skip?.some(({ until }) => until !== undefined)) return;
  const length = visitorActLength(policy, visitorActKind(act.type, act.payload));
  const spent =
    length === 0
      ? clock
      : afterTimedAct(clock, player.state.simulationTime, BigInt(length), [player.personaId]);
  const withdrawn = cancelWaits(spent, player);
  const changed = leavesForGood(act, player.locked)
    ? forgetChoices(withdrawn, player.principalId)
    : withdrawn;
  if (!changed.skip?.some(({ until }) => until !== undefined)) return;
  if (!roster) throw new TypeError("placed visitors unavailable");
  const key = visitorKey(player);
  const { ready, end, resting } = resolveSkip(
    changed,
    roster.filter((visitor) => visitorKey(visitor) !== key),
  );
  return ready ? { next: playedClockPolicy(ready, end, player.commandId), resting } : undefined;
}

/**
 * Where time moves with play, an accepted act spends time for each participant, in the act's own
 * transaction. A free act can withdraw a wait. A refusal leaves the clock alone, as does any act once a
 * game's ending stopped it. The world lives through the time in due-work steps of its own.
 */
export function takingTime(
  request: JournalExecuteRequest,
  locked: LockedPartitionState,
  policy: VisitorMap,
  now: SimTimeMs,
  /** The act whose length it takes: the command itself, or the one it carries. */
  act: TimedAct,
  append: WorldCommandAppend,
  skip: ReturnType<typeof rosterSkip>,
  workTurn?: bigint,
  behind?: bigint,
): WorldCommandAppend {
  const { clockPolicy, players, departing } = locked;
  const forGood = leavesForGood(act, locked);
  if (forGood && clockPolicy && !clockPolicy.running && !clockPolicy.shared)
    return withoutChoices(
      request,
      append,
      now,
      clockPolicy,
      departing?.principalId ?? request.authorization.principalId,
    );
  if (
    !clockPolicy ||
    (!clockPolicy.running && !clockPolicy.shared) ||
    append.outcome !== "committed" ||
    append.clockPolicy !== undefined
  )
    return append;
  const { inputs } = request.authorityDecision;
  const personaId = departing?.personaId ?? inputs.personaId!;
  const participants = [personaId, ...(append.jointPersonas ?? [])];
  // Together moves spend the seat's interval. Only settlement can charge the world for it.
  const free = append.takesNoTime || append.gameMoves?.some((move) => move.together);
  if (clockPolicy.time !== "play") {
    const kind = visitorActKind(act.type, act.payload);
    const duration = free ? 0n : ownDuration(policy, kind, workTurn);
    return ownTime(
      request,
      clockPolicy,
      now,
      participants,
      { kind, takes: duration },
      append,
      behind,
    );
  }
  const player = {
    principalId: departing?.principalId ?? request.authorization.principalId,
    worldMembershipId: departing?.worldMembershipId ?? inputs.worldMembershipId!,
    personaId,
  };
  const finish = (next: TimelineClockPolicy) =>
    withClock(
      request,
      append,
      now,
      clockPolicy,
      reportPlay(next, now, players, player, visitorActKind(act.type, act.payload), skip?.resting),
    );
  if (skip) return finish(skip.next);
  const length = free ? 0 : visitorActLength(policy, visitorActKind(act.type, act.payload));

  const spent =
    length === 0 ? clockPolicy : afterTimedAct(clockPolicy, now, BigInt(length), participants);
  const withdrawn = cancelWaits(spent, player);
  const changed = forGood ? forgetChoices(withdrawn, player.principalId) : withdrawn;
  if (changed === clockPolicy && !clockPolicy.reports?.some((r) => r.player === visitorKey(player)))
    return append;
  const next = length === 0 ? { ...changed, version: clockPolicy.version + 1n } : changed;
  return finish(next);
}

/** Even a fully covered act changes when its players will next be free. */
export function afterTimedAct(
  clockPolicy: TimelineClockPolicy,
  now: bigint,
  length: bigint,
  participants: readonly string[],
): TimelineClockPolicy {
  // A crossing can advance this place beyond the last interval its players shared.
  const previous = now > clockPolicy.simulationAnchor ? undefined : clockPolicy.shared;
  const { until, shared } = shareTime(previous, now, length, participants);
  return { ...playedClockPolicy(clockPolicy, until), ...(shared && { shared }) };
}

/**
 * While a player waits, the first event the pack marks as rousing ends the wait when it happens: what
 * a step's `events` hold of one. An advance that ran past that moment is not written, and
 * `WorldRousedEarlierError` says where to step to instead. Nor is one that stopped in chunks before
 * its fixed end: stepped to where it got, its later chunks pass no time that could hold such an event.
 */
export function rousedIn(
  { clockPolicy }: LockedPartitionState,
  policy: VisitorMap | undefined,
  events: readonly WorldSemanticEvent[],
  /** From when to when it passed; `through` is the end of an advance that may still end sooner. */
  { from, to, through }: { from: bigint; to: bigint; through: bigint | undefined },
) {
  const wait = clockPolicy?.wait;
  if (!wait || wait.roused || !policy?.rousing) return undefined;
  const found = firstRousing(policy.rousing, events);
  const at = found?.event.simulationTime ?? to;
  if (through !== undefined && at < through && (found || at > from))
    throw new WorldRousedEarlierError(at);
  return found && at < clockPolicy.simulationAnchor ? found : undefined;
}

/** The step that ends a wait, with the clock stopped where it ended and what roused the player. */
export function wakened(
  request: JournalExecuteRequest,
  { clockPolicy }: LockedPartitionState,
  { index, text }: NonNullable<ReturnType<typeof rousedIn>>,
  end: SimTimeMs,
  append: WorldCommandAppend,
): WorldCommandAppend {
  const wait = clockPolicy?.wait;
  if (!wait) throw new TypeError("nobody waits");
  const { eventId } = append.events[index]!;
  const roused = { eventId, at: end, text };
  return withClock(request, append, end, clockPolicy, rousedClockPolicy(clockPolicy, wait, roused));
}
