import {
  applyHoldingFact,
  deckOf,
  type GamePerson,
  type HoldingDeclaration,
  type HoldingFact,
  type PrivateHoldings,
  personOf,
  samePerson,
} from "@clockgrove/domain";
import type { JournalEventDraft } from "../journal.js";
import { departingPlayers } from "./place-message.js";
import type { LockedPartitionState } from "./types.js";

/** A place cannot admit another copy of a piece already held or laid here. */
export function conflictingHands(locked: LockedPartitionState): boolean {
  return (
    locked.carriedHands?.some(({ holding, gameId, pieces, by }) => {
      const deck = deckOf(locked.document.state.privateHoldings, holding, gameId);
      return (
        deck?.table?.some((card) => pieces.includes(card.piece)) ||
        deck?.hands.some((hand) => {
          if (hand.away && locked.arrivedHands?.has(hand.away.departure)) return false;
          return samePerson(hand, by) || hand.pieces.some((piece) => pieces.includes(piece));
        })
      );
    }) ?? false
  );
}

/** Apply crossings before the ordinary deal, including the deal used by game conditions. */
export function crossingHands(
  declared: readonly HoldingDeclaration[],
  before: PrivateHoldings | undefined,
  present: readonly GamePerson[],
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
  const back = events.some((event) => event.type === "place.returned");
  for (const { holding, gameId, hands } of before ?? []) {
    const deck = { holding, ...(gameId && { gameId }) };
    for (const hand of hands) {
      const by = personOf(hand);
      if (hand.away) {
        if (hand.away.crossing !== "keep" && locked.arrivedHands?.has(hand.away.departure)) {
          record({ ...deck, action: "released", by });
        } else if (back || hand.away.crossing === "keep") {
          const player = present.find((person) => person.principalId === by.principalId);
          if (player) record({ ...deck, action: "restored", by, to: personOf(player) });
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
        ...(hand.gameId && { travelling: true }),
        pile: stack.filter((piece) => !hand.pieces.includes(piece)),
      });
    }
  }
  return { held, facts };
}
