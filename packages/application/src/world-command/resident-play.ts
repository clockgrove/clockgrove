import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  findEntity,
  type GameCondition,
  type GameDeclaration,
  type GamePerson,
  gamePhase,
  isCharacter,
  MAX_GAME_CONDITIONS,
  type OpenGame,
  samePerson,
  TRY_RESULTS,
  turnRefusal,
  type VisitorIdentity,
  type WorldState,
} from "@clockgrove/domain";
import { canonicalBytes, characterSeat, holdingView, sha256Hex } from "@clockgrove/kernel";
import type { VisitorAct } from "../visitor/act.js";
import { VISITOR_DECISION } from "../visitor/events.js";
import {
  TRIED,
  VISITOR_TRY,
  VISITOR_WRITE,
  VISITOR_WRITTEN,
  validWriting,
} from "../visitor/families.list.js";
import { type VisitorOffer, visitorScene } from "../visitor/offers.js";
import { isRecord } from "../visitor/reading.js";
import { type Acting, actFor, admittedOrder, withActs } from "./acting.js";
import {
  type CharacterChoice,
  type CharacterModel,
  type CharacterReply,
  characterChoices,
} from "./game-character.js";
import type { GameResponse } from "./games.js";
import { followingEvent } from "./record.js";
import { type CharacterMemory, memoryFocus, residentMemory } from "./resident-memory.js";
import { bound, numbers, peopleHere, selectOperands, tableOffers } from "./resident-offers.js";
import { orderKind } from "./round-orders.js";
import type { WorldCommandAppend } from "./types.js";
import { visitorLabels } from "./visitor-labels.js";

type Turns = NonNullable<GameDeclaration["turns"]>;
type Seat = NonNullable<Turns["characters"]>[number];
type Move = NonNullable<Seat["moves"]>[number];
const commons = (kind: string, fields: object): Move => ({
  type: "visitor.commons",
  payload: { schemaVersion: 1, action: { kind, ...fields } },
});

// The seat anchors visitor rules at the character. It never creates a visitor body.
export function residentBody(state: WorldState, who: GamePerson) {
  const identity = characterSeat(who.personaId);
  if (!samePerson(identity, who)) return undefined;
  const entity = findEntity(state.entities, who.personaId);
  if (!isCharacter(entity) || !entity.spaceId) return undefined;
  const { spaceId } = entity;
  return { ...(identity as VisitorIdentity), spaceId };
}

// A named meld is one move. No search over permutations of a hidden deck.
function melds(condition: GameCondition): readonly (readonly string[])[] {
  switch (condition.is) {
    case "move-is":
      return [condition.pieces];
    case "all":
    case "any":
      return condition.of.flatMap(melds);
    case "not":
      return melds(condition.of);
    default:
      return [];
  }
}

/** The warning a move earned, when all it lacks is a yes. */
function confirmationAsked({ stableResult }: WorldCommandAppend) {
  const { refusal } = stableResult as {
    readonly refusal?: { readonly code: string; readonly reason: string; readonly actHash: string };
  };
  return refusal?.code === "confirmation-required" ? refusal : undefined;
}

function onPiece(turns: Turns, move: Move) {
  const { payload } = move;
  const fields = isRecord(payload.action) ? payload.action : payload;
  return Object.values(fields).some(
    (value) => typeof value === "string" && turns.pieces.includes(value),
  );
}

// Speech and sounds are free under playingGame. Allow one before
// resuming the turn so a speech-only fallback cannot stall the table.
const communication = new Set(["visitor.say", "visitor.whisper", "visitor.emote", "visitor.sound"]);

