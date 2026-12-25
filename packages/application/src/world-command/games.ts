import { decodeOpaqueId, type SimTimeMs } from "@clockgrove/contracts";
import {
  type GameDeclaration,
  type GamePerson,
  type GamesState,
  gameFactOf,
  personOf,
  samePerson,
  validateGamesState,
  type WorldState,
} from "@clockgrove/domain";
import { placeAfter, settleGames, thingsOf, type VisitorMap, versionOf } from "@clockgrove/kernel";
import { isTrustedId } from "../authority-decision.js";
import { decodeCanonicalNode, encodeCanonicalNode } from "../canonical-node.js";
import { CLOCK_POLICY_CHANGED, JOURNAL_EVENT_REGISTRY } from "../event-registry.js";
import type { JournalEventDraft, JournalExecuteRequest } from "../journal.js";
import { computePayloadHash, verifyJournalRequest } from "../journal-verification.js";
import { encodePartitionState, plainValue } from "../partition-state.js";
import { transitionTimelineClockPolicy } from "../timeline-clock.js";
import { refused } from "../visitor/act.js";
import { VISITOR_COMMONS, VISITOR_MOBILITY, VISITOR_TRANSITION } from "../visitor/events.js";
import {
  VISITOR_BROUGHT,
  VISITOR_JOIN,
  VISITOR_LEAVE,
  VISITOR_WITHDRAW,
} from "../visitor/families.js";
import { isRecord } from "../visitor/reading.js";
import { decodeVisitorTransition } from "../visitor/transitions.js";
import { isVisitorCommand, visitorPossession } from "../visitor-command.js";
import {
  decodeWorldContinuation,
  encodeWorldContinuation,
  type GamesBefore,
} from "../world-continuation.js";
import type { WorldCommandPerceptions } from "../world-perception.js";
import { GameTableForgottenError } from "./errors.js";
import { headOf } from "./record.js";
import {
  KERNEL_EVENT_PRIVACY_CLASS,
  type LockedPartitionState,
  type WorldCommandAppend,
} from "./types.js";

/** What a visitor may still do in a world whose game stopped it: come, go, and take out their media. */
const AFTER_THE_END: ReadonlySet<string> = new Set([VISITOR_JOIN, VISITOR_LEAVE, VISITOR_WITHDRAW]);

/**
 * The refusal of an act in a world a game's ending stopped; `undefined` where it may go on. Its keeper
 * still has the clock and rule controls, which never come here, a preview branch and the changes
 * promoted from one. The world's own due work goes on when its keeper starts the clock again; the same
 * `world.*` commands from anyone else are acts like any other.
 */
export function refusedAfterTheEnd(
  { command: { type, commandId } }: JournalExecuteRequest,
  locked: LockedPartitionState,
): WorldCommandAppend | undefined {
  if (
    headOf(locked).games?.over === undefined ||
    AFTER_THE_END.has(type) ||
    locked.physicalBranch ||
    locked.livePromotionAuthorized ||
    (isTrustedId(commandId) && type.startsWith("world."))
  )
    return undefined;
  const { visitorDenial: _denial, ...refusal } = refused({
    code: "world-over",
    reason: "This world's game has ended, and the world with it.",
  });
  // The journal keeps a visitor's refusal as a policy denial; the caller gets its own code.
  return { ...refusal, ...(isVisitorCommand(type) && { visitorDenial: "policy-denied" }) };
}

/**
 * The events of an act's receipt (`visitorCommand` its type, when a visitor's) without what the act did to the world's games: whoever may perceive
 * that does, wherever they stand, and the players read it (`shared_games`). A visitor's own `visitor.commons`
 * act on a game stays, without who anyone is beside their persona. The clock a game's ending paused is
 * the world's, never a visitor's.
 */
export function withoutGames<
  Event extends { readonly type: string; readonly payload: unknown; readonly payloadHash: string },
>(events: readonly Event[], visitorCommand: string | undefined): readonly Event[] {
  const own =
    visitorCommand === VISITOR_COMMONS
      ? events.find(({ type }) => type === VISITOR_COMMONS)
      : undefined;
  return events.flatMap((event) => {
    if (event.type === CLOCK_POLICY_CHANGED) return visitorCommand === undefined ? [event] : [];
    const fact =
      event.type === VISITOR_COMMONS && isRecord(event.payload)
        ? gameFactOf(event.payload.fact)
        : undefined;
    if (!fact) return [event];
    if (event !== own) return [];
    const { action, gameId } = fact;
    const payload = {
      ...(event.payload as object),
      fact: { action, gameId, ...(fact.action === "game-start" && { game: fact.game }) },
    };
    return [{ ...event, payload, payloadHash: computePayloadHash(payload) }];
  });
}

