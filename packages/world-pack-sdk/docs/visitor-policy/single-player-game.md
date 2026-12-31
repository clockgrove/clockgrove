# Single-player game

The visitor policy can include a `game` ([what a game is](../../../../docs/world-and-play.md#game)) for a [private world](../../../../docs/protocols/private-worlds.md).
See [games](games.md) for goals and scoring and the [expedition fixture](../../../simulator/test/fixtures/expedition/resources/policies/visitors.json) for retrieval.

For example, given a standing sound with id `signal`, this game awards two points
when the player hears it stop and one for listening. Both awards are needed to win.

```json
{
  "points": [
    { "id": "quiet", "when": { "kind": "sound-stopped", "soundId": "signal" }, "value": 2 },
    { "id": "listen", "when": { "kind": "sensed", "sense": "listen" } }
  ],
  "maximumScore": 3,
  "ranks": [{ "score": 2, "title": "Guide" }],
  "win": { "points": ["quiet", "listen"] }
}
```

Fire is off unless the game, a `cave` or an `expedition` included, says `"fire": true` (any
other value is refused
`INVALID_POLICY`). Then dry fuel catches, spreads and burns
([fire, water, heat and cold](../../../kernel/docs/elements.md)).

Nobody's body is harmed in an ordinary game unless it declares `"harm": true`. Then
every player must agree to harm when they start or join, or they are refused
([breakage](../../../kernel/docs/breakage.md)). Any other value is refused.

Each point id is distinct and pays once. Values are positive safe integers, defaulting
to one. The maximum defaults to the sum and must cover all points. Ranks use distinct
nonnegative score thresholds up to the maximum. The highest attained threshold gives
the title. Omit points, maximum and ranks for unscored play. Omit `win` for open play.

A win takes a nonempty set of point ids or a single event like a point's `when`.
Use `kind` with these fields, referring to ids from this visitor policy.

| Kind | Fields |
| --- | --- |
| `moved` | `spaceId` of the destination |
| `pickup`, `drop` | `objectId` |
| `put` | `objectId`, `containerId` |
| `use` | `targetId`, `use` (`strike`, `open`, `pry`, `consume`) |
| `sensed` | `sense` (`light`, `extinguish`, `listen`, `touch`) |
| `sound-stopped`, `sound-returned` | `soundId` heard by this player |
| `skill` | `test`, the id of a test of skill below, and its `result` (`good`, `fair`, `poor`) |

## Tests of skill

An ordinary game can let the player's hands decide how well an act went, a drawn bow or a cast
line, without letting their app decide what happened. List the tests in `game.skillTests`; a game
without the field has none, and plays as before.

```json
{
  "id": "swing",
  "act": { "kind": "use", "use": "strike", "targetId": "beacon.desk" },
  "does": "Swing the hammer at the desk.",
  "good": { "happens": true, "words": "The hammer rings true." },
  "fair": { "happens": true, "words": "The hammer lands." },
  "poor": { "happens": false, "words": "The hammer glances off." }
}
```

`act` names the act the test covers in a point's event form (`moved`, `pickup`, `drop`, `put`,
`use` or `sensed`), and no two tests cover the same act. `does` says what the player does, and each
result says whether the act's own effect `happens` and the `words` the player is told, each at most
500 characters. A result can only let the act happen or stop it: what the act does, the rules
decide. A point or the win that names `{ "kind": "skill", "test": "swing", "result": "good" }` is
earned by that result alone. So that a player without an app that runs the test can still finish,
the `fair` result must let the act happen, and the win (or a point it requires) cannot name a
`good` or `poor` result. A game with `ranks` cannot declare tests, since a claimed try is the
player's own word. Caves and expeditions take none.

## Rounds

Use a [sealed phase](../../../domain/docs/sealed-rounds.md) to collect orders in secret and
settle them together. The phase sets the deadline and the rules for conflicts and missing orders.

## Hints

Omit `game.hints` or use `{ "policy": "off" }` to disable escalating hints.
Use `{ "policy": "walkthrough" }` for the next step on a shortest route to victory.
For authored hints, list one or more distinct game point ids in the order to help
with unearned points. For the game above, `game.hints` might be

```json
{
  "policy": "authored",
  "cost": 1,
  "points": [
    {
      "point": "listen",
      "nudge": "Try another sense.",
      "pointer": "What can you hear?",
      "answer": "Listen."
    }
  ]
}
```

Each hint shown costs `cost` points, a nonnegative safe integer defaulting to
zero. Use `offReason` for the disabled sentence and `unseen` for the sentence
shown when the next step requires something the guest has yet to perceive.

## Characters

An ordinary game, a `cave` or an `expedition` can list `characters` that
visitors talk to. Beside `cave`, a character cannot be the cave's lantern, one
of its items, its hermit, its tinker or a guard's target, and beside
`expedition` it cannot be the light or the treasure: the game plays those by
its own rules. Validation refuses such a pack with
a message naming the character and its entity, such as `character
bellwater.key stands as entity "key" (bellwater.key), which is an item the
cave lets a visitor carry; …`.

```json
[
  {
    "id": "keeper",
    "placeId": "lamp-room",
    "persona": "The lighthouse keeper, tired and careful.",
    "speech": "Short sentences. Never guesses.",
    "knew": ["The lamp failed twice last winter."],
    "unavailable": "The keeper only nods."
  }
]
```

List 1 to 8 characters, matching the visitor ceiling. Each `id` is a distinct
entity and `placeId` a space of this visitor policy. The entity must stand in
`placeId` in the pack's seed, or no game starts, so look, people and talk agree
on where the character is. A character's entity cannot set `discoverBy` or
`group`: people and talk name it outright. Nor can it be anything a visitor
could move: a light, a tool, an entity with `visitorUses` or `media`, or one
whose archetype's mobility is not `anchored`, is a container, or has an
object binding that allows a move. Validation refuses such a pack with a
message naming the character and the entity, and so does starting its game.
Write `persona` in at most
2000 characters. Write `speech`, `unavailable` and each `knew` line in at most
500. `knew` holds at most 16 lines. These bounds keep one talk request small.

A character may add `declines: {help, line}`. `help` lists the help it will not give:
`lift`, `leg-up`, `hold` or `steady`. `line` is what it says when asked, in at most 500
characters. Asked for other help, it helps when its kind's body can, by the same rules as a
visitor ([together](../../../kernel/docs/together.md)).

The runtime builds each answer only from what the character perceived in the
game and from `knew`, the things it knew before the game began. When no model
answers, because models are off, the budget is spent or the model failed, the
character says `unavailable`.

In an ordinary game, a character can also carry what the kernel's
[word of deeds](../../../kernel/docs/deeds.md) reads:

- `owns`: distinct ids of things and places of this visitor policy that are
  the character's. Taking one, forcing a fastening on one, or bringing one
  back is a deed toward the character.
- `trusts`: its trust in other characters by id, integers 0 to 10000. An unlisted character starts at 5000.

See [resident rounds](../../../kernel/docs/resident-rounds.md) for schedules.

## Fastenings

An ordinary game uses the visitor policy's [fastenings](objects.md#fastenings)
unless you list `fastenings` inside `game`. That list accepts the same fields
except `alternateKeys` and `allowWhisper`. See [fastenings](../../../kernel/docs/fastenings.md).

A character can also hold know-how from before the game in `knows`, each entry
naming a `knowHow` id of this game and how the character came by it (`cause`:
`taught`, `read` or `worked-out`), for example
`"knows": [{ "knowHow": "simple-locks", "cause": "worked-out" }]`.

## Structures

An ordinary game can list a `structure`: up to 64 parts of a building that hold each
other up. See [breakage](../../../kernel/docs/breakage.md).

Use the [structure fields](objects.md#structures) for each part.

## Know-how

An ordinary game accepts 1 to 16 kinds of `knowHow`. Give each a distinct
`id`, a `name` of at most 500 characters and one or more uses in `opens`
as in [living lessons](people.md#know-how). Optional `readIn` lists things
to learn from. Optional `workedOutBy` takes an event like a point's `when`.

## Tiredness

An ordinary game can turn on tiredness with `"tiredness": { "limit": 3 }`, a
limit from 1 to 8, and optional `warm`, a list of places of this policy where
rest is warm. See [people](../../../domain/docs/people.md#tiredness)
for how it rises and passes. A `cave` or `expedition` game takes neither
`knowHow` nor `tiredness`.

## Holdings

An ordinary game can deal each visitor `holdings`: pieces only they and the rules know, such as a
hand of cards, a secret role or a sealed bid.

```json
{
  "stream": "cards",
  "pieces": [
    { "id": "key", "name": "Tower key", "description": "A brass key card." },
    { "id": "moth", "name": "Moth" },
    { "id": "gull", "name": "Gull" }
  ],
  "deal": 1,
  "outside": "count",
  "needs": [
    {
      "when": { "kind": "moved", "spaceId": "beacon.tower" },
      "piece": "key",
      "refusal": "The tower door wants a key."
    }
  ]
}
```

- `stream` names one of the manifest's `randomStreams`; validation refuses any other. Each game
  shuffles the pieces from it.
- `pieces` lists 1 to 64 pieces, each with a distinct `id`, a `name` of at most 64 characters
  and an optional `description`. Two alike cards are two ids with one name.
- `deal` is how many pieces each visitor gets on starting or joining, at most the number of pieces.
- `outside` says what the other visitors can tell from outside: `"count"`, how many pieces each
  visitor beside them holds, or `"nothing"`.
- Optional `needs` refuses an act to a visitor who does not hold `piece`, with the `refusal`
  words. `when` is an event as a point's, but never a sound's.

A cave or an expedition takes no `holdings`.

**Holdings are hidden from other visitors, not from the world's owner.** The host keeps every
game's whole journal and state, which name every visitor's pieces, and anyone with the pack's
recorded random streams can work out a deal. Use holdings for play, never for stakes: no money,
prizes or anything that must stay secret from the owner.

## Cave policy

For a cave, supply `cave` inside `game`, and optionally `characters`, `fire` and `visitors`. The SDK validates the following
authoring contract. Starting positions come from the pack's seeded actors.
The visitor entry is home.

- `goal` gives the objective in words. `items` lists portable entities by
  unique `id`, each with a positive integer `weight` and optional `sound`
  of `hum` or `ring`. Total weight must be a safe integer. Use the entity's
  `group` for a shared noun such as stone.
- `lightId` names an item with a [light declaration](darkness.md). `treasures` lists one or more
  distinct item IDs to return home. The light, fork and exchange trinkets
  are separate from the treasures and from each other.
- Each record in `guards` names a space `from`, an outgoing `exit` by name
  and a plain-language `refusal`. Give a directed exit at most one guard.
  Supply exactly one condition from the table below.

| Fields | Condition |
| --- | --- |
| `keyId` | Carry this item. |
| `maximumLoad` | Carry at most this nonnegative integer weight. |
| `toolId`, `targetId` | Open the route by using this item on this stationary entity. |

`decisions` declares two decision points with distinct nonportable
`actorId` values. Neither character can serve as a tool target.

- `tinker` has `fixed: "collect"`, a `choir` space away from home and a
  repeating `route` of space IDs. Each stop has an exit to the next
  distinct room, including the last stop back to the first. Supply one
  or more distinct silent items as `trinkets` in exchange order. Reserve
  them for the tinker, separate from keys and tools. Exchange one for a
  loose sounding item outside home, never an item in use or already taken.
- `hermit` has `fixed: "request-fork"`, the lost item's `forkId`, a spoken
  `request` and a `clue` to give after its return. Start the fork in the choir.

Reference validation checks declared roles and passages. It does not
establish seeded positions or prove that a particular puzzle can be solved.