function choicesFor(
  acting: Acting,
  step: WorldCommandAppend,
  game: GameDeclaration,
  open: OpenGame,
  seat: Seat,
  communicated: boolean,
  history: Map<string, Set<string>> | undefined,
) {
  const after = step.after!;
  const { state } = after;
  const { gameId } = open;
  const phase = gamePhase(game, open)!;
  const who = characterSeat(seat.actorId);
  const player = open.players.find((p) => samePerson(p, who) && p.status === "playing");
  if (!player || open.since === undefined) return;
  const sealed = phase.rule === "sealed";
  if (
    sealed
      ? !open.turn?.waits ||
        open.turn.closed ||
        !open.turn.seats.some((s) => samePerson(s, who) && !s.done)
      : turnRefusal(game, open, who, 0)
  )
    return;
  const cause = step.events.at(-1)!.eventId;
  const body = residentBody(state, who);
  if (!body) return;
  // The locked counts precede the initiating act and any earlier seats.
  // Include their journal drafts when checking room for another writing.
  let snapshot = acting;
  if (game.turns?.acts.includes("write")) {
    const written = new Map(acting.locked.marks?.written);
    for (const { type, payload } of step.events) {
      if (type !== VISITOR_WRITTEN || !isRecord(payload) || typeof payload.objectId !== "string")
        continue;
      written.set(payload.objectId, (written.get(payload.objectId) ?? 0) + 1);
    }
    const marks = { written, answering: acting.locked.marks?.answering ?? new Set<string>() };
    snapshot = { ...acting, locked: { ...acting.locked, marks } };
  }
  const attempt = (act: Move, inspect?: (act: VisitorAct) => void) => {
    const run = (warned: Acting, sent: Move) =>
      actFor(warned, after, step.events.length, {
        body,
        roles: [],
        act: sent,
        cause,
        ...(inspect && { inspect }),
      });
    const done = run(snapshot, act);
    const refusal = confirmationAsked(done);
    if (!refusal) return done;
    // Nobody can ask a resident again later, so its choice of a warned move confirms that move.
    const { commandId: confirmCommandId } = snapshot.request.command;
    const locked = { ...snapshot.locked, warningActHash: refusal.actHash };
    const confirmed = run(
      { ...snapshot, locked },
      { ...act, payload: { ...act.payload, confirmCommandId } },
    );
    return { ...confirmed, warning: refusal.reason };
  };
  const round = open.turn?.round;
  const pass = sealed
    ? commons("game-orders", { gameId, round, orders: [] })
    : commons("game-pass", { gameId });
  const hand = holdingView(
    acting.installed.policy.holdings,
    state.privateHoldings?.filter((deck) => deck.gameId === gameId),
    who,
    [],
  );
  const turns = game.turns!;
  const offers = new Map<Move, VisitorOffer>();
  const writings = new Map<Move, { id: string; words: string }>();
  // An authored move has no words of its own until the scene offers the same one.
  const candidates: { move: Move; kind: string; says?: string }[] = [];
  const add = (move: Move, says?: string) => {
    const kind =
      move.type === VISITOR_TRY && typeof move.payload.type === "string"
        ? orderKind(turns.acts, move.payload.type, move.payload.action)
        : orderKind(turns.acts, move.type, move.payload);
    if (kind === "game-agree" && player.agrees) return;
    // An authored move can name a particular card, but cannot probe a hidden hand by ordering it.
    if (isRecord(move.payload.action)) {
      const { pieceId, pieceIds, recipient } = move.payload.action;
      if (
        isRecord(recipient) &&
        recipient.kind === "character" &&
        recipient.objectId === body.personaId
      )
        return;
      const named = Array.isArray(pieceIds) ? pieceIds : pieceId ? [pieceId] : [];
      if (named.some((id) => !hand?.pieces.some((piece) => piece.id === id))) return;
    }
    if (kind && kind !== "game-pass")
      candidates.push({ move, kind, ...(says !== undefined && { says }) });
  };
  const submissions: typeof candidates = [];
  for (const { type, payload } of seat.moves ?? []) {
    if (type === VISITOR_WRITE) continue; // Only a freshly held writing can be placed.
    const action = payload.action;
    const move = { type, payload: { schemaVersion: 1, ...payload } as Record<string, unknown> };
    if (type === VISITOR_TRY) move.payload.gameId = gameId;
    if (type === "visitor.commons" && isRecord(action)) {
      const { kind } = action;
      if (kind === "game-orders" || kind === "game-choose") {
        if (
          sealed &&
          !(kind === "game-orders" && Array.isArray(action.orders) && !action.orders.length)
        )
          submissions.push({
            move: commons(kind, { ...action, gameId, round }),
            kind,
            says:
              kind === "game-choose"
                ? String(action.option)
                : "Give declared orders " + (submissions.length + 1),
          });
        continue;
      }
      if (kind === "lay" || kind === "draw-card" || "gameId" in action)
        move.payload.action = { ...action, gameId };
    }
    add(move);
  }
  const visitors = state.visitors ?? [];
  // The menu keeps players' ids until it is sent or recorded, so that each text is masked once.
  const { mask } = visitorLabels(visitors);
  let people: ReturnType<typeof peopleHere> = [];
  let seen: unknown;
  const phrases = new Set([game.name, game.about]);
  const passed = attempt(pass, (act) => {
    people = peopleHere(act);
    const scene = visitorScene(act, "", { people, residents: [], passed: [] });
    if (!scene) return;
    seen = scene.things.map(({ name, description }) => ({ name, description }));
    for (const thing of scene.things) phrases.add(thing.name);
    for (const listed of tableOffers(scene)) {
      if (communicated && communication.has(listed.type)) continue;
      if (!orderKind(turns.acts, listed.type, listed.payload)) continue;
      if (listed.act.kind.startsWith("game-") && listed.act.gameId !== gameId) continue;
      // Public pack text can be spoken or held apart. Never copy a
      // visitor's triggering sentence into another person's act.
      const wordsToTry =
        listed.whole || listed.type === VISITOR_WRITE
          ? [game.name, game.about]
          : Object.values(listed.asks ?? {}).some((ask) => ask.kind === "words")
            ? phrases
            : [game.name];
      for (const words of wordsToTry) {
        if (!words) continue;
        for (const offer of bound(listed, words)) {
          let move: Move = { type: offer.type, payload: offer.payload };
          let says = offer.says;
          if (offer.writes) {
            const writing = words.slice(offer.writes.from, offer.writes.to);
            if (!validWriting(writing)) continue;
            const source = words === game.name ? "game title" : "game description";
            const id = sha256Hex(canonicalBytes([cause, body.personaId, offer.payload, source]));
            move = { type: offer.type, payload: { ...offer.payload, writing: id } };
            writings.set(move, { id, words: writing });
            says += " (" + source + ")";
          }
          if (listed.asks) offers.set(move, listed);
          add(move, says);
        }
      }
    }
  });
  if (!player.agrees) add(commons("game-agree", { gameId }), "Agree to end this game");
  if (!sealed && game.tests?.length && !game.score?.ranks?.length) {
    for (const { move, kind, says } of [...candidates]) {
      const { type, payload } = move;
      if (!TRIED.has(type)) continue;
      const { schemaVersion: _, ...action } = payload;
      for (const result of TRY_RESULTS)
        candidates.push({
          kind,
          ...(says !== undefined && { says: `Try ${says} (${result})` }),
          move: {
            type: VISITOR_TRY,
            payload: { schemaVersion: 1, gameId, result, type, action },
          },
        });
    }
  }
  for (const { id: pieceId, name } of hand?.pieces ?? []) {
    add(commons("play", { pieceId }), "Play " + name);
    for (const { id: personId, name: person } of people)
      for (const kind of ["pass", "show"])
        add(commons(kind, { pieceId, personId }), kind + " " + name + " to " + person);
  }
  for (const { holdingId, piles } of hand?.tables ?? [])
    for (const { id: pileId } of piles) {
      const target = { gameId, holdingId, pileId };
      add(commons("draw-card", target), "Draw from " + pileId);
      if (pileId === "draw") continue;
      for (const rule of game.actRules ?? []) {
        if (rule.act !== "lay" || (rule.pile && rule.pile !== pileId)) continue;
        for (const pieceIds of melds(rule.when)) {
          const own = pieceIds.map((id) => hand?.pieces.find((piece) => piece.id === id));
          if (own.every(Boolean))
            add(
              commons("lay", { ...target, pieceIds }),
              "Lay " + own.map((piece) => piece!.name).join(", ") + " on " + pileId,
            );
        }
      }
      for (const piece of hand?.pieces ?? [])
        add(
          commons("lay", { ...target, pieceIds: [piece.id] }),
          "Lay " + piece.name + " on " + pileId,
        );
    }
  if (sealed) {
    if (phase.orders?.kinds.includes("wait"))
      add({ type: "visitor.wait", payload: { schemaVersion: 1 } }, "Wait a step");
    const ordinary = candidates.splice(0);
    candidates.push(...submissions);
    ordinary.sort((a, b) => Number(onPiece(turns, b.move)) - Number(onPiece(turns, a.move)));
    if (phase.choose) {
      const options =
        phase.choose.by === "bid"
          ? numbers(phase.choose.most, 0).map((n) => ({ id: String(n), name: String(n) }))
          : phase.choose.options;
      for (const { id: option, name } of options)
        candidates.push({
          move: commons("game-choose", { gameId, round, option }),
          kind: "game-choose",
          says: name,
        });
    } else
      for (const { kind, move, says } of ordinary)
        if (phase.orders?.kinds.includes(kind))
          candidates.push({
            move: commons("game-orders", { gameId, round, orders: [move] }),
            kind,
            ...(says !== undefined && { says }),
          });
  }
  // Keep descriptions, never a world's worth of changed state per option.
  const legal = new Map<string, { move: Move; kind: string; says: string }>();

  // Stable across revalidation even if an earlier resident changed the other options.
  const labelled = candidates.map(
    (one) => [sha256Hex(canonicalBytes(one.move)).slice(0, 32), one] as const,
  );
  const worded = new Map<string, string>();
  for (const [label, { says }] of labelled)
    if (says !== undefined && !worded.has(label)) worded.set(label, says);
  // Draws can repeat with a different hand, and different rooms can share an exit name.
  let used: Set<string> | undefined;
  if (history) {
    const view = sha256Hex(new TextEncoder().encode(JSON.stringify([body.spaceId, hand, seen])));
    used = history.get(view) ?? new Set<string>();
    history.set(view, used);
  }
  const checked = new Set<string>();
  for (const [hash, { move, kind }] of labelled) {
    if (communicated && communication.has(move.type)) continue;
    const label = "act_" + hash;
    if (used?.has(label) || checked.has(label)) continue;
    checked.add(label);
    let admitted;
    try {
      admitted = admittedOrder(move, acting.installed, body.personaId);
    } catch {
      continue;
    }
    if (!admitted) continue;
    const done = attempt(move);
    if (
      done.outcome === "committed" &&
      done.after &&
      (sealed || communication.has(move.type) || done.gameMoves?.some((m) => m.gameId === gameId))
    ) {
      const says = worded.get(hash) ?? JSON.stringify(move.payload);
      legal.set(label, {
        move,
        kind,
        says: "warning" in done ? `${says} ${done.warning}` : says,
      });
    }
  }
  if (!legal.size && passed.outcome === "committed" && passed.after)
    legal.set("game-pass", { move: pass, kind: "game-pass", says: "Pass this turn" });
  const entries = [...legal];
  const preferences = typeof seat.fallback === "string" ? [seat.fallback] : seat.fallback;
  const preferred = preferences
    .filter((kind) => kind !== "game-pass")
    .map((kind) => entries.find(([, one]) => one.kind === kind))
    .find(Boolean);
  const options = Object.fromEntries(
    entries
      .filter(([, one]) => !seat.model?.options || seat.model.options.includes(one.kind))
      .map(([label, one]) => [label, one.says]),
  );
  const context = {
    game: game.name,
    about: game.about,
    phase: phase.id,
    side: player.sideId,
    hand,
    seen,
  };
  // All operand questions share this menu's snapshot.
  let recalled: ReturnType<typeof residentMemory> | undefined;
  const memory = (stored?: CharacterMemory) =>
    (recalled ??= residentMemory(acting, step, seat.actorId, stored));
  return {
    options,
    used,
    context,
    visitors,
    mask,
    memory,
    legal,
    attempt,
    offers,
    writings,
    phrases: [...phrases],
    fallback: (preferred ?? entries[0])?.[0],
  };
}

