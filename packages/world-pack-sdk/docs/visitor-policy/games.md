# Games

For a play or either clock, shared guests, a living-only policy or a policy with `games`, declare wins in
`games[].endings` and points in `games[].score.points`. A win or points supplied only
in `game` fail validation. The author command `pack validate` checks this even on
packs without a declared living mode (`requireLivingObjectives`). Set [fire and harm](objects.md#fire-and-harm) on the visitor policy.

An optional `games` list declares up to 16 [games](../../../domain/docs/games.md). Omit it and the world has none.

- `id`, `name` and `about` say what it is.
- `players` is `{min, max, roles?, guests?}`, at most 16. Any one listed role qualifies.
  Leave out `roles` to admit anyone.
  By default a guest must qualify. Town and private guests have both `world-member` and `world-guest`.
  For signed-in members use `"guests": false, "roles": ["world-member"]`. This excludes guests
  even though they share that role. For owner-assigned roles list those instead. With `guests: false`,
  roles are required and cannot include `world-guest`.
- `start` is `{on: "world"}`, `{on: "players"}` or `{on: "event", type, thing?}`, a journaled event type and
  a listed entity its payload must refer to; an event that refers to none, such as `weather.changed`, takes
  no `thing`. An event cannot be limited by `roles`.
- `atOnce` is how many may run at the same time, 1 to 8, by default 1. One that starts with the world runs once.
- `space` is where it is played: an event takes in the visitors there, and an ending is heard there.
- `turns` controls play with `acts`, `pieces`, `leaveOnExit` and `phases`, plus optional
  `characters`. Omit it for play without turns. List 1 to 128 distinct acts and 1 to 128
  pieces that no other game controls. Keep `atOnce` at 1. Leaving counts as giving up
  with `leaveOnExit: true`, which requires `space`. Give 1 to 16 [phases](../../../domain/docs/game-turns.md)
  in cycling order, each with an `id` and a `rule` of `free`, `ordered`, `together` or `sealed`.
- `sides` assigns players to [teams](../game-sides.md). Omit it for individual play.
  Use a player start and `atOnce` of 1. Give each side an `id`, `name`, `capacity`,
  `holds` and `onAbandon`. Capacities must add up to `players.max`.
- `abandonAfterMs` frees an inactive side seat after this many positive whole
  [simulation milliseconds](../../../domain/docs/game-activity.md). By default inactivity keeps the seat.
- `starts` gives each joining player an [individual start](../game-starts.md).
  Omit it for no individual assignments. With a player start, set `allocation` by
  `choice`, `order` or `seeded`, give between `players.min` and `players.max` entries in
  `initial`, and set `late` to reserve starts or refuse late entry.
- `actRules` lists 1 to 128 rules checked before acts. Their conditions share the
  game’s limit of 128 with points and endings. Omit it for no extra
  restrictions. Each rule has a distinct `id`, an `act` and a condition `when`.
  A turn act, `lay` or `draw-card` must pass every matching rule. A [card rule](holdings.md)
  can name a `pile`. The first failure refuses the act with `game-rule`.
  The owner’s journal records the rule id. The player gets a plain explanation.
- `question` asks for a [player account](../../../domain/docs/game-account.md) of 1 to 8 claims.
  Enable `notebook` for evidence. Without a question there is no account to settle.
- `revealKnowledge` lets players [review character knowledge](../../../domain/docs/games.md#knowledge-after-play)
  after a begun game ends. It defaults to false.
- `restoreCountsAsHelp` marks a restoring player as assisted without changing the score.
  It defaults to false.
- `score` is `{name, points?, carry?, maximum?, shared?, ranks?}`. List up to 32 points. Each is `{id, worth?, when, undo?, says?, repeat?, group?, bank?}` and is earned once per
  player. On a direct `acted` point, set `repeat: true` to score each matching act instead.
  Set `group: true` to pay only the first acting player who meets the condition in this game.
  A `thing-inside` point with `bank: true` implies group credit. Carry the thing and put it directly
  in that container to score. The pair stays locked even outside play. Neither option combines with
  `repeat` or `undo: "kept"`.
  The recent score breakdown stays bounded while the total includes every award. Repeated points are undoable. For other points, `"undo": "kept"` keeps it with a player who [takes back](../../../../docs/protocols/undo.md) the act that earned it. `carry` is `{points}` or `{games}`: when a score kept across games is complete.
  Give a nonzero integer `worth` between −1,000,000 and 1,000,000 (default 1, negative for a loss) and the words to tell that player in `says` (default `score.name`).
  The personal `maximum` defaults to all positive points plus the largest ending bonus.
  Declare it for mutually exclusive objectives or positive repeat awards, which otherwise have no finite maximum.
  Set `shared: true` to also show the sum across players.
  Give up to 32 `ranks` of `{score, title}` with distinct nonnegative thresholds. Ranks require points, cannot exceed either the possible score or a declared maximum, and cannot accompany client tests of skill. Only the highest reached title is shown.
  A required score threshold must be reachable before the ending bonus. An `any` ending can still hold through another branch, such as elapsed time. A condition such as `not(score >= 2)` can hold even if only one point is available.
  When several game or resident declarations conflict, the refusal message lists each affected field.
- `hintCosts` sets the price by level, for example `{"pointer": 1, "answer": 3}`.
  Each level costs zero to 1,000,000 points (default zero).
- `hintCostSays` gives the score explanation by level, for example `{"answer": "You paid for the solution."}`.
- `allowNegativeHintScore` defaults to false. Set it to true to let a hint take the score below zero.
  [Buying help](../../../domain/docs/game-hints.md) survives undo.
- `hints` lists 1 to 32 of `{point?, nudge, pointer, answer}`, in the order to give them: help a player asks for,
  each level saying more. Each point may be named by only one hint. One with a `point` is passed over once the player has earned it.
- `hintFallback` supplies a safe reply for hints the referee cannot clear.
- `noHints` supplies a sentence for when there is no hint. The referee checks `noHints` like a hint.
- `walkthroughHints` takes an object in place of `hints`. Use `{}` for [help from the shortest win](../../../domain/docs/game-hints.md).
  Inside it, set `unwinnable` to word the dead-end reply and `maxAttempts` to limit the search
  to 1–512 attempted acts (default 512). A search cut short gives `hintFallback`.
- `endings` lists 1 to 16 of `{id, name, how, says, when, result, who?, others?, points?, world?, carryover?}`. `how` tells
  players beforehand what would end it, and `says` is what is heard. `result` and `others` are `win`, `loss` or
  `neither` (the default for both), for the players `when` holds for and for the rest. `who` is `any` (the default) or `all`.
  `world` is `goes-on` (the default) or `stops`, which only a private world obeys.
- `carryover` on a named ending declares an optional inscription for later private worlds in the
  same town from the same pack build. For example, `{kind: "writing", space: "gate", maxLength: 80, keep: 3}`
  designates the listed visitor space `gate` for the three most recent writings from this ending.
  All four fields are required. Only `writing` is supported. Set `maxLength` to 1–280 Unicode code
  points and `keep` to 1–5, within the [writing limits](../../../../docs/protocols/player-media.md).
  The declaration alone publishes nothing. A game can contribute one player's voluntary writing.
- `needs` lists up to 32 requirements on acts in a begun game. For example,
  `{"when":{"kind":"moved","spaceId":"hall"},"piece":"key","refusal":"You need the brass key."}`
  requires the player to hold the key in their own [hand](holdings.md) from this game or the world.
  Use any act below or `{"kind":"skill","test":"climb","result":"good"}` for a claimed result,
  even one where the act does not happen. In living games replace `piece` with one of
  `"tool":"hammer"` (a directly held object), `"skill":"carving"` (declared know-how),
  `"emptyHanded":true` (no load, shared lift or hands supporting a way) or `"friend":true`
  (another player in this game holding something for you, lifting with you or supporting
  your way). A request alone gives no help. Repeat the rule to require several things.
  Use words safe for anyone who can see the act. The player's `may.needs` lists blocked
  choices as `{action, reason}` without naming hidden requirements.
  The first unmet requirement
  refuses the act privately with `needs-piece` and the author's words. No time or turn passes.
  In living games, `{"kind":"take","objectId":"coin","containerId":"box"}` covers removing
  the coin from that box. A `pickup` requirement on the coin also applies. A `use` requirement
  can name `hit`, `mend`, `tear`, `feed`, `bind` or `lead` with the affected `targetId`, regardless
  of tool. A `strike` requirement also applies to a hit. A referee's mark counts as a strike
  and a find checks every sense in the `found` rule's actions, including `smell` and `taste`.
  If none is listed, the find uses `discoverBy`. A physical hit alone makes a strike need
  usable. The build checks physical needs again after fact proposals.
  Asking a character to take or drop a thing needs what the asker's own act would. Everyone who
  raises a thing together needs its `pickup`, and whoever lets go its `drop`. Raising it together
  counts as a friend's help. Each playing bearer, including a character, must meet the
  destination's `moved` requirements or the whole lift stays put. A follower who fails a
  requirement when crossing places stays behind and receives the refusal privately.
  Eating or drinking from a thing is `use: "consume"`. Dividing, joining,
  giving or making from an amount needs the `pickup` of each source, and making its `consume` too.
  Declare a matching discovery, standing sound for listening, or light for lighting and
  extinguishing. The pack checks targets and tools before play.
- `tests` lists the game's [tests of skill](#tests-of-skill-in-a-game), at most 32.
- `givingUp` describes the ending if giving up leaves too few players to continue.
  By default the player giving up gets `loss` and the others get `neither`.
  In a game without sides, play continues while at least the minimum remain.
  Before play begins, one remaining player suffices. In [side games](../../../domain/docs/game-sides.md),
  giving up frees the seat instead.
- `agreeing` describes the ending when everyone still playing agrees to stop.
  By default everyone still playing gets `neither`. Anyone who gave up keeps the giving-up result.

Both [outcomes](../../../domain/docs/game-lifecycle.md) have defaults without a declaration.
The world goes on by default. Override either with `{name, says, result?, others?, world?}`.
An omitted outcome field keeps its default.

A delivery to a room needs a movable thing. Combine `player-holds` and `player-in` with `all`
to require arrival with it in hand. A standalone possession point may precede a permanent
deposit. The route report can show an optional point as unattainable.

For an `acted` point, a named load must be movable and permitted for that action.
`fasten` and `unfasten` need a declared fastening on the named thing or passage.
A braced way can also be forced, and a tool can pry a thing that permits that use.

A condition, at most 128 in a game, is one of:

| `is` | Fields | Holds when |
| --- | --- | --- |
| `thing-in` | `thing`, `space` | the thing is in the space |
| `thing-inside` | `thing`, `container` | it is in the container, however deep |
| `thing-state` | `thing`, `state` | it is `broken`, `opened`, `consumed`, `burning` (a lit lamp) or `gone` |
| `setting` | `settingId`, `optionId` | the [shared setting](commons.md) has that option, initially or by vote |
| `amount` | `thing`, `atLeast?`, `atMost?` | it holds that much |
| `player-in` | `space` | the player is there |
| `player-holds` | `thing` | the player has it in hand |
| `player-holds-piece` | `piece` | the player holds that [piece](holdings.md) unseen |
| `account-held` | none | the players established their account |
| `player-laid` | `piece`, `pile` | the card that player laid remains on the pile |
| `move-is` | `pieces` | the proposed `lay` has exactly these cards in any order, only in a rule for that act |
| `sensed` | `thing` or `sound` | the player found, recognized or examined the thing, saw it individually on arrival, or heard the sound on arrival or by listening |
| `sound-stopped`, `sound-returned` | `sound` | the player stopped the sound at its source, or heard it return, respectively |
| `dropped` | `thing`, optional `space` | the player dropped it alone or with fellow bearers, here or anywhere if omitted |
| `acted` | `act`, optional `thing` | the player performed this verb, even without a state change. Name the resolved target or local exit for force or pry, the way for brace, the barred thing for bar, or the load for lift or drop. A pry tool also counts as force when forcing a fastening |
| `earned` | `point` | the player earned this earlier point in this game. Combine with `all` or `any` for a subset. Points dependent on skill claims cannot gate a win |
| `score` | `atLeast` | the player has that score in this game |
| `elapsed` | `ms` | the game, or for one that starts with the world the world, has run that long in world time |
| `chosen` | `phase`, `option?`, `who?` | that [sealed round](../../../domain/docs/sealed-rounds.md) last chose this option; with `who: "another"`, that another player won it |
| `tried` | `test`, `result` | the player got this result, including fair for a plain act by hand, sealed order or standing instruction. Only for `points` |
| `all`, `any` | `of`, a list | every one, or some one, holds |
| `not` | `of`, one | it does not hold |

## Tests of skill in a game

Each of `tests` is `{id, act, does, good, fair, poor}`, as in a single-player game's
[tests of skill](single-player-game.md#tests-of-skill), and each result is `{happens, words}`. Set optional `preview: "words"` to withhold projected scores and endings. A result is all
[a claim](../../../domain/docs/game-tests.md) can cause, with the points that name it as `tried`.

- `act` is one of `moved`, `pickup`, `drop`, `put`, `use` and `sensed`, with the fields listed under [tests of skill](single-player-game.md#tests-of-skill), and no two
  tests cover the same act.
- The game must start `{on: "players"}`, and its score has no `carry`. With `ranks`, a client claim is refused. Do the act directly for the automatic fair result.
- `fair` must let the act happen, and no ending may name `tried` or wait for a score only claims reach, so a
  player whose client runs no test can finish.

## Protecting a delivery

Set `protected: true` on a visitor entity to keep its heat and wetness fixed
and prevent fire, blows, wear and impacts from damaging it. It can't be torn up,
spent on a repair or wholly used by a recipe. This leaves lamp fuel use and
deliberate consumption alone.

A winning delivery to a room or container, a drop at a destination, or
holding a thing while in a particular room protects that thing from the
start. In a map with dark rooms this also protects things marked `light`.
Set `protected: false` on any of them to allow normal damage.
