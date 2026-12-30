# Single-player game

The visitor policy can include a `game` ([what a game is](../../../../docs/world-and-play.md#game)) for [private play](../../../simulator/docs/private-game.md).
For retrieval, see the [living game](../../../simulator/test/fixtures/expedition/resources/policies/visitors.json).
The old engine accepts `expedition` inside `game`, optionally with `characters` and `fire`.
Name two distinct entities (`lightId`, `treasureId`) and two distinct spaces
(`source`, `hazard`). Return the treasure to the entry space to win. The light
and reservoir each hold `capacity` units (1–6 to bound exhaustive search).
Supply the goal text in `goal`. The game combines `litWarning` or `darkWarning`
with `retreat` on first exposure, then `urgent` on the next.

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

An ordinary game or a `cave` can declare how many visitors may share it with
`"visitors": { "maximum": 3 }`. Without it, a game has one visitor. The engine
sets the ceiling at 8, and validation refuses a maximum above it. An `expedition`
game takes no `visitors`.

Fire is off unless the game, a `cave` or an `expedition` included, says `"fire": true` (any
other value is refused
`INVALID_POLICY`). Then dry fuel catches, spreads and burns
([fire, water, heat and cold](../../../simulator/docs/private-game.md#fire-water-heat-and-cold)).

Nobody's body is harmed in an ordinary game unless it declares `"harm": true`. Then
every player must agree to harm when they start or join, or they are refused
([breakage](../../../simulator/docs/breakage.md)). Any other value is refused.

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
player's own word. Caves and expeditions take none. The pack is refused for what its text shows;
`winnability` proves that a player without an app can finish. How a game plays a test, and how the
winnability check counts it, is in [private games](../../../simulator/docs/private-game.md#tests-of-skill).

## Rounds

An ordinary game can be played in [rounds](../../../simulator/docs/rounds.md) of secret orders
settled together. Declare them in `game.rounds`:

```json
"rounds": {
  "orderers": "everyone",
  "orders": { "maximum": 2, "kinds": ["say", "drop", "pickup", "move"] },
  "sequence": ["say", "drop", "pickup", "move"],
  "conflicts": "seat",
  "waitMinutes": 1440,
  "missing": "hold"
}
```

| Field | Meaning |
| --- | --- |
| `orderers` | Who gives orders: `everyone` present when a round opens (default), or the `leader` alone |
| `orders.maximum` | Orders per visitor per round, 1 to 16 |
| `orders.kinds` | The actions orders may contain, each once: `move`, `pickup`, `drop`, `put`, `use`, `give`, `say`, `whisper`, `wait`, `listen`, `touch`, `light`, `extinguish` |
| `sequence` | The same kinds in the order a step settles them; defaults to `orders.kinds` |
| `conflicts` | What happens when orders in a step name the same thing: `none` (none of them happens, the default), `seat` (the earliest-joined visitor's does) or `lot` (a seeded draw picks one) |
| `waitMinutes` | How long a round waits for orders, 1 to 43,200 (30 days) |
| `missing` | What happens to an orderer who gave none in time: `hold` (default) or `leave` |

Sixteen orders keep 8 visitors' rounds well within a game's 256 turns. A round that sits
longer than 30 days is abandoned. Both limits are decisions of #1973.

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
its own rules. Validation and `createPrivateGameWorld` refuse such a pack with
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

In an ordinary game, a character can also carry what the simulator's
[word of deeds](../../../simulator/docs/private-game.md#word-of-deeds) reads:

- `owns`: distinct ids of things and places of this visitor policy that are
  the character's. Taking one, forcing a fastening on one, or bringing one
  back is a deed toward the character.
- `rounds`: its day, `[{ "placeId": "hall", "turns": 4 }, ...]`, each place it
  keeps for a positive number of the game's turns, in order, repeating. The
  first is its `placeId`; a day lasts at most 256 turns, the game's own limit.
- `trusts`: its trust in other characters by id, integers 0 to 10000; one not
  listed is trusted 5000.

Beside a cave or an expedition, which play their characters by their own
rules, these fields are refused. The game can also say when rain falls, `rain:
{ "every": 10, "lasts": 1 }`: the last `lasts` turns of every `every` (both
positive, `lasts` at most `every`). Rain takes the prints soft ground keeps.

## Fastenings

A living world lists `fastenings` directly on the visitor policy. Set `word` to a word or phrase to open it by speaking aloud. Only a living fastening with a word can also take `allowWhisper: true`. Private games also use this list unless they specify their own list under `game`. See [living fastenings](../../../kernel/docs/fastenings.md).

An ordinary game can list `fastenings`: what holds a door, a passage, a
container's lid, or a thing to another thing. The simulator's
[private games](../../../simulator/docs/private-game.md#fastenings) play them.

```json
[
  {
    "id": "blue-door",
    "kind": "lock",
    "on": { "spaceId": "hall", "exit": "north" },
    "keyId": "hammer",
    "withstands": 60
  },
  { "id": "chair-chain", "kind": "chain", "on": { "entityId": "chair" }, "to": "desk", "withstands": 50 }
]
```

- `id` is distinct. `kind` is `lock`, `latch`, `bar`, `wedge`, `chain` or `nail`.
- `on` is an exit, `{ spaceId, exit }`, or a listed entity, `{ entityId }`. An exit
  fastens its door: the exit and its return, paired as a remembered passage is: the
  exit's `reverse`, else the exit back that names it as its `reverse`, else the only
  way back when no other way joins the two places. One door, or one thing, carries at
  most one fastening.
- `to` names the entity a thing is held to, by a `chain`, `nail` or `lock`. A
  `chain` or `nail` needs it; without `to`, a thing's fastening shuts its lid: a
  container stands shut while it is fastened and open once it is opened or broken,
  whatever its archetype's `container.open` says.
- In living worlds `alternateKeys` lists distinct additional entity ids beside `keyId`.
  Any one carried key suffices, with the primary key checked first, then list order.
- `keyId` names the entity whose carrying opens and fastens it, and `word`
  (one line, at most 64 characters, matched ignoring case and spacing) the word
  that does. Either works from both sides. A fastening with neither opens by hand
  only from its `on.spaceId` side, its inside.
- `withstands` is the force it stands before it breaks, a positive integer in
  kilogram-force.
- `fastened` is `false` for one that starts open; the default is `true`.
- `sealed: true` means only its key opens it: it needs `keyId`, takes no `word`,
  and no force breaks it. Seal a fastening to close a route you did not write:
  [`pack winnability`](../../../simulator/docs/private-game.md#routes-traps-and-seals)
  lists each route the seal closes.

Faults refuse the pack with `INVALID_POLICY` at the field.

A character can also hold know-how from before the game in `knows`, each entry
naming a `knowHow` id of this game and how the character came by it (`cause`:
`taught`, `read` or `worked-out`), for example
`"knows": [{ "knowHow": "simple-locks", "cause": "worked-out" }]`.

## Structures

An ordinary game can list a `structure`: up to 64 parts of a building that hold each
other up. The simulator's [structures](../../../simulator/docs/structures.md) settle them.

```json
[
  { "id": "post", "part": "post", "bears": 400000 },
  { "id": "beam", "part": "beam", "bears": 400000, "restsOn": ["post"] },
  { "id": "door", "part": "door", "bears": 100000, "joinedTo": ["beam"] }
]
```

- `id` is a listed entity, at most once. `part` is `post`, `beam`, `panel`, `floor` or `door`.
- `restsOn` lists the parts that carry its weight, and `joinedTo` the parts it hangs
  from; each names another part of the structure, at most once. No part may hold itself
  up through others.
- `bears` is the load in grams it bears on top of its own `mass` fact, a nonnegative
  integer.

In a living world, add `"build": { "site": "yard", "interior": "barn" }` to
each part that starts loose. Both are listed spaces. The interior must differ
from the site and the entry space. Give it ordinary ways in and out. A grounded
part can serve as a footing, a post rests on it, a beam rests on posts and
floorboards rest on the beam. Set the beam's `people` fact to 4 for a four-person
lift. See [placing parts](../../../kernel/docs/breakage.md#placing-parts).

Faults refuse the pack with `INVALID_POLICY` at the field.

## Know-how

People grow by what they learn, never by levels. A world or an ordinary game can list 1
to 16 kinds of `knowHow`. Each has a distinct `id`, a `name` of at most 500
characters, and `opens`: one or more `{ "use", "targetId" }` pairs naming a
use of a thing that only someone with this know-how can perform. The pack's
`toolUses`, `targetUses` and `visitorUses` still decide whether the use exists
at all. A use two kinds open takes both, and a referee's mark takes what a
strike on its target takes. Optional `readIn` lists the things a visitor can read it in, here or held, and
optional `workedOutBy` is an event, written like a point's `when`, that teaches
it to whoever does it. Living worlds accept the targeted use below or
`"workedOutBy": { "kind": "act", "act": "pickup" }` for a successful act by
its length key or action kind, such as `move`, `pickup` or `eat`. The engine rejects
unknown names. Requesting a group wait counts as `wait` when accepted, even
while others decide. Giving permission alone teaches nothing about waiting. A request
to a character counts as `ask` for the visitor. The requested act belongs to the character.

Set `oneLessonPerRead: true` on a living entity to teach each reader only the first
unknown lesson in declaration order per reading. Otherwise reading teaches all available lessons.

Use `"workedOutBy": { "kind": "sound-stopped", "soundId": "hum" }` or
`sound-returned` for a standing sound. The actor must hear that change.
The lesson names the change kind without identifying the sound's origin.

Living lessons keep their first `source` in `look.knowHow`. Teaching defaults
to `told` or can be `shown` (requires light). Reading gives `read` and practice
gives `worked-out`. The `by` field names the teacher, reading material or act
and any known target. Starting knowledge has no inferred source.
The actor's answer lists newly `learned` lesson IDs.

In a living world, `readsScript` teaches the matching `script` phrase on any
thing. The visitor body's `reads` still lists scripts everyone knows.
Put `script` “harbour hand” and the `writing` on the chair. Keep labels,
descriptions and media free of the answer. A lesson like this teaches the script.

```json
{ "id": "cipher", "name": "harbour hand", "opens": [], "readsScript": "harbour hand", "readIn": ["beacon.desk"] }
```

Examining the chair with sight and literacy or using `read` remembers the
message automatically. Use its id from `look.knowHow` with `teach` to pass
on the words. The listener sees the `writing` with source `told` and gains
no ability to read the script. The first source stays with the lesson.

Optionally name the message with a separate lesson such as
`{ "id": "note", "name": "the chair inscription", "opens": [], "writingIn": "beacon.chair" }`.
Both lesson forms allow empty `opens` and track sources.

Optional `knownBy` lists the characters who
know it when a living world begins. To give a character an origin for that knowledge,
use `"learnedBy": [{"actorId": "beacon.pilot", "cause": "read"}]` on the lesson.
Choose `taught`, `read` or `worked-out`. Name each character once across both lists.
The origin describes earlier learning without implying a particular teacher or book. [People](../../../domain/docs/people.md) says how it is taught there.

```json
{
  "id": "simple-locks",
  "name": "picking a simple lock",
  "opens": [{ "use": "open", "targetId": "beacon.desk" }],
  "readIn": ["beacon.chest"],
  "workedOutBy": { "kind": "use", "use": "pry", "targetId": "beacon.chest" }
}
```

Know-how is held or not, with the cause that gave it: taught, read, or worked
out by doing. Doing a thing again, or any number of times, adds nothing. No
attribute or know-how can be bought: a purchase grants only a thing
([usage events](../../../../docs/protocols/usage.md#purchase-grants)).

## Tiredness

A living world takes `"tiredness": { "limit": 3, "restMs": 3600000 }`. Each act of work needs
`restMs` more [world milliseconds](../../../../docs/world-and-play.md#time) of rest, at most a week, and
none may bring anyone past `limit` acts ([people](../../../domain/docs/people.md#tiredness)).
Add `"warm": ["beacon.hall"]` to clear outstanding work on an approved
play-clock wait there. Add `"easeOnEat": true` to subtract one `restMs` per
food serving. The eater gets relief through care, consuming food with a tool,
or being fed. A consume target counts as food by resource kind, food fact or
edible amount kind. Drinking gives no such relief. A pack enabling this rule
must provide a way to eat.

On a play clock, explicit `rest` reports “Nothing here tires you.” without
`tiredness` or “You are not tired.” at zero. Neither advances time unless
the player requests a timed break with `playerNeeds` enabled. That break
still passes time for care and returns the explanation in `restReason`.
Ordinary waits and sleep remain available regardless of fatigue.

An ordinary game can turn on tiredness with `"tiredness": { "limit": 3 }`, a
limit from 1 to 8, and optional `warm`, a list of places of this policy where
rest is warm. See [private games](../../../simulator/docs/private-game.md#know-how-and-tiredness)
for how it rises and passes. A `cave` or `expedition` game takes neither
`knowHow` nor `tiredness`.

## Private game holdings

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

A cave or an expedition takes no `holdings`. [Private games](../../../simulator/docs/private-game.md#holdings)
describes play.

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
- `lightId` names an item with `light: true`. `treasures` lists one or more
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
