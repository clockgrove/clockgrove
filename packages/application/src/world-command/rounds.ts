import { decodeOpaqueId, type EventId } from "@clockgrove/contracts";
import {
  applyGameFact,
  applySealedFact,
  borneBy,
  createWorldState,
  findEntity,
  type GameDeclaration,
  type GameFact,
  type GamePerson,
  type OpenGame,
  personOf,
  type RoundOutcome,
  type SealedGiven,
  samePerson,
  type VisitorIdentity,
  visitorKey,
  type WorldState,
} from "@clockgrove/domain";
import {
  actingHolder,
  afterMoves,
  characterSeat,
  clashed,
  type roundDue as Due,
  type GameMove,
  isPlaced,
  roundDue,
  roundLot,
  settleChoice,
  settleSeatNeeds,
  visitorsOf,
} from "@clockgrove/kernel";
import { JOURNAL_EVENT_REGISTRY } from "../event-registry.js";
import type { JournalEventDraft } from "../journal.js";
import { verifyJournalRequest } from "../journal-verification.js";
import { encodePartitionState } from "../partition-state.js";
import { VISITOR_COMMONS } from "../visitor/events.js";
import { isRecord } from "../visitor/reading.js";
import { refusalRecord } from "../visitor/refusal-record.js";
import { type Acting, actFor, withActs } from "./acting.js";
import { followingEvent, holdingEvent } from "./record.js";
import { residentBody } from "./resident-play.js";
import { orderAct, orderKind } from "./round-orders.js";
import type { WorldCommandAppend } from "./types.js";

const keyOf = (who: GamePerson) => visitorKey(who as VisitorIdentity);
type Round = NonNullable<ReturnType<typeof Due>>;

const written = (value: unknown) =>
  JSON.stringify(value, (_key, held) => (typeof held === "bigint" ? `${held}n` : held));

type Rows = readonly (readonly [id: string, row: unknown])[];
/**
 * What two orders cannot both have, part by part of the state, each row by what names it. A vote or a
 * place in a lift is shared, so neither is here. In a `kept` part, a new row is named by the act that
 * makes it, so only one that was there before can be contested. A lift is contested as it is `begun`.
 */
const CONTESTED: readonly {
  readonly which?: "kept" | "begun";
  readonly rows: (state: WorldState, who: GamePerson) => Rows;
}[] = [
  { which: "kept", rows: ({ entities }) => entities.map((one) => [one.objectId, one]) },
  { rows: ({ fastenings }) => Object.entries(fastenings?.latches ?? {}) },
  {
    // A loose bar reserves both things without moving either entity.
    rows: ({ fastenings }) =>
      (fastenings?.bars ?? []).flatMap((bar) => [
        [bar.objectId, bar] as const,
        [bar.targetId, bar] as const,
      ]),
  },
  { rows: ({ plots = [] }) => plots.map((one) => [one.plotId, one]) },
  { rows: ({ commons }) => (commons?.owners ?? []).map((one) => [one.spaceId, one]) },
  { rows: ({ commons }) => (commons?.rooms ?? []).map((one) => [one.spaceId, one]) },
  { which: "kept", rows: ({ trades = [] }) => trades.map((one) => [one.tradeId, one]) },
  { which: "kept", rows: ({ stalls = [] }) => stalls.map((one) => [one.personaId, one]) },
  { which: "kept", rows: ({ structure = [] }) => structure.map((one) => [one.id, one]) },
  { which: "kept", rows: ({ elements }) => Object.entries(elements?.things ?? {}) },
  { which: "kept", rows: ({ elements }) => (elements?.ties ?? []).map((one) => [one.id, one]) },
  { which: "begun", rows: ({ lifts = [] }) => lifts.map((one) => [one.objectId, true]) },
  {
    // What is done to somebody else's body: everyone's own acts change their own.
    which: "kept",
    rows: ({ visitors = [] }, who) =>
      visitors.flatMap((body) =>
        samePerson(body, who) ? [] : [[keyOf(body), [body.needs, body.knowHow]] as const],
      ),
  },
];

