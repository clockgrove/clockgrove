import type { SimTimeMs } from "@clockgrove/contracts";
import {
  eventRefersTo,
  type GameDeclaration,
  type GamePerson,
  type GamesState,
  gameCharacterSeat,
  gameEndingFor,
  gameFactOf,
  gameReceipt,
  personOf,
  samePerson,
  validateGamesState,
  visitorKey,
  type WorldState,
} from "@clockgrove/domain";
import {
  isPlaced,
  piecesAsked,
  settleGames,
  settleHarm,
  settleSeatNeeds,
  thingsOf,
  type VisitorMap,
  versionOf,
  visitorsOf,
  type WorldVisitors,
} from "@clockgrove/kernel";
import { isTrustedId } from "../authority-decision.js";
import { decodeCanonicalNode, encodeCanonicalNode } from "../canonical-node.js";
import { JOURNAL_EVENT_REGISTRY } from "../event-registry.js";
import type { JournalEventDraft, JournalExecuteRequest } from "../journal.js";
import { computePayloadHash, verifyJournalRequest } from "../journal-verification.js";
import { encodePartitionState, plainValue } from "../partition-state.js";
import {
  CLOCK_POLICY_CHANGED,
  playedClockPolicy,
  transitionTimelineClockPolicy,
} from "../timeline-clock.js";
import { refused } from "../visitor/act.js";
import { visitorOf } from "../visitor/bodies.js";
import { VISITOR_COMMONS, VISITOR_LEAVE, VISITOR_TRANSITION } from "../visitor/events.js";
import { commonsRevision } from "../visitor/facts.js";
import {
  undoActionOf,
  VISITOR_JOIN,
  VISITOR_TRY,
  VISITOR_WITHDRAW,
} from "../visitor/families.list.js";
import { isHarmChoice } from "../visitor/harm-choice.js";
import { isRecord } from "../visitor/reading.js";
import { decodeVisitorTransition } from "../visitor/transitions.js";
import { isVisitorCommand } from "../visitor-command.js";
import {
  decodeWorldContinuation,
  encodeWorldContinuation,
  type GamesBefore,
} from "../world-continuation.js";
import type { WorldCommandPerceptions } from "../world-perception.js";
import { attributedTo } from "./acting.js";
import { GameTableForgottenError } from "./errors.js";
import { jointEvidence, listenerEvidence } from "./game-evidence.js";
import { dealHands } from "./holdings.js";
import { commandPerceptions } from "./perceive.js";
import { visitorActKind } from "./play-time.js";
import { followingEvent, headOf, worldReactionDispatches } from "./record.js";
import type { Dealt, LockedPartitionState, WorldCommandAppend } from "./types.js";

/** What a visitor may still do in a world whose game stopped it: come, go, and take out their media. */
const AFTER_THE_END: ReadonlySet<string> = new Set([VISITOR_JOIN, VISITOR_LEAVE, VISITOR_WITHDRAW]);

/**
 * The refusal of an act in a world a game's ending stopped; `undefined` where it may go on. Its keeper
 * still has the clock and rule controls, which never come here, a preview branch and the changes
 * promoted from one. The world's own due work goes on when its keeper starts the clock again; the same
 * `world.*` commands from anyone else are acts like any other. So does whoever was on the way between
 * places when it ended: they arrive or go back.
 */
