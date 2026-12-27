# Private holdings

A private holding is a piece that one [player](../../../docs/world-and-play.md#player) and the rules
know and nobody else can look at: a card in a hand, a role, a sealed bid. A pack declares
the pieces and how they are dealt: [visitor policy](../../world-pack-sdk/docs/visitors.md#holdings).

Code: `src/private-holdings.ts` (state and facts), `packages/kernel/src/visitor/families/holding.ts`
(rules and the view), `packages/application/src/world-command/holdings.ts` (dealing after an act).

[word-budget]: # (59)

## State and events

`WorldState.privateHoldings` is absent until something is dealt. It lists the decks in use. A deck has
the `holding` it was dealt from, the `gameId` when a game deals it, its `pile` in the order it will be
dealt, and its `hands`. Each hand names one person, as a [game's player](games.md#state-and-events) is
named, their `pieces`, and `for: "holder"`, the mark that it is theirs alone.

Each change is a `visitor.holding` event under the `operator_evidence` privacy category, so guest reads
of the journal never select it. `applyHoldingFact` replays it without the pack. Its actions are `dealt`, `shown`, `passed`,
`played`, `returned` and `cleared`. A visitor's own act also leaves a public `visitor.commons` fact,
`show`, `pass` or `play`, which names a piece only when it was played.

[word-budget]: # (127)

## Dealing

Hands are settled after every committed act, in the same commit:

- A holding with no `game` is dealt to each visitor on joining the world. One with a `game` is dealt to
  that game's players, afresh for each game.
- The pieces are shuffled once per deck, from the pack's named random stream. The same seed and acts
  deal the same hands.
- Whoever leaves, or stops playing, has their hand put under the pile; whoever only steps out keeps
  it. A deck nobody holds a hand of is put away, and the next is shuffled again.
- When the pile runs short, a hand has fewer pieces, or none.

[word-budget]: # (107)

## Acts

`visitor.commons` takes `show {pieceId, personId}`, `pass {pieceId, personId}` and `play {pieceId}`.

- A piece shown is named to the one it is shown to. A piece passed is theirs from then on.
- The others there learn that something hidden was shown or passed, and to whom.
- A piece played leaves the hand and is named to everyone who perceives it. Characters there may
  remember it. They notice nothing of a piece shown or passed.
- Only the named act moves a piece. A player's own words never do, so no hand is offered to the model
  that reads them.

Refusals: `not-held`, in the same words whether another holds the piece or there is none; `absent`,
when the other is not in the same place; and `not-playing`, when they have no hand of that deck.

[word-budget]: # (138)

## Who may read it

A holder's look lists their own pieces, each with `private: true`. Under `others` it says how many
pieces each visitor beside them holds, if the pack declares `outside: "count"`, also to a visitor with no hand.

The world's owner reads every hand and pile with
[`ReadHoldings`](../../../docs/protocols/runtime-world-commands.md#private-holdings), and the journal
says when they did. A pack that names a piece in a game's condition lets the players see what follows
from it, such as points, and the ending's own words, which are the pack author's to choose. The condition
itself is shown to them without the piece.

[word-budget]: # (101)

## Table play

A game deck with declared piles uses `lay` instead of `play`. An active player sends
`{kind: "lay", gameId, holdingId, pileId, pieceIds}` with distinct pieces from one hand,
top first. The whole batch goes on top or none moves. Use `{kind: "draw-card", gameId,
holdingId, pileId}` to take the top piece, including from the shuffled `draw` pile.

The private facts `laid` and `drew` replay without the declaration. Each card in
`HeldDeck.table` records its pile, face and player. Read each pile in array order.
Players see counts and face-up cards in `holding.tables`. Empty hands still play.
Returning a hand leaves the table in place until the deck clears.

[word-budget]: # (115)

## Between places

In a divided world the private deal caption and the holder's look explain what happens on crossing.
Departure locks each hand with a private `reserved` fact. A refusal restores it unchanged.
On success, `keep` waits here until the player returns. At the next deal here, `return`
(the default) goes back under the pile and `carry` leaves this deck. An empty deck clears
as usual. The facts are `restored` and `released`.

Each place deals its own decks. The destination reads carried pieces from the origin's
reservation and deals those exact pieces under the arriving membership before ordinary
dealing. A piece already held or laid here turns the party back. Public place events
carry no hand. A kept or carried hand can outlast its game. It gives no seat at a table.

[word-budget]: # (110)
