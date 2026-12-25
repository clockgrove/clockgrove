import { decodeOpaqueId, type SimTimeMs } from "@clockgrove/contracts";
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
 * Where time moves with play, an accepted act takes the clock on by its length, in the act's own
 * transaction. A refusal, and an act that takes no time, leaves it alone. The world lives through the
 * time in due-work steps of its own.
 */
export function takingTime(
  request: JournalExecuteRequest,
  { clockPolicy }: LockedPartitionState,
  policy: VisitorMap,
  now: SimTimeMs,
  append: WorldCommandAppend,
): WorldCommandAppend {
  if (
    clockPolicy?.time !== "play" ||
    append.outcome !== "committed" ||
    append.clockPolicy !== undefined ||
    append.undecided
  )
    return append;
  const length = visitorActLength(
    policy,
    visitorActKind(request.command.type, request.command.payload),
  );
  return length === 0
    ? append
    : withClock(
        request,
        append,
        now,
        clockPolicy,
        playedClockPolicy(clockPolicy, now + BigInt(length)),
      );
}

/**
 * While a player waits, the first event the pack marks as rousing ends the wait when it happens. A step
 * that ran past that moment is not written: `WorldRousedEarlierError` says where to step to instead.
 * A step in chunks has a fixed end, so there the wait ends where the chunk does.
 */
export function rousing(
  request: JournalExecuteRequest,
  { clockPolicy }: LockedPartitionState,
  policy: VisitorMap | undefined,
  events: readonly WorldSemanticEvent[],
  end: { readonly time: SimTimeMs; readonly chunked: boolean },
  append: WorldCommandAppend,
): WorldCommandAppend {
  const wait = clockPolicy?.wait;
  if (clockPolicy === undefined || !wait || wait.roused || !policy?.rousing) return append;
  const found = firstRousing(policy.rousing, events);
  if (!found || found.event.simulationTime >= clockPolicy.simulationAnchor) return append;
  const { simulationTime } = found.event;
  if (simulationTime < end.time && !end.chunked) throw new WorldRousedEarlierError(simulationTime);
  const { eventId } = append.events[found.index]!;
  const roused = { eventId, at: end.time, text: found.text };
  return withClock(
    request,
    append,
    end.time,
    clockPolicy,
    rousedClockPolicy(clockPolicy, wait, roused),
  );
}