/** Where each visitor stands after the act. */
function visitorsAfter(locked: LockedPartitionState, events: readonly JournalEventDraft[]) {
  let visitors = locked.visitorListeners ?? [];
  let arrived: GamePerson | undefined;
  for (const event of events) {
    if (event.type !== VISITOR_TRANSITION) continue;
    const { principalId, worldMembershipId, personaId } = event.attribution;
    if (!principalId || !worldMembershipId || !personaId)
      throw new TypeError("a visitor event names its visitor");
    const transition = decodeVisitorTransition(event);
    const spaceId = placeAfter(transition);
    const person = { principalId, worldMembershipId, personaId };
    if (transition.kind === "joined") arrived = person;
    visitors = [
      ...visitors.filter((visitor) => !samePerson(visitor, person)),
      ...(spaceId === null ? [] : [{ ...person, spaceId }]),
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

/** A field that holds the id of a thing, a place or a person, or a list of them; never words. */
const ID_FIELD = /^id$|Ids?$/u;

function* idsIn(value: unknown): Iterable<string> {
  if (Array.isArray(value)) for (const item of value) yield* idsIn(item);
  else if (isRecord(value))
    for (const [name, item] of Object.entries(value)) {
      if (!ID_FIELD.test(name)) yield* idsIn(item);
      else
        for (const id of Array.isArray(item) ? item : [item]) if (typeof id === "string") yield id;
    }
}

/** Whether the event is about `thing`: names it as a reference, whatever its words say. */
function names({ payload }: JournalEventDraft, thing: string): boolean {
  const kernelEvent = isRecord(payload) ? payload.kernelEvent : undefined;
  const told =
    kernelEvent === undefined ? payload : plainValue(decodeCanonicalNode(kernelEvent as never));
  return [...idsIn(told)].includes(thing);
}

/** What the act's events start, with what its unfinished earlier parts left to start. */
function startsOf(
  declared: readonly GameDeclaration[],
  events: readonly JournalEventDraft[],
  before: GamesBefore | undefined,
): GamesBefore["starts"] {
  return declared.flatMap(({ id, start }) => {
    if (start.on !== "event") return [];
    const kept = before?.starts.find(({ game }) => game === id);
    if (kept) return [kept];
    const event = events.find(
      (one) => one.type === start.type && (!start.thing || names(one, start.thing)),
    );
    if (!event) return [];
    const { principalId, worldMembershipId, personaId } = event.attribution;
    const by =
      principalId && worldMembershipId && personaId
        ? personOf({ principalId, worldMembershipId, personaId })
        : null;
    return [{ game: id, by }];
  });
}

/**
 * The act with what it did to the world's games, each as an event of its own after the act's: the
 * games it started, the points it earned and the endings it brought. They are written with the act or
 * not at all. An act that touches no game is returned as it was. `began` is the world's time before it.
 */
export function withGames(
  request: JournalExecuteRequest,
  locked: LockedPartitionState,
  append: WorldCommandAppend,
  policy: Pick<VisitorMap, "games"> | undefined,
  mayStop: boolean,
  perception: WorldCommandPerceptions | undefined,
  began: SimTimeMs,
): WorldCommandAppend {
  // The state an act left is handed over for its games alone, and goes no further.
  const { after, ...act } = append;
  const { events, state, rowChanges } = act;
  if (
    !policy?.games?.length ||
    act.outcome !== "committed" ||
    state === undefined ||
    locked.physicalBranch
  )
    return act;
  const earlier = locked.continuation?.record.games;
  const from = earlier?.from ?? began;
  const starts = startsOf(policy.games, events, earlier);
  // The kernel resumes an unfinished step from the very state it left, so its last part settles the
  // games of them all: what the parts before it started waits with the continuation.
  if (act.continuation)
    return {
      ...act,
      continuation: encodeWorldContinuation({
        ...decodeWorldContinuation(act.continuation),
        games: { from, starts },
      }),
    };
  if (!events.length && !earlier) return act;
  const live = rowChanges && locked.live;
  if (!live && !after) throw new TypeError("an act's state is unavailable to its games");
  const thing = live ? (id: string) => live.thing(id) : thingsOf(versionOf(after!.state));
  const acted = BigInt(events.at(-1)?.simulationTime ?? 0);
  const time = (acted > state.simulationTime ? acted : state.simulationTime) as SimTimeMs;
  const { visitors, arrived } = visitorsAfter(locked, events);
  const settled = settleGames(
    policy.games,
    (live ? live.head : after!.state).games,
    { time, thing, visitors, holds: holdersAfter(locked, events) },
    {
      from,
      ...(arrived !== undefined && {
        arrived: {
          person: arrived,
          roles: request.authorityDecision.inputs.roles.map(String),
        },
      }),
      happened: (id) => starts.find(({ game }) => game === id)?.by,
      mayStop,
    },
    (key) => {
      const found = locked.gameTables?.get(key);
      if (found === undefined) throw new GameTableForgottenError(key);
      return found ?? undefined;
    },
  );
  if (!settled.facts.length) return act;

  const { command, route } = request;
  if (route === undefined) throw new TypeError("a world command always has a route");
  const { principalId } = command.attribution;
  const added: JournalEventDraft[] = [];
  const add = (type: string, payload: object, policyVersions: Record<string, string> = {}) =>
    added.push({
      ...route,
      schemaVersion: 2,
      eventId: decodeOpaqueId(
        `${command.commandId}:event:${events.length + added.length}`,
        "EventId",
      ),
      type,
      simulationTime: time,
      correlationId: command.context.correlationId,
      attribution: {
        ...command.attribution,
        authorityDecisionId: request.authorityDecision.authorityDecisionId,
      },
      ...(principalId !== undefined && { principalId }),
      ...(events[0]?.ruleFiringId && { ruleFiringId: events[0].ruleFiringId }),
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
  const running = act.clockPolicy ?? locked.clockPolicy;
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
  // `eventCount` stays the act's own: its receipt never says that a game elsewhere went on or ended.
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
      stateHash: next.stateHash,
      // A clock control answers with the policy it leaves.
      ...(clockPolicy && act.clockPolicy && { clockPolicy: encodeCanonicalNode(clockPolicy) }),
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