// Only operands supplied by the player may appear in their report. State row keys can
// include private identities and objects the player never saw.
const operands = new Set([
  "objectId",
  "fromObjectId",
  "toObjectId",
  "sourceObjectId",
  "withObjectId",
  "containerId",
  "toolId",
  "materialId",
  "targetId",
  "target",
  "pieceId",
  "pileId",
  "stockId",
  "purseId",
  "goodsId",
  "plantId",
  "plotId",
  "offerId",
  "tradeId",
]);
function namedThings(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(namedThings);
  if (!isRecord(value)) return [];
  return Object.entries(value).flatMap(([key, item]) => {
    if (key === "pieceIds" && Array.isArray(item))
      return item.filter((id): id is string => typeof id === "string" && id.length > 0);
    return operands.has(key) && typeof item === "string" && item ? [item] : namedThings(item);
  });
}

/** What an act of `who` changed that another's order may have been for too. */
function changedThings(before: WorldState, after: WorldState, who: GamePerson) {
  return new Set(
    CONTESTED.flatMap(({ which, rows }, part) => {
      const was = new Map(rows(before, who));
      const is = new Map(rows(after, who));
      const ids = which === "kept" ? [...was.keys()] : [...new Set([...was.keys(), ...is.keys()])];
      return ids
        .filter((id) => which !== "begun" || !was.has(id))
        .filter((id) => was.get(id) !== is.get(id) && written(was.get(id)) !== written(is.get(id)))
        .map((id) => `${part}:${id}`);
    }),
  );
}

/** Who an act took out of the space of a game that players leave by leaving it. */
function departures(
  declared: readonly GameDeclaration[],
  open: readonly OpenGame[],
  before: WorldState,
  after: WorldState,
  inRound: (game: GameDeclaration, gameId: string) => boolean,
): readonly GameMove[] {
  const [was, is] = [before, after].map((state) => {
    const visitors = visitorsOf(state);
    return (who: GamePerson) => {
      if (samePerson(who, characterSeat(who.personaId)))
        return { spaceId: findEntity(state.entities, who.personaId)?.spaceId };
      const body = visitors.body(personOf(who) as VisitorIdentity);
      return { spaceId: body?.spaceId, out: body?.steppedOut !== undefined };
    };
  }) as [Whereabouts, Whereabouts];
  return open.flatMap(({ gameId, game: id, players }) => {
    const game = declared.find((one) => one.id === id);
    if (!game?.turns?.leaveOnExit || !game.space) return [];
    const leaves = inRound(game, gameId) ? ("round" as const) : ("between" as const);
    return players
      .filter(
        (one) =>
          one.status === "playing" &&
          was(one).spaceId === game.space &&
          is(one).spaceId !== game.space &&
          !is(one).out,
      )
      .map((one) => ({
        ...personOf(one),
        gameId,
        kind: "game-give-up",
        duration: 0,
        together: false,
        leaves,
      }));
  });
}
type Whereabouts = (who: GamePerson) => { readonly spaceId?: unknown; readonly out?: boolean };

// Keep the same 500-character excerpt for each private outcome, within MAX_WHY_LENGTH.
const excerpt = (text: string) => text.slice(0, 500);

// A deadline has no visitor receipt. Return only what the sensing player would have received.
function sensed(append: WorldCommandAppend) {
  const { found = [], sounds = [] } = append.stableResult as {
    found?: readonly { name: string }[];
    sounds?: readonly string[];
  };
  return excerpt([...found.map(({ name }) => `You found ${name}.`), ...sounds].join(" "));
}

const clippedReason = (append: WorldCommandAppend) => {
  const { refusal } = append.stableResult as { readonly refusal?: { readonly reason?: unknown } };
  const { reason } = refusal ?? {};
  return typeof reason === "string" ? excerpt(reason) : "it could not be done then.";
};

/**
 * Settles every sealed round that has closed, by the world's own `world.game-deadline` alone: that it
 * closed and what was chosen, then each order as its player's own act, which cites the closing, then
 * what became of everyone's orders, each told to its player alone. The declaration, the state and the
 * orders decide it all, never who sent theirs first. `withGames` then begins the next phase.
 */