export function refusedAfterTheEnd(
  { command: { type, commandId, payload } }: JournalExecuteRequest,
  locked: LockedPartitionState,
): WorldCommandAppend | undefined {
  if (
    headOf(locked).games?.over === undefined ||
    AFTER_THE_END.has(type) ||
    isHarmChoice({ type, payload }) ||
    // The act that ended it may be taken back, and the ending with it.
    undoActionOf(type, payload) !== undefined ||
    locked.physicalBranch ||
    locked.livePromotionAuthorized ||
    (isTrustedId(commandId) && /^(?:world|place)\./u.test(type))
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
 * the world's, never a visitor's; the time a visitor's own act took is theirs. Other players' schedules stay private.
 */
export function withoutGames<
  Event extends { readonly type: string; readonly payload: unknown; readonly payloadHash: string },
>(events: readonly Event[], visitorCommand: string | undefined): readonly Event[] {
  const own =
    visitorCommand === VISITOR_COMMONS || visitorCommand === VISITOR_TRY
      ? events.find(({ type }) => type === VISITOR_COMMONS)
      : undefined;
  return events.flatMap((event) => {
    // A resident response has its own operands and audience, even in a visitor command.
    if (
      "attribution" in event &&
      isRecord(event.attribution) &&
      event.attribution.principalId === "game-character"
    )
      return [];
    if (event.type === CLOCK_POLICY_CHANGED) {
      if (visitorCommand === undefined) return [event];
      const change = event.payload;
      if (!isRecord(change) || change.reason !== visitorCommand) return [];
      if (change.clockPolicy === undefined) return [event];
      const policy = decodeCanonicalNode(change.clockPolicy);
      if (
        !isRecord(policy) ||
        (!("shared" in policy) &&
          !("skip" in policy) &&
          !("reports" in policy) &&
          !("agreement" in policy))
      )
        return [event];
      const {
        shared: _shared,
        skip: _skip,
        agreement: _agreement,
        reports: _reports,
        ...visible
      } = policy;
      const payload = { ...change, clockPolicy: encodeCanonicalNode(visible) };
      return [{ ...event, payload, payloadHash: computePayloadHash(payload) }];
    }
    const fact =
      event.type === VISITOR_COMMONS && isRecord(event.payload)
        ? gameFactOf(event.payload.fact)
        : undefined;
    if (!fact) return [event];
    if (event !== own) return [];
    const { miss: _miss, ...publicFields } = event.payload as { miss?: unknown };
    const payload = { ...publicFields, fact: gameReceipt(fact) };
    return [{ ...event, payload, payloadHash: computePayloadHash(payload) }];
  });
}

/** Where each visitor who may be here stands after the act, by the state it left, and who joined by it. */
function visitorsAfter(
  locked: LockedPartitionState,
  events: readonly JournalEventDraft[],
  after: Pick<WorldVisitors, "all">,
) {
  const allowed = new Set((locked.players ?? locked.visitorListeners ?? []).map(visitorKey));
  let arrived: GamePerson | undefined;
  for (const event of events) {
    if (event.type !== VISITOR_TRANSITION) continue;
    const person = visitorOf(event.attribution);
    allowed.add(visitorKey(person));
    if (decodeVisitorTransition(event).kind === "joined") arrived = person;
  }
  const bodies = after.all();
  const visitors = bodies
    .filter(isPlaced)
    .filter((body) => allowed.has(visitorKey(body)) && !body.needs?.diedBy)
    .map(({ principalId, worldMembershipId, personaId, spaceId }) => ({
      principalId,
      worldMembershipId,
      personaId,
      spaceId,
    }));
  return { visitors, arrived, bodies };
}

/** Whether the event is about `thing`: its own payload refers to it, whatever its words say. */
function names({ type, payload }: JournalEventDraft, thing: string): boolean {
  const kernelEvent = isRecord(payload) ? payload.kernelEvent : undefined;
  if (kernelEvent === undefined) return eventRefersTo(type, payload, thing);
  const told = plainValue(decodeCanonicalNode(kernelEvent as never));
  return isRecord(told) && eventRefersTo(type, told.payload, thing);
}

/** Scheduled residents and character rules act without a visitor command. */
function residentAct(
  event: JournalEventDraft,
  sequence: string,
  departures: Map<string, { eventId: string; sequence: string }>,
) {
  const { payload, type, eventId } = event;
  if (!isRecord(payload) || !payload.kernelEvent) return [];
  if (!type.startsWith("resident.") && !type.startsWith("character.")) return [];
  const told = plainValue(decodeCanonicalNode(payload.kernelEvent as never));
  if (!isRecord(told) || !isRecord(told.payload)) return [];
  const { actorId, objectId, spaceId } = told.payload;
  const moving = type === "character.arrived";
  if (type === "character.left" && typeof objectId === "string") {
    departures.set(objectId, { eventId, sequence });
    return [];
  }
  const actor = event.ruleFiringId
    ? event.attribution.effectiveActorId
    : type.startsWith("resident.")
      ? actorId
      : told.onRound
        ? objectId
        : undefined;
  if (
    type === "character.left" ||
    typeof actor !== "string" ||
    actor === "clockgrove:rule" ||
    type === "resident.stepped"
  )
    return [];
  const departure = moving && departures.get(actor);
  return [
    {
      ...gameCharacterSeat(actor),
      is: "acted" as const,
      eventId,
      sequence,
      ...(departure && { departure }),
      act: moving ? "move" : type,
      ...(typeof objectId === "string" && { thing: objectId }),
      ...(typeof spaceId === "string" && { space: spaceId }),
    },
  ];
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

export interface GameResponse {
  readonly actor: GamePerson;
  readonly kind: string;
  readonly offset: number;
}

/**
 * The act with what it did to the world's games, each as an event of its own after the act's: the
 * games it started, the points it earned and the endings it brought. They are written with the act or
 * not at all. An act that touches no game is returned as it was, and either way the state the act left
 * goes on with it to `withHoldings`. `began` is the world's time before it.
 */
export function withGames(
  request: JournalExecuteRequest,
  locked: LockedPartitionState,
  append: WorldCommandAppend,
  policy: Pick<VisitorMap, "games" | "holdings" | "playerNeeds"> | undefined,
  mayStop: boolean,
  perception: WorldCommandPerceptions | undefined,
  began: SimTimeMs,
  wallTime?: () => bigint,
  response?: GameResponse,
  criticalHealth?: number,
): WorldCommandAppend {
  // A claim made of the act is handed over for its games alone.
  const { tried, responseTries, gameMoves, gameEvidence, ...act } = append;
  const { after } = act;
  const { events, state, rowChanges } = act;
  if (
    (!response && isHarmChoice(request.command)) ||
    !policy?.games?.length ||
    act.outcome !== "committed" ||
    state === undefined ||
    locked.physicalBranch
  )
    return act;
  const earlier = response ? undefined : locked.continuation?.record.games;
  const from = earlier?.from ?? began;
  const recent = response ? events.slice(response.offset) : events;
  const starts = startsOf(policy.games, recent, earlier);
  const departures = new Map<string, { eventId: string; sequence: string }>();
  const residentActs = [
    ...(earlier?.residentActs ?? []),
    ...recent.flatMap((event, i) =>
      residentAct(
        event,
        (locked.coveredHeadSequence + BigInt((response?.offset ?? 0) + i + 1)).toString(),
        departures,
      ),
    ),
  ];

  const hearings = [...(earlier?.hearings ?? []), ...recent.flatMap(listenerEvidence)];
  // The kernel resumes an unfinished step from the very state it left, so its last part settles the
  // games of them all: what the parts before it started waits with the continuation.
  if (act.continuation) {
    // Sound conditions check presence. Repeated changes need no additional history.
    const distinct = new Map(
      hearings.map((fact) => [
        JSON.stringify([
          fact.principalId,
          fact.worldMembershipId,
          fact.personaId,
          fact.is,
          fact.sound,
        ]),
        fact,
      ]),
    );
    return {
      ...act,
      continuation: encodeWorldContinuation({
        ...decodeWorldContinuation(act.continuation),
        games: {
          from,
          starts,
          hearings: [...distinct.values()],
          // A physical condition reads the final state. Retain only the last change per thing.
          ...(residentActs.length && {
            residentActs: [
              ...new Map(
                residentActs.map((fact) => ["thing" in fact ? fact.thing : fact.personaId, fact]),
              ).values(),
            ],
          }),
        },
      }),
    };
  }
  if (
    !events.length &&
    !gameEvidence?.length &&
    !earlier &&
    !tried &&
    request.command.type !== "world.game-deadline"
  )
    return act;
  const live = rowChanges && locked.live;
  if (!live && !after) throw new TypeError("an act's state is unavailable to its games");
  const thing = live ? (id: string) => live.thing(id) : thingsOf(versionOf(after!.state));
  const acted = BigInt(events.at(-1)?.simulationTime ?? tried?.at ?? 0);
  const time = (acted > state.simulationTime ? acted : state.simulationTime) as SimTimeMs;
  const { visitors, arrived, bodies } = visitorsAfter(
    locked,
    events,
    live ? live.visitors : visitorsOf(after!.state),
  );
  const holds = (personaId: string, id: string) => {
    const holder = thing(id)?.heldBy;
    return holder?.kind === "persona" && holder.personaId === personaId;
  };
  const { holdings } = policy;
  const found = live ? live.head : after!.state;
  let dealt: Dealt | undefined;
  const { principalId, worldMembershipId, personaId } = request.command.attribution;
  let earned = 0;
  const body = (who: GamePerson) => bodies.find((one) => samePerson(one, who));
  const sender =
    principalId && worldMembershipId && personaId
      ? personOf({ principalId, worldMembershipId, personaId })
      : undefined;
  const actor = response?.actor ?? sender;
  const { payload, type } = request.command;

  // Resident turns share the sender's command. Bind the credit to the event of this act only.
  const offset = response?.offset ?? 0;
  const trigger = events[offset];
  const sequence = locked.coveredHeadSequence + BigInt(offset + 1);
  const agreement = locked.clockPolicy?.agreement;

  const settled = settleGames(
    policy.games,
    found.games,
    {
      time,
      evidence: [
        ...(gameEvidence ?? []),
        ...jointEvidence(recent, visitors, (id) => thing(id)?.spaceId),
        ...hearings,
      ],
      residentActs,
      ...(agreement &&
        time > from &&
        time <= locked.clockPolicy!.simulationAnchor && {
          agreement: {
            ...personOf(agreement),
            act: "wait",
            eventId: agreement.eventId,
            sequence: agreement.sequence,
          },
        }),
      eventSequence(id) {
        const index = events.findIndex((event) => event.eventId === id);
        return index < 0 ? undefined : (locked.coveredHeadSequence + BigInt(index + 1)).toString();
      },
      ...(found.privateHoldings && { holdings: found.privateHoldings }),
      ...(gameMoves && { moves: gameMoves }),
      inOrder: !response && request.command.type === "world.game-deadline",
      ...(wallTime && (act.clockPolicy ?? locked.clockPolicy)?.running !== false && { wallTime }),
      present: (who) => {
        const visitor = body(who);
        return visitor !== undefined && isPlaced(visitor) && !visitor.steppedOut;
      },
      departed: (who, space) =>
        locked.visitorListeners?.some((one) => samePerson(one, who) && one.spaceId === space) ===
          true &&
        body(who)?.spaceId !== space &&
        !body(who)?.steppedOut,
      earnRound: (length) => {
        earned = length;
      },
      commons: found.commons,
      elements: found.elements,
      thing,
      visitors,
      holds,
      ...(tried && { tried: tried.fact }),
      ...(responseTries?.length && { responseTries: responseTries.map(({ fact }) => fact) }),
      restored: events.some(
        (e) => e.type === "visitor.use" && !!(e.payload as { restoration?: unknown }).restoration,
      ),
      // The hands of the games just started are part of the state their conditions are asked of.
      ...(holdings && {
        dealt: (games: GamesState | undefined) => {
          dealt = dealHands(
            holdings,
            {
              held: found.privateHoldings,
              facts: [],
              randomState: live ? live.randomState : after!.randomState,
            },
            live ? live.visitors : visitorsOf(found),
            games,
            locked.exploreOutcome,
            { locked, events },
          );
          return piecesAsked(holdings, dealt.held);
        },
      }),
    },
    {
      from,
      ...(actor && {
        actor,
        ...((response || isVisitorCommand(type)) && {
          cause: {
            ...(trigger && { event: { id: trigger.eventId, sequence: sequence.toString() } }),
            act: response?.kind ?? visitorActKind(type, payload),
            commandId: request.command.commandId,
          },
        }),
      }),
      ...(!response &&
        arrived !== undefined && {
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

  const added: JournalEventDraft[] = [];
  const add = (
    type: string,
    payload: object,
    policyVersions: Record<string, string> = {},
    source = request,
  ) =>
    added.push(
      followingEvent(source, [...events, ...added], type, payload, {
        simulationTime: time,
        policyVersions,
      }),
    );
  let { revision } = state;
  let injured: WorldState | undefined;
  for (const fact of settled.facts) {
    revision = commonsRevision(revision, fact);
    const causedBy = fact.action === "game-try" && responseTries?.find((one) => one.fact === fact);

    add(
      VISITOR_COMMONS,
      {
        revision: revision.toString(),
        simulationTime: time.toString(),
        fact,
        ...(fact === tried?.fact && tried.miss && { miss: tried.miss }),
      },
      {},
      // A miss has no deed event. It follows the event that handed over the turn.
      causedBy
        ? attributedTo(request, visitorOf(causedBy.fact), causedBy.cause)
        : fact.action === "game-try" && response
          ? attributedTo(
              request,
              visitorOf(response.actor),
              (trigger ?? events[offset - 1]!).eventId,
            )
          : request,
    );
    if (
      fact.action !== "game-ended" ||
      !policy.playerNeeds?.harmSteps?.battles?.some((b) => b.gameId === fact.game)
    )
      continue;
    if (!after || live || criticalHealth === undefined)
      throw new TypeError("A battle needs the full partition and its wellbeing policy.");
    const event = added.at(-1)!;
    const contact = settleHarm(
      injured ?? { ...after.state, simulationTime: time },
      policy,
      { kind: "battle", ending: fact },
      event.eventId,
      criticalHealth,
    );
    if (contact.ok) {
      if (!contact.changes.length) continue;
      injured = contact.state;
    } else if (!response && isVisitorCommand(type)) {
      return { ...refused(contact), visitorDenial: "policy-denied" };
    }
    // A deadline or resident response still ends the game when harm is withheld.
    // Keep the private evidence outside the game fact read by participants.
    const battleHarm = contact.ok
      ? { changes: contact.changes, criticalHealth }
      : { refusal: contact.reason };
    const recorded = { ...(event.payload as object), battleHarm };
    added[added.length - 1] = {
      ...event,
      payload: recorded,
      payloadHash: computePayloadHash(recorded),
    };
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
          wallTime?.(),
        )
      : earned && running?.running && running.time === "play"
        ? playedClockPolicy(
            running,
            (running.simulationAnchor > time ? running.simulationAnchor : time) + BigInt(earned),
          )
        : undefined;
  if (clockPolicy)
    add(
      CLOCK_POLICY_CHANGED,
      {
        reason: games.over !== undefined ? "PauseWorld" : "game-round",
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
  const left = commit
    ? undefined
    : {
        ...after!,
        state: settleSeatNeeds({ ...(injured ?? after!.state), ...header }, settled.facts),
      };
  const next = commit?.state ?? encodePartitionState(left!);
  const ended = settled.facts.some(({ action }) => action === "game-ended");
  const {
    agreement: _agreement,
    reports: _reports,
    skip: _skip,
    shared: _shared,
    ...visibleClock
  } = clockPolicy ?? {};
  const result = act.stableResult as Readonly<Record<string, unknown>>;
  const endings = sender ? settled.facts.flatMap((fact) => gameEndingFor(fact, sender) ?? []) : [];
  const scoreChanges = settled.facts.flatMap((fact) => {
    if (!sender) return [];
    if (fact.action === "game-points" && fact.credit && samePerson(fact, sender)) {
      const { source: _source, ...credit } = fact.credit;
      return [{ gameId: fact.gameId, ...credit, worth: fact.worth }];
    }
    return [];
  });
  // `eventCount` stays the act's own: its receipt never says that a game elsewhere went on or ended.
  return {
    ...act,
    events: all,
    // The world's other places stop with the game too.
    ...((act.dispatches || (clockPolicy && headOf(locked).place)) && {
      dispatches: worldReactionDispatches(request, all),
    }),
    state: next,
    ...(left && { after: left }),
    ...(dealt && { dealt }),
    ...(commit && { rowChanges: commit.rowChanges }),
    ...(clockPolicy && { clockPolicy }),
    stableResult: {
      ...result,
      ...(endings.length && {
        endings: [...(Array.isArray(result.endings) ? result.endings : []), ...endings],
      }),
      ...(scoreChanges.length && {
        scoreChanges: [
          ...(Array.isArray(result.scoreChanges) ? result.scoreChanges : []),
          ...scoreChanges,
        ],
      }),
      revision: next.revision.toString(),
      simulationTime: next.simulationTime.toString(),
      stateHash: next.stateHash,
      // A clock control answers with the policy it leaves.
      ...(clockPolicy && act.clockPolicy && { clockPolicy: encodeCanonicalNode(visibleClock) }),
    },
    projectionDelta: {
      fromRevision: locked.revision.toString(),
      ...(act.projectionDelta as object | null),
      toRevision: next.revision.toString(),
    },
    // Who perceives an ending is worked out over the whole world, from the journal, after the commit.
    ...((ended || tried?.miss) &&
      perception && {
        perceptions:
          live || ended
            ? perception
            : commandPerceptions(
                perception,
                locked.document.state,
                next,
                all,
                request.command.commandId,
              ),
      }),
  };
}
