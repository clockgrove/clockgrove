import { decodeOpaqueId, type SimTimeMs } from "@clockgrove/contracts";
import { visitorKey } from "@clockgrove/domain";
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
import { shareTime } from "../shared-time.js";
import { cancelWaits, proposeSkip, resolveSkip } from "../skip.js";
import {
  CLOCK_POLICY_CHANGED,
  clockChange,
  playedClockPolicy,
  rousedClockPolicy,
  type TimelineClockPolicy,
} from "../timeline-clock.js";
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
    eventId: decodeOpaqueId(`${command.commandId}:event:${append.events.length}`, "EventId"),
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
  const named = type.slice("visitor.".length);
  // A use with a length of its own, such as feeding; then the command's, since an asked act is talk.
  for (const kind of [use, named])
    if (typeof kind === "string" && VISITOR_ACT_KINDS.includes(kind)) return kind;
  return isRecord(action) && typeof action.kind === "string" ? action.kind : named;
}

/**
 * Where time moves with play, an accepted act spends time for each participant, in the act's own
 * transaction. A free act can withdraw a wait. A refusal leaves the clock alone, as does any act once a
 * game's ending stopped it. The world lives through the time in due-work steps of its own.
 */
export function takingTime(
  request: JournalExecuteRequest,
  { clockPolicy, visitorListeners, players }: LockedPartitionState,
  policy: VisitorMap,
  now: SimTimeMs,
  /** The act whose length it takes: the command itself, or the one it carries. */
  act: { readonly type: string; readonly payload: unknown },
  append: WorldCommandAppend,
): WorldCommandAppend {
  if (
    clockPolicy?.time !== "play" ||
    !clockPolicy.running ||
    append.outcome !== "committed" ||
    append.clockPolicy !== undefined
  )
    return append;
  const { inputs } = request.authorityDecision;
  const personaId = inputs.personaId!;
  const player = {
    principalId: request.authorization.principalId,
    worldMembershipId: inputs.worldMembershipId!,
    personaId,
  };
  const finish = (next: TimelineClockPolicy) =>
    withClock(
      request,
      append,
      now,
      clockPolicy,
      reportPlay(next, now, players, player, visitorActKind(act.type, act.payload)),
    );
  if (
    act.type === "visitor.join" &&
    isRecord(act.payload) &&
    typeof act.payload.allowSkip === "boolean"
  ) {
    const { pending, ready, end } = proposeSkip(
      clockPolicy,
      players ?? visitorListeners,
      player,
      act.payload.allowSkip,
    );
    return finish(ready ? playedClockPolicy(ready, end, request.command.commandId) : pending);
  }
  const length = append.takesNoTime
    ? 0
    : visitorActLength(policy, visitorActKind(act.type, act.payload));

  const participants = [personaId, ...(append.jointPersonas ?? [])];
  const spent =
    length === 0 ? clockPolicy : afterTimedAct(clockPolicy, now, BigInt(length), participants);
  const changed = cancelWaits(spent, player);
  if (act.type === "visitor.leave" && changed.skip?.some(({ until }) => until !== undefined)) {
    const roster = players ?? visitorListeners;
    if (!roster) throw new TypeError("placed visitors unavailable");
    const key = visitorKey(player);
    const { ready, end } = resolveSkip(
      changed,
      roster.filter((visitor) => visitorKey(visitor) !== key),
    );
    if (ready) return finish(playedClockPolicy(ready, end, request.command.commandId));
  }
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
  const { until, shared } = shareTime(clockPolicy.shared, now, length, participants);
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