export function playResidents(
  acting: Acting,
  step: WorldCommandAppend,
  settle: (step: WorldCommandAppend, response: GameResponse) => WorldCommandAppend,
  model: CharacterModel | undefined,
) {
  const { request, locked } = acting;
  return characterChoices(
    residentTurns(acting, step, settle),
    request.command.commandId,
    String(locked.revision),
    model,
    locked.characterAnswers,
    () => {
      const actors = new Set<string>();
      for (const open of step.after?.state.games?.open ?? []) {
        const game = acting.installed.policy.games?.find((g) => g.id === open.game);
        for (const seat of game?.turns?.characters ?? [])
          if (
            seat.model &&
            acting.perception?.policy.actors.includes(seat.actorId) &&
            open.players.some(
              (player) =>
                player.status === "playing" && samePerson(player, characterSeat(seat.actorId)),
            )
          )
            actors.add(seat.actorId);
      }
      return [...actors];
    },
    (actorId) => memoryFocus(acting, step, actorId),
  );
}

function* residentTurns(
  acting: Acting,
  step: WorldCommandAppend,
  settle: (step: WorldCommandAppend, response: GameResponse) => WorldCommandAppend,
): Generator<CharacterChoice, WorldCommandAppend, CharacterReply> {
  const { installed } = acting;
  let current = step;
  const decided: object[] = [];
  for (const start of step.after?.state.games?.open ?? []) {
    const game = installed.policy.games?.find((g) => g.id === start.game);
    const seats = game?.turns?.characters;
    if (!game || !seats) continue;
    // The last seat may open a phase whose first player is another resident.
    // Each phase gets at most one visit, even when the declaration cycles.
    const visited = new Set<string>();
    for (;;) {
      const active = current.after?.state.games?.open.find((one) => one.gameId === start.gameId);
      const phase = active && gamePhase(game, active);
      if (!active || !phase || visited.has(phase.id)) break;
      visited.add(phase.id);
      if ((phase.rule === "together" || phase.rule === "free") && !active.turn?.seats.length) break;
      const remaining = new Set(seats);
      while (remaining.size) {
        const open = current.after?.state.games?.open.find((g) => g.gameId === start.gameId);
        if (!open || gamePhase(game, open) !== phase) break;
        const seat = [...remaining].find(
          (s) => phase.rule !== "ordered" || !turnRefusal(game, open, characterSeat(s.actorId), 0),
        );
        if (!seat) break;
        remaining.delete(seat);
        let communicated = false;
        // Repeating a move advances a count, but can cycle forever before a named end.
        const history =
          phase.rule === "ordered" && "act" in phase.end
            ? new Map<string, Set<string>>()
            : undefined;
        // Bound chains even for free phases whose acts can create new operands.
        for (let n = 0; n < MAX_GAME_CONDITIONS; n++) {
          const now = current.after?.state.games?.open.find((g) => g.gameId === start.gameId);
          if (!now || gamePhase(game, now) !== phase) break;
          const menu = choicesFor(acting, current, game, now, seat, communicated, history);
          if (!menu?.fallback) break;
          const explore = acting.locked.exploreOutcome;
          const replies = Object.keys(menu.options).filter((key) => key !== menu.fallback);
          const asked = {
            seat,
            gameId: now.gameId,
            phase: phase.id,
            index: n,
            visitors: menu.visitors,
            memory: menu.memory,
          };
          const reply =
            seat.model && !explore && Object.keys(menu.options).length
              ? yield { ...asked, state: menu.context, options: menu.options }
              : undefined;
          const picked =
            seat.model && explore
              ? replies[explore("resident", replies.length + 1) - 1]
              : reply?.action;
          const label = picked && Object.hasOwn(menu.options, picked) ? picked : menu.fallback;
          const { move, kind, says } = menu.legal.get(label)!;
          const details: { offered: string[]; choice?: string; modelStatus: string }[] = [];
          menu.used?.add(label);
          let done = menu.attempt(move);
          const order = move.payload.action;
          const inner =
            isRecord(order) && order.kind === "game-orders" && Array.isArray(order.orders)
              ? (order.orders[0] as Move | undefined)
              : undefined;
          const original = inner ?? move;
          const offered = menu.offers.get(original);
          if (offered && seat.model && picked === label) {
            const fields = selectOperands(offered, original.payload, menu.phrases);
            let next = fields.next();
            let field = 0;
            while (!next.done) {
              const options = next.value;
              if (explore) {
                const keys = Object.keys(options);
                next = fields.next(keys[explore("resident", keys.length)]);
                continue;
              }
              const { action, modelStatus } = yield {
                ...asked,
                operand: label + "_" + field++,
                state: { ...menu.context, act: offered.says },
                options,
              };
              const words = menu.mask(options);
              const choice = action === undefined ? undefined : words[action];
              details.push({
                offered: Object.values(words),
                ...(choice !== undefined && { choice }),
                modelStatus,
              });
              next = fields.next(action);
            }
            if (next.value !== original.payload) {
              const chosen = { ...original, payload: next.value };
              const result = menu.attempt(
                inner ? commons("game-orders", { ...(order as object), orders: [chosen] }) : chosen,
              );
              if (
                result.outcome === "committed" &&
                result.after &&
                (inner || result.gameMoves?.some((m) => m.gameId === now.gameId))
              )
                done = result;
              // The act goes ahead without the answers that would have made it illegal.
              else
                for (const detail of details)
                  if (detail.modelStatus === "picked") detail.modelStatus = "invalid";
            }
          }
          decided.push({
            actorId: seat.actorId,
            game: game.id,
            gameId: now.gameId,
            phase: phase.id,
            offered: menu.mask(
              reply ? Object.values(menu.options) : [...menu.legal.values()].map((one) => one.says),
            ),
            choice: menu.mask(says),
            modelStatus: !reply
              ? "rule"
              : reply.modelStatus === "picked" && picked !== label
                ? "invalid"
                : reply.modelStatus,
            ...(details.length && { details }),
          });
          communicated ||= communication.has(move.type);
          const writing = menu.writings.get(move);
          if (writing) {
            // The media trigger matches the transaction principal. The
            // attribution envelope still identifies the seat that wrote it.
            done = {
              ...done,
              events: done.events.map((event) =>
                event.type === VISITOR_WRITTEN
                  ? { ...event, principalId: acting.request.authorization.principalId }
                  : event,
              ),
            };
            current = {
              ...current,
              residentWritings: [...(current.residentWritings ?? []), writing],
            };
          }
          current = settle(
            withActs(acting, done.tried ? { ...current, tried: done.tried } : current, [done], {
              after: done.after!,
              state: done.state!,
              events: [
                ...current.events,
                ...done.events.map((event) =>
                  event.type.startsWith("pursuit.")
                    ? event
                    : {
                        ...event,
                        causationId: decodeOpaqueId(current.events.at(-1)!.eventId, "CausationId"),
                      },
                ),
              ],
              privateResponses: [
                ...(current.privateResponses ?? []),
                ...done.events.map((event) => event.eventId),
              ],
            }),
            { actor: characterSeat(seat.actorId), kind, offset: current.events.length },
          );
          if (phase.rule === "sealed" || label === "game-pass") break;
          if (communication.has(move.type)) continue;
          const next = current.after?.state.games?.open.find((g) => g.gameId === start.gameId);
          if (!next?.turn?.seats.some((s) => samePerson(s, characterSeat(seat.actorId)) && !s.done))
            break;
        }
      }
    }
  }
  if (!decided.length) return current;
  // Private evidence goes last, so no act is caused by it.
  const events = [...current.events];
  for (const payload of decided)
    events.push(
      followingEvent(acting.request, events, VISITOR_DECISION, payload, {
        simulationTime: current.after!.state.simulationTime,
        privacyClass: "operator_evidence",
      }),
    );
  return {
    ...current,
    events,
    privateResponses: [
      ...(current.privateResponses ?? []),
      ...events.slice(current.events.length).map((event) => event.eventId),
    ],
  };
}
