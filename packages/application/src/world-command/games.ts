import { decodeOpaqueId, type SimTimeMs } from "@clockgrove/contracts";
import { type GamesState, validateGamesState, type WorldState } from "@clockgrove/domain";
import { placeAfter, settleGames, thingsOf, type VisitorMap, versionOf } from "@clockgrove/kernel";
import { encodeCanonicalNode } from "../canonical-node.js";
import { CLOCK_POLICY_CHANGED, JOURNAL_EVENT_REGISTRY } from "../event-registry.js";
import type { JournalEventDraft, JournalExecuteRequest } from "../journal.js";
import { computePayloadHash, verifyJournalRequest } from "../journal-verification.js";
import { encodePartitionState } from "../partition-state.js";
import { transitionTimelineClockPolicy } from "../timeline-clock.js";
import { refused } from "../visitor/act.js";
import { VISITOR_COMMONS, VISITOR_MOBILITY, VISITOR_TRANSITION } from "../visitor/events.js";
import {
  VISITOR_BROUGHT,
  VISITOR_JOIN,
  VISITOR_LEAVE,
  VISITOR_WITHDRAW,
} from "../visitor/families.js";
import { isRecord, textsIn } from "../visitor/reading.js";
import { decodeVisitorTransition } from "../visitor/transitions.js";
import { isVisitorCommand, visitorPossession } from "../visitor-command.js";
import type { WorldCommandPerceptions } from "../world-perception.js";
import { headOf } from "./record.js";
import {
  KERNEL_EVENT_PRIVACY_CLASS,
  type LockedPartitionState,
  type WorldCommandAppend,
} from "./types.js";

/** What a visitor may still do in a world whose game stopped it: come, go, and take out their media. */
const AFTER_THE_END: ReadonlySet<string> = new Set([VISITOR_JOIN, VISITOR_LEAVE, VISITOR_WITHDRAW]);

/**
 * The refusal of an act in a world a game's ending stopped; `undefined` where it may go on. The
 * world's own commands (its clock, its author's edits) are its keeper's, and stay theirs.
 */
export function refusedAfterTheEnd(
  { command: { type } }: JournalExecuteRequest,
  locked: LockedPartitionState,
): WorldCommandAppend | undefined {
  if (
    headOf(locked).games?.over === undefined ||
    AFTER_THE_END.has(type) ||
    type.startsWith("world.")
  )
    return undefined;
  const { visitorDenial: _denial, ...refusal } = refused({
    code: "world-over",
    reason: "This world's game has ended, and the world with it.",
  });
  // The journal keeps a visitor's refusal as a policy denial; the caller gets its own code.
  return { ...refusal, ...(isVisitorCommand(type) && { visitorDenial: "policy-denied" }) };
}

/** Where each visitor stands after the act. */
function visitorsAfter(locked: LockedPartitionState, events: readonly JournalEventDraft[]) {
  let visitors = locked.visitorListeners ?? [];
  let arrived: string | undefined;
  for (const event of events) {
    if (event.type !== VISITOR_TRANSITION) continue;
    const { principalId, worldMembershipId, personaId } = event.attribution;
    if (!principalId || !worldMembershipId || !personaId)
      throw new TypeError("a visitor event names its visitor");
    const transition = decodeVisitorTransition(event);
    const spaceId = placeAfter(transition);
    if (transition.kind === "joined") arrived = personaId;
    visitors = [
      ...visitors.filter(
        (visitor) =>
          visitor.principalId !== principalId ||
          visitor.worldMembershipId !== worldMembershipId ||
          visitor.personaId !== personaId,
      ),
      ...(spaceId === null ? [] : [{ principalId, worldMembershipId, personaId, spaceId }]),
    ];
  }
  return { visitors, arrived };
}

/** Who holds each thing in a hand after the act. */
function holdersAfter(locked: LockedPartitionState, events: readonly JournalEventDraft[]) {
  const holders = new Map(
    (locked.holdings?.possessions ?? locked.hands ?? []).map((possession) => [
      possession.objectId as string,
      possession.holder,
    ]),
  );
  for (const event of events) {
    if (event.type !== VISITOR_MOBILITY && event.type !== VISITOR_BROUGHT) continue;
    const { payload } = event;
    // A thing carried from one place to another stays in the hand that carries it.
    if (!isRecord(payload) || payload.kind === "crossSpace") continue;
    const objectId = isRecord(payload.action) ? payload.action.objectId : payload.objectId;
    const possession = visitorPossession(event);
    if (possession) holders.set(possession.objectId, possession.holder);
    else holders.delete(String(objectId));
  }
  return (personaId: string, thing: string) => {
    const holder = holders.get(thing);
    return holder?.kind === "persona" && holder.personaId === personaId;
  };
}

