import {
  applyHoldingFact,
  deckOf,
  type GamePerson,
  type GamesState,
  type HoldingDeclaration,
  type HoldingFact,
  MAX_HELD_DECKS,
  type PrivateHoldings,
  personOf,
  samePerson,
} from "@clockgrove/domain";
import { decodeCanonicalNode } from "../canonical-node.js";
import type { JournalEventDraft } from "../journal.js";
import { departingPlayers } from "./place-message.js";
import type { LockedPartitionState } from "./types.js";

/** Refuse the whole party before a conflicting hand or a full place can strand it. */
export function conflictingHands(
  locked: LockedPartitionState,
  declared: readonly HoldingDeclaration[] | undefined,
): boolean {
  const held = locked.document.state.privateHoldings;
  const added = new Set<string>();
  for (const { holding, gameId, pieces, by } of locked.carriedHands ?? []) {
    if (declared?.find((one) => one.id === holding)?.crossing !== "carry") return true;
    const deck = deckOf(held, holding, gameId);
    if (!deck) {
      added.add(JSON.stringify([holding, gameId]));
      continue;
    }
    if (deck.table?.some((card) => pieces.includes(card.piece))) return true;
    for (const hand of deck.hands) {
      if (hand.away && locked.arrivedHands?.has(hand.away.departure)) continue;
      if (samePerson(hand, by) || hand.pieces.some((piece) => pieces.includes(piece))) return true;
    }
  }
  return (held?.length ?? 0) + added.size > MAX_HELD_DECKS;
}

/** Apply crossings before the ordinary deal, including the deal used by game conditions. */
export function crossingHands(
  declared: readonly HoldingDeclaration[],
  before: PrivateHoldings | undefined,
  present: readonly GamePerson[],
  games: GamesState | undefined,
  locked: LockedPartitionState,
  events: readonly JournalEventDraft[],
  shuffle: (stream: string, pieces: readonly string[]) => readonly string[],
) {
  let held = before;
  const facts: HoldingFact[] = [];
  const record = (fact: HoldingFact) => {
    held = applyHoldingFact(held, fact);
    facts.push(fact);
  };
  const leaving = events.find((event) => event.type === "place.departed");
  const cargo = leaving && departingPlayers(leaving)?.cargo;
  const party = cargo?.visitor
    ? [cargo.visitor, ...(cargo.companions ?? []).map((one) => one.body)]
    : [];
  const back = events.find((event) => event.type === "place.returned");
  const returned =
    back &&
    (
      decodeCanonicalNode((back.payload as { kernelEvent: unknown }).kernelEvent) as {
        payload: { departureEventId: string };
      }
    ).payload.departureEventId;
  // Carried hands and compensation can arrive without a local seat.
  const beyondTable = (gameId: string | undefined, who: GamePerson) =>
    gameId &&
    !games?.open.some(
      (game) =>
        game.gameId === gameId &&
        game.players.some((player) => player.status === "playing" && samePerson(player, who)),
    )
      ? { travelling: true as const }
      : {};
  for (const { holding, gameId, hands } of before ?? []) {
    const deck = { holding, ...(gameId && { gameId }) };
    for (const hand of hands) {
      const by = personOf(hand);
      if (hand.away) {
        const confirmed = locked.arrivedHands?.has(hand.away.departure);
        if (
          confirmed &&
          (hand.away.crossing !== "keep" || locked.departedHolders?.has(by.principalId))
        ) {
          record({ ...deck, action: "released", by });
        } else if (returned === hand.away.departure || hand.away.crossing === "keep") {
          const player = present.find((person) => person.principalId === by.principalId);
          if (player)
            record({
              ...deck,
              action: "restored",
              by,
              to: personOf(player),
              ...(returned === hand.away.departure && beyondTable(gameId, player)),
            });
        }
      } else if (leaving && party.some((one) => samePerson(one, hand))) {
        const crossing = declared.find((one) => one.id === holding)?.crossing ?? "return";
        record({ ...deck, action: "reserved", by, away: { departure: leaving.eventId, crossing } });
      }
    }
  }
  if (events.some((event) => event.type === "place.arrived")) {
    for (const hand of locked.carriedHands ?? []) {
      const declaration = declared.find((one) => one.id === hand.holding);
      if (declaration?.crossing !== "carry")
        throw new TypeError("a carried hand needs its declaration");
      const stack =
        deckOf(held, hand.holding, hand.gameId)?.pile ??
        shuffle(
          declaration.stream,
          declaration.pieces.map((piece) => piece.id),
        );
      record({
        ...hand,
        action: "dealt",
        ...beyondTable(hand.gameId, hand.by),
        pile: stack.filter((piece) => !hand.pieces.includes(piece)),
      });
    }
  }
  return { held, facts };
}