export function withRounds(acting: Acting, step: WorldCommandAppend): WorldCommandAppend {
  const { request, locked, installed, wallTime } = acting;
  if (!step.after || !step.state || !wallTime || locked.clockPolicy?.running === false) return step;
  const events: JournalEventDraft[] = [...step.events];
  const acts: WorldCommandAppend[] = [];
  const refusals: object[] = [];
  const time = step.after.state.simulationTime;
  let { after } = step;
  const note = (fact: GameFact): EventId => {
    const revision = after.state.revision + 1n;
    const games = applyGameFact(after.state.games, fact, time);
    after = {
      ...after,
      state: createWorldState(settleSeatNeeds({ ...after.state, games, revision }, [fact])),
    };
    const payload = { revision: String(revision), simulationTime: String(time), fact };
    const event = followingEvent(request, events, VISITOR_COMMONS, payload, {
      simulationTime: time,
    });
    events.push(event);
    return event.eventId;
  };

  const settle = (open: OpenGame, { phase, round, by }: Round) => {
    // Everyone it closed with, in the order they joined, whether or not they still play.
    const asked = open.turn!.seats.map(personOf);
    const plays = (who: GamePerson) =>
      open.players.some((one) => one.status === "playing" && samePerson(one, who));
    const given = asked.flatMap((who) => open.sealed?.filter((one) => samePerson(one, who)) ?? []);
    const outcomes = new Map(asked.map((who) => [keyOf(who), [] as RoundOutcome[]]));
    const tell = (who: GamePerson, outcome: RoundOutcome) =>
      outcomes.get(keyOf(who))?.push(outcome);
    const choice = phase.choose && settleChoice(phase, round, given, roundLot(open, given, 0));
    // The only leader can leave, then the remaining players can quit before settlement.
    const first =
      open.players.find(({ status }) => status === "playing") ?? asked[0] ?? open.players[0]!;
    const cause = note({
      action: "game-closed",
      gameId: open.gameId,
      ...personOf(first),
      round,
      by,
      ...(choice && { chosen: choice.chosen }),
    });
    for (const { who, outcome } of choice?.outcomes ?? []) outcomes.get(keyOf(who))!.push(outcome);

    /** Does one order on the state as it now is, or says why it cannot be done. */
    const attempt = (who: SealedGiven, order: ReturnType<typeof orderAct>, kind: string) => {
      const visitors = visitorsOf(after.state);
      const resident = residentBody(after.state, who);
      const body = resident ?? visitors.body(personOf(who) as VisitorIdentity);
      const roles = resident ? [] : locked.visitorRoles?.[keyOf(who)];
      if (!body?.spaceId || ("steppedOut" in body && body.steppedOut?.mode === "out"))
        return { why: "you were not in the world." };
      if (!roles) return { why: "you may no longer act here." };
      const { spaceId } = body;
      if (borneBy(after.state, actingHolder(body), spaceId))
        return { why: "you were being carried." };
      const done = actFor(acting, after, events.length, {
        body: { ...body, spaceId },
        roles,
        act: order,
        cause,
        settling: { gameId: open.gameId, kind, open: turns },
      });
      if (done.outcome === "committed" && done.after) return { done, after: done.after };
      return { why: clippedReason(done), rejected: done };
    };

    /** The games' turns once every order settled so far has counted in them. */
    const turned = () => {
      const visitors = visitorsOf(after.state);
      return afterMoves(
        installed.policy.games ?? [],
        after.state.games!.open,
        acts.flatMap((act) => act.gameMoves ?? []),
        time,
        (who) => {
          const body = visitors.body(personOf(who) as VisitorIdentity);
          return body !== undefined && isPlaced(body) && !body.steppedOut;
        },
        wallTime,
      );
    };
    let turns = turned();
    /** Whether a game's own closed round is this one, or is still to be settled after it. */
    const inRound = (game: GameDeclaration, gameId: string) =>
      gameId === open.gameId ||
      after.state.games!.open.some(
        (one) => one.gameId === gameId && roundDue(game, one, wallTime()) !== undefined,
      );

    const { most, kinds } = phase.orders ?? { most: 0, kinds: [] };
    for (let at = 0; at < most; at += 1) {
      const claims = given.flatMap((who) => {
        const sealed = who.orders?.[at];
        if (!sealed) return [];
        const order = orderAct(sealed);
        const kind = orderKind(kinds, order.type, order.payload) ?? kinds[0]!;
        const names = new Set(namedThings(order.payload));
        const things = new Set<string>();
        if (phase.orders?.clashOn === "named")
          for (const name of names) things.add(`named:${name}`);
        return [{ who, order, kind, names, things }];
      });
      // Each is tried alone on what the step began with: two that change one thing clash.
      if (claims.length > 1)
        for (const claim of claims) {
          const tried = attempt(claim.who, claim.order, claim.kind);
          if (tried.after)
            for (const thing of changedThings(after.state, tried.after.state, claim.who))
              claim.things.add(thing);
        }
      const lot = roundLot(open, given, at + 1);
      const lost = clashed(claims, phase.conflicts, ({ who }) => lot.of(who));
      for (const kind of kinds)
        for (const claim of claims) {
          if (claim.kind !== kind) continue;
          const shared = [...claim.things].filter((thing) =>
            claims.some((other) => other !== claim && other.things.has(thing)),
          );
          const matched = new Set(shared.map((thing) => thing.slice(thing.indexOf(":") + 1)));
          const named = [...claim.names].filter((name) => matched.has(name));
          const clash =
            shared.length && phase.conflicts !== "all"
              ? { rule: phase.conflicts, things: named.length ? named : [...claim.names] }
              : undefined;
          const report = (result: RoundOutcome["result"], why?: string) =>
            tell(claim.who, { kind, result, ...(clash && { clash }), ...(why && { why }) });
          if (lost.has(claim)) {
            report("clashed");
            continue;
          }
          const tried = attempt(claim.who, claim.order, kind);
          if (!tried.done) {
            if (tried.rejected) {
              const refusal = refusalRecord(tried.rejected, kind);
              if (refusal)
                refusals.push({
                  ...personOf(claim.who),
                  gameId: open.gameId,
                  ...refusal,
                  ...(tried.rejected.projectionDelta as object),
                });
            }
            report("refused", tried.why);
            continue;
          }
          // Whoever it takes out of a game's space has left that game before the act counts in it.
          const gone = departures(
            installed.policy.games ?? [],
            turns,
            after.state,
            tried.after.state,
            inRound,
          );
          const gameMoves = [...gone, ...(tried.done.gameMoves ?? [])];
          acts.push({ ...tried.done, gameMoves });
          after = tried.after;
          if (gameMoves.length) turns = turned();
          // Whoever goes after the player does so for the act, not for the round.
          for (const event of tried.done.events)
            events.push(
              event.type.startsWith("pursuit.")
                ? event
                : { ...event, causationId: decodeOpaqueId(cause, "CausationId") },
            );
          report("done", claim.order.type === "visitor.sense" ? sensed(tried.done) : undefined);
        }
    }

    const submitted = new Set(given.map(keyOf));
    const missing = asked.filter((who) => plays(who) && !submitted.has(keyOf(who)));
    const unasked = open.players.filter(
      (one) => one.status === "playing" && !outcomes.has(keyOf(one)),
    );
    for (const who of [...asked, ...unasked]) {
      const own = outcomes.get(keyOf(who));
      const mine = own ?? [];
      const participation = !own
        ? "unasked"
        : mine.length
          ? "ordered"
          : submitted.has(keyOf(who))
            ? "empty"
            : "missed";
      const leaves = missing.includes(who) && phase.missing === "leave";
      if (!mine.length) {
        const why =
          participation === "unasked"
            ? "You were not asked to order."
            : participation === "empty"
              ? "You gave nothing for it. You chose to submit no orders."
              : leaves
                ? "You missed the deadline and left the game."
                : "You missed the deadline.";
        mine.push({ kind: "orders", result: "none", why });
      }
      const told = { ...personOf(who), round, by, participation, outcomes: mine } as const;
      const fact = { action: "round-told" as const, gameId: open.gameId, told };
      events.push({
        ...holdingEvent(request, events, time, fact),
        causationId: decodeOpaqueId(cause, "CausationId"),
      });
      const games = applySealedFact(after.state.games, fact);
      after = { ...after, state: createWorldState({ ...after.state, games }) };
    }
    if (phase.missing === "leave")
      for (const who of missing)
        note({ action: "game-give-up", gameId: open.gameId, ...personOf(who) });
  };

  for (const { gameId, game: id } of after.state.games?.open ?? []) {
    const open = after.state.games!.open.find((one) => one.gameId === gameId)!;
    const game = installed.policy.games?.find((one) => one.id === id);
    const due = game && roundDue(game, open, wallTime());
    if (due) settle(open, due);
  }
  if (events.length === step.events.length) return step;
  verifyJournalRequest({ ...request, events }, JOURNAL_EVENT_REGISTRY);
  const settled = withActs(acting, step, acts, {
    after,
    state: encodePartitionState(after),
    events,
    privateResponses: step.privateResponses ?? [],
  });
  return refusals.length
    ? { ...settled, projectionDelta: { ...(settled.projectionDelta as object), refusals } }
    : settled;
}
