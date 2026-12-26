import { decodeOpaqueId, type EventId } from "@clockgrove/contracts";
import {
  applyGameFact,
  applySealedFact,
  borneBy,
  createWorldState,
  type GameFact,
  type GamePerson,
  type OpenGame,
  orderers,
  personaHolder,
  personOf,
  type RoundOutcome,
  type SealedGiven,
  samePerson,
  type VisitorIdentity,
  visitorKey,
  type WorldState,
} from "@clockgrove/domain";
import {
  clashed,
  type roundDue as Due,
  roundDue,
  roundLot,
  settleChoice,
  visitorsOf,
} from "@clockgrove/kernel";
import { JOURNAL_EVENT_REGISTRY } from "../event-registry.js";
import type { JournalEventDraft } from "../journal.js";
import { verifyJournalRequest } from "../journal-verification.js";
import { encodePartitionState } from "../partition-state.js";
import { VISITOR_COMMONS } from "../visitor/events.js";
import { type Acting, actFor, withActs } from "./acting.js";
import { followingEvent, holdingEvent } from "./record.js";
import { orderAct, orderKind } from "./round-orders.js";
import type { WorldCommandAppend } from "./types.js";

const keyOf = (who: GamePerson) => visitorKey(who as VisitorIdentity);
type Round = NonNullable<ReturnType<typeof Due>>;

const written = (value: unknown) =>
  JSON.stringify(value, (_key, held) => (typeof held === "bigint" ? `${held}n` : held));

/** The things that were there before an act and that it changed. */
function changedThings(before: WorldState, after: WorldState): ReadonlySet<string> {
  const left = new Map(after.entities.map((thing) => [String(thing.objectId), thing]));
  return new Set(
    before.entities.flatMap((thing) => {
      const now = left.get(String(thing.objectId));
      return now === thing || written(now) === written(thing) ? [] : [String(thing.objectId)];
    }),
  );
}

const clippedReason = (append: WorldCommandAppend) => {
  const { refusal } = append.stableResult as { readonly refusal?: { readonly reason?: unknown } };
  const { reason } = refusal ?? {};
  return typeof reason === "string" ? reason.slice(0, 500) : "it could not be done then.";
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
  const time = step.after.state.simulationTime;
  let { after } = step;
  const note = (fact: GameFact): EventId => {
    const revision = after.state.revision + 1n;
    const games = applyGameFact(after.state.games, fact, time);
    after = { ...after, state: createWorldState({ ...after.state, games, revision }) };
    const payload = { revision: String(revision), simulationTime: String(time), fact };
    const event = followingEvent(request, events, VISITOR_COMMONS, payload, {
      simulationTime: time,
    });
    events.push(event);
    return event.eventId;
  };

  const settle = (open: OpenGame, { phase, round, by }: Round) => {
    const game = installed.policy.games!.find(({ id }) => id === open.game)!;
    const asked = orderers(game, open, phase);
    const given = asked.flatMap((who) => open.sealed?.filter((one) => samePerson(one, who)) ?? []);
    const outcomes = new Map(asked.map((who) => [keyOf(who), [] as RoundOutcome[]]));
    const tell = (who: SealedGiven | OpenGame["players"][number], outcome: RoundOutcome) =>
      outcomes.get(keyOf(who))?.push(outcome);
    const choice = phase.choose && settleChoice(phase, round, given, roundLot(open, given, 0));
    const first = open.players.find(({ status }) => status === "playing")!;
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
    const attempt = (who: SealedGiven, order: ReturnType<typeof orderAct>) => {
      const visitors = visitorsOf(after.state);
      const body = visitors.body(personOf(who) as VisitorIdentity);
      const roles = locked.visitorRoles?.[keyOf(who)];
      if (!body?.spaceId || body.steppedOut?.mode === "out")
        return { why: "you were not in the world." };
      if (!roles) return { why: "you may no longer act here." };
      const { spaceId } = body;
      if (borneBy(after.state, personaHolder(body.personaId), spaceId))
        return { why: "you were being carried." };
      const done = actFor(acting, after, events.length, {
        body: { ...body, spaceId },
        roles,
        act: order,
        cause,
        settling: true,
      });
      return done.outcome === "committed" && done.after
        ? { done, after: done.after }
        : { why: clippedReason(done) };
    };

    const { most, kinds } = phase.orders ?? { most: 0, kinds: [] };
    for (let at = 0; at < most; at += 1) {
      const claims = given.flatMap((who) => {
        const sealed = who.orders?.[at];
        if (!sealed) return [];
        const order = orderAct(sealed);
        const kind = orderKind(kinds, order.type, order.payload) ?? kinds[0]!;
        return [{ who, order, kind, things: new Set<string>() as ReadonlySet<string> }];
      });
      // Each is tried alone on what the step began with: two that change one thing clash.
      if (claims.length > 1)
        for (const claim of claims) {
          const tried = attempt(claim.who, claim.order);
          if (tried.after) claim.things = changedThings(after.state, tried.after.state);
        }
      const lot = roundLot(open, given, at + 1);
      const lost = clashed(claims, phase.conflicts, ({ who }) => lot.of(who));
      for (const kind of kinds)
        for (const claim of claims) {
          if (claim.kind !== kind) continue;
          if (lost.has(claim)) {
            const why = "another player's order was for the same thing.";
            tell(claim.who, { kind, result: "clashed", why });
            continue;
          }
          const tried = attempt(claim.who, claim.order);
          if (!tried.done) {
            tell(claim.who, { kind, result: "refused", why: tried.why });
            continue;
          }
          acts.push(tried.done);
          after = tried.after;
          // Whoever goes after the player does so for the act, not for the round.
          for (const event of tried.done.events)
            events.push(
              event.type.startsWith("pursuit.")
                ? event
                : { ...event, causationId: decodeOpaqueId(cause, "CausationId") },
            );
          tell(claim.who, { kind, result: "done" });
        }
    }

    const missing = asked.filter((who) => !given.some((one) => samePerson(one, who)));
    for (const who of asked) {
      const mine = outcomes.get(keyOf(who))!;
      const leaves = missing.includes(who) && phase.missing === "leave";
      if (!mine.length) {
        const why = leaves ? "You gave nothing for it, so you left the game." : undefined;
        mine.push({ kind: "orders", result: "none", ...(why && { why }) });
      }
      const told = { ...personOf(who), round, by, outcomes: mine };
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
  return withActs(acting, step, acts, {
    after,
    state: encodePartitionState(after),
    events,
    privateResponses: step.privateResponses ?? [],
  });
}