/**
 * The act with what it did to the world's games, each as an event of its own after the act's: the
 * games it started, the points it earned and the endings it brought. They are written with the act or
 * not at all. An act that touches no game is returned as it was.
 */
export function withGames(
  request: JournalExecuteRequest,
  locked: LockedPartitionState,
  append: WorldCommandAppend,
  policy: Pick<VisitorMap, "games"> | undefined,
  mayStop: boolean,
  perception: WorldCommandPerceptions | undefined,
): WorldCommandAppend {
  // The state an act left is handed over for its games alone, and goes no further.
  const { after, ...act } = append;
  const { events, state, rowChanges } = act;
  const [first] = events;
  if (
    !policy?.games?.length ||
    act.outcome !== "committed" ||
    first === undefined ||
    state === undefined ||
    // The kernel resumes an unfinished step from the very state it left: its last part settles them.
    act.continuation ||
    locked.physicalBranch
  )
    return act;
  const live = rowChanges && locked.live;
  if (!live && !after) throw new TypeError("an act's state is unavailable to its games");
  const thing = live ? (id: string) => live.thing(id) : thingsOf(versionOf(after!.state));
  const acted = BigInt(events[events.length - 1]!.simulationTime);
  const time = (acted > state.simulationTime ? acted : state.simulationTime) as SimTimeMs;
  const { visitors, arrived } = visitorsAfter(locked, events);
  const settled = settleGames(
    policy.games,
    (live ? live.head : after!.state).games,
    { time, thing, visitors, holds: holdersAfter(locked, events) },
    {
      ...(arrived !== undefined && {
        arrived: {
          personaId: arrived,
          roles: request.authorityDecision.inputs.roles.map(String),
        },
      }),
      happened: (type, thing) => {
        const found = events.find(
          (event) =>
            event.type === type &&
            (thing === undefined || [...textsIn(event.payload)].includes(thing)),
        );
        return found && (found.attribution.personaId ?? null);
      },
      mayStop,
    },
  );
  if (!settled.facts.length) return act;

  const { causationId: _causation, ...envelope } = first;
  const added: JournalEventDraft[] = [];
  const add = (type: string, payload: object, policyVersions: Record<string, string> = {}) =>
    added.push({
      ...envelope,
      schemaVersion: 2,
      eventId: decodeOpaqueId(
        `${request.command.commandId}:event:${events.length + added.length}`,
        "EventId",
      ),
      type,
      simulationTime: time,
      policyVersions,
      privacyClass: KERNEL_EVENT_PRIVACY_CLASS,
      payloadHash: computePayloadHash(payload),
      payload,
    });
  let { revision } = state;
  for (const fact of settled.facts) {
    revision += 1n;
    add(VISITOR_COMMONS, {
      revision: revision.toString(),
      simulationTime: time.toString(),
      fact,
    });
  }
  const games: unknown = settled.games;
  validateGamesState(games);
  // The world stops at the very instant its game ended: nothing earned since then is lived through.
  const { clockPolicy: running } = locked;
  const clockPolicy =
    games.over !== undefined && running?.running
      ? transitionTimelineClockPolicy(
          running,
          { type: "PauseWorld", schemaVersion: 1 },
          time,
          running.wallAnchor,
        )
      : undefined;
  if (clockPolicy)
    add(
      CLOCK_POLICY_CHANGED,
      {
        reason: "PauseWorld",
        previousVersion: running!.version.toString(),
        clockPolicy: encodeCanonicalNode(clockPolicy),
      },
      { clock: clockPolicy.version.toString() },
    );
  const all = [...events, ...added];
  verifyJournalRequest({ ...request, events: all }, JOURNAL_EVENT_REGISTRY);

  const header: Pick<WorldState, "revision" | "simulationTime"> & { games: GamesState } = {
    games,
    revision,
    simulationTime: time,
  };
  const commit = live?.amend(header);
  const next =
    commit?.state ?? encodePartitionState({ ...after!, state: { ...after!.state, ...header } });
  const ended = settled.facts.some(({ action }) => action === "game-ended");
  const result = act.stableResult as Readonly<Record<string, unknown>>;
  return {
    ...act,
    events: all,
    state: next,
    ...(commit && { rowChanges: commit.rowChanges }),
    ...(clockPolicy && { clockPolicy }),
    stableResult: {
      ...result,
      revision: next.revision.toString(),
      simulationTime: next.simulationTime.toString(),
      eventCount: Number(result.eventCount) + added.length,
      stateHash: next.stateHash,
    },
    projectionDelta: {
      fromRevision: locked.revision.toString(),
      ...(act.projectionDelta as object | null),
      toRevision: next.revision.toString(),
    },
    // Who perceives an ending is worked out over the whole world, from the journal, after the commit.
    ...(ended && perception && { perceptions: perception }),
  };
}
