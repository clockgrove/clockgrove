# Sealed rounds

A game [phase](game-turns.md) with `rule: "sealed"` takes everyone's orders in secret and settles them
together. This page covers what a pack declares, how a round closes and settles, and who learns what.

Code: `src/game-options/sealed.ts` (rules, state and acts), `packages/kernel/src/visitor/sealed-rounds.ts`
(when it closes, lots and choices), `packages/application/src/world-command/rounds.ts` (the settlement).

[word-budget]: # (55)

## Declaring one

```json
{
  "id": "orders", "rule": "sealed", "from": "everyone",
  "orders": { "most": 3, "kinds": ["take", "move"] },
  "conflicts": "none", "missing": "hold", "lengthMs": 600000,
  "deadlineMs": 259200000, "remindMs": 172800000, "advance": false
}
```

- `from`: `everyone` (default), or `leader`, whoever has played longest on each side.
- `orders`: at most `most` (up to 8) a player, of these `kinds` of the game's `acts`, in the order they
  settle. Only declared acts are allowed. A player's orders must
  fit in `lengthMs`. Set `orders.clashOn` to `"named"` to also clash on a shared thing named in a step
  (including tools, targets, pieces and offers), even when neither order would change it.
  Use `say` and `whisper` with ordinary visitor speech payloads, and `listen` and `touch` with
  `visitor.sense`. A `wait` order (`visitor.wait` with `{}`) spends one step. The phase controls time.
  A whisper needs its recipient present when the order runs.
- Or `choose`: `{by: "vote" | "pick", options: [{id, name}]}`, each name at most 448 characters, or
  `{by: "bid", most}`.
- `conflicts`: who has their way when two cannot: `none`, the `first` to have joined (of tied votes, the
  one whose first voter joined first), a `lot`, or, for picks, `all`.
- `missing`: whoever gave nothing keeps their seat (`hold`, the default) or gives the game up (`leave`).
- `deadlineMs`, wall time from opening. `remindMs` after opening, whoever still owes orders is reminded once.

[word-budget]: # (147)

## Giving orders

`game-orders {gameId, round, orders}`, `game-choose {gameId, round, option}` and
`game-withdraw {gameId, round}` are actions of `visitor.commons`. Each order is a visitor command,
`{type, payload}`. Giving again replaces what was given. An empty list says its player is done. Orders for a
round that has closed are refused `round-closed`, with what became of the player's own.

Submissions, replacements, withdrawals and early closure leave the physical revision and scene
cursors unchanged. They do not consume the replay window of a visitor subscription.

Only those asked at opening may order. New players and replacement leaders wait until the next round.
The round closes when all remaining seats have submitted or the deadline arrives. Absence changes
neither. Leaving withdraws orders until close. Closed rounds settle before the game can end. A paused world settles
nothing until it resumes. The first visitor read, order, choice or withdrawal wakes overdue rounds, including their reminders,
in deadline order. If more than one request’s catch-up budget is due, the runtime returns
`world_catching_up` while the alarm or next request continues. Settlement uses the scheduled time
even when the alarm is late.
A waiting round writes nothing, and its world
[does not expire](../../../docs/protocols/kept-worlds.md#expiry).

[word-budget]: # (125)

## Settling

The world's own `world.game-deadline` command settles a closed round in one commit. First everyone's first
order, then everyone's second. Within one of these steps, kinds go in their declared order, and players in
the order they joined. Each order is tried alone on the state the step began with: two that change
one thing, lock, place, offer or another's body conflict. Those that remain are done as their players' own acts, under every rule an act obeys
(the game's `actRules`, under the kind its phase gives the order, and other games' turns, which each order moves on for the next), and one that no longer can be done is refused.
An order that takes a player out of the `space` of a game with `leaveOnExit` ends their part in it before the next order; what they did there before still counts. All whom its own closed round takes out have left before it can end. When orders arrived never counts. A lot is a hash of the
game, round, step and everything given, so the same orders on the same state settle alike.

A tied vote, equal highest bids or the same pick are conflicts too. What was chosen is kept for the
[condition](../../world-pack-sdk/docs/visitor-policy/games.md) `chosen`.

[word-budget]: # (153)

## Who learns what

Until settlement, players see the seat count (`of`) and announced deadline, but only their own
status (`asked`, `done`) and latest orders (`yours`, marked `private: true`). Replacing or withdrawing
orders leaves no earlier copy in player views. The journal keeps private `visitor.holding` facts for replay.

Afterwards players perceive that the round closed and what was chosen, and whatever their characters
could perceive of the acts. Everyone playing gets a private report alongside those perceptions.
Its `lastRound.participation` distinguishes orders or a choice (`ordered`), an explicit pass (`empty`),
a missed deadline (`missed`) and having no seat (`unasked`). Only the player sees their own outcomes.
For a clash, each side sees the rule and its own matching operands, even if it won. For an indirect
clash it sees its own targets. Each of these cites the closing as its cause. An opening or a reminder is an entry of category `turn` in the
account of whoever owes orders, marked private and told even while they are stepped out, and [news](../../../docs/protocols/world-news.md) of kind `turn`.

An account entry clips a long result. The game's view (`shared_games`) tells `chosen` and `lastRound` whole,
also once the game has ended.

[word-budget]: # (148)
