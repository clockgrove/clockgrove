# Private games

For the living games, see [pack folders, play instructions, checks and winning walks](../../world-toolchain/docs/distribution.md#play-the-living-examples).

This engine is being retired, and nothing is added to it: `pnpm check` refuses a new kind of act, rule
file or stored field, here or in its store. `scripts/private-game-engine.json` lists what there is, and
only `node scripts/check-private-game-engine.mjs --shrink` edits it, dropping what is gone.
[World, player, time, act, game and invitation](../../../docs/world-and-play.md) are defined once for
every world, and new work is built on those.

A host can run several single-player games from the same [genesis](genesis.md). Each start gives
one guest a private copy. Taking a hammer in one game leaves it in place for the other visitor.
Only the host needs the full world state. Send each player the answers from their own session.

## Declare a game

Use the state from a successful `seedGenesis`, the parsed [visitor policy](../../world-pack-sdk/docs/visitors.md)
and the validated spaces of that same pack. Declare points and the win in the policy’s `game` field.
The example uses the [lighthouse rules below](#check-winnability).

```ts
import { createPrivateGameWorld } from "@clockgrove/simulator";

const issuer = {
  issue: () => ({ gameId: crypto.randomUUID(), guestId: crypto.randomUUID() }),
};
const world = createPrivateGameWorld(
  {
    state: seeded.value.bundle.state,
    policy: { ...visitorPolicy, spaceDefinitions: validated.value.spaces },
  },
  issuer,
);
const game = world.start(issuer);
const first = game.read();
game.act({ kind: "move", exit: "north" });
const finish = game.act({ kind: "move", exit: "up" }); // score 2, outcome "won"
const reasons = game.why();
game.undo(); // back in the gallery with one point
const snapshot = game.snapshot();
const replayed = world.replay(snapshot.journal);
game.startOver(); // back in the hall with zero points
```

The host chooses the issuer when it creates the world. Keep that object private. Starting requires
the same object and calls its `issue` method for fresh game and guest ids. A guest needs no account.
Keep the session handle with its owner. The game id identifies a playthrough and grants no access.

## Award points and explain the score

Give each point a distinct, nonempty id and specify the event that earns it. For a move, match the
destination. For pickup or drop, match the object. For put, match both object and container
by their pack IDs. For use, match the verb and target. Match `sensed` by `sense` (listen, touch,
light or extinguish), and `sound-stopped` or `sound-returned` by `soundId`. The
winning rule can name a single event in the same form or require a nonempty list of declared
point ids. For example, `win: { kind: "moved", spaceId: "beacon.tower" }` ends play on entry
to the tower regardless of score.

Each matching point adds its positive integer `value` (default 1) and records a separate journal
entry. Answers include `score` and `maximumScore` (defaulting to the sum of values).
Optional `ranks` entries such as `{ score: 2, title: "Keeper" }` set `rank` to the title at the
highest threshold reached. Without points, answers report zero and omit maximum and rank.
Returning to the gallery earns no second charts point.

`why()` explains each active point with its id, the event
that earned it and that event's one-based journal position. Undoing the move that earned a point
makes it available again. Earning it again cites the new move.

## Turns and history

In this engine `turn` is a count of accepted actions, not a length of time. An accepted action adds
one. Reading, asking why, waiting and refused actions add none.
The winning answer carries `outcome: "won"`. Further actions are refused until undo or start over.
The simulator allows up to 256 active turns per game, matching the [scenario](scenarios.md) step
limit. Undo or start over frees capacity.

`undo()` reverses the latest active action, including its points and any win. `startOver()` returns
the same guest and game id to turn zero. Undo cannot cross a start over. Both controls append to
the journal, even at turn zero. The host retains the entire journal for the session's lifetime.
Replaying it against the same world reproduces the full snapshot, including superseded history.
In the example, the journal starts with the guest at position 1. The two moves at positions
2 and 4 cause point entries at 3 and 5. After undo at 6, `why()` returns just the charts
point with `cause: 2` and `event: { kind: "moved", spaceId: "beacon.gallery" }`.

## Check winnability

Run `clockgrove pack winnability --pack <dir>` on a source pack with a
[visitor policy](../../world-pack-sdk/docs/visitor-policy/single-player-game.md). Set its `game.win` to an event or a list
of required point IDs under `points`. For example, to require both lighthouse visits, use this
value for `game`.

```json
{
  "points": [
    { "id": "charts", "when": { "kind": "moved", "spaceId": "beacon.gallery" } },
    { "id": "light", "when": { "kind": "moved", "spaceId": "beacon.tower" } }
  ],
  "win": { "points": ["charts", "light"] }
}
```

The check seeds the pack and explores moves, pickups, drops, placements, uses, light changes
and senses relevant to discovery, scoring or winning, a found condition's own `actions`
included, and every discovery the referee could rule, from visitor entry without calling a model. A win ends play. Every declared point must be attainable on
some play before or at victory, including optional points. Every reachable position must
allow a win within the [turn limit](#turns-and-history) when reached by its shortest route.
Walking back, repeating an action or any other cycle only spends turns, so it never traps
the player. Where characters with [days](#word-of-deeds) can help or teach, the search also lets a
turn pass where the visitor stands, with a `listen`, a `touch` or a `hush`, to meet one as it comes. Undo and restart are outside the check.

With [tests of skill](#tests-of-skill), the search also claims a good and a poor try of every act,
so a point only a good try earns counts as attainable and no result may trap the player. It then
searches fair results alone, as a player without an app plays: that play must win, with no trap,
or the check fails with `UNREACHABLE_GOAL` or `TRAPPED` at path `game.skillTests`. The
walkthrough is that fair play, and so is every hint. The shared search plays fair results. Every act a
test covers is a candidate action of both searches, a listen or touch included, even where no
hidden thing asks for it.

The check treats two positions as the same when nothing that can still affect winning differs.
The kernel remembers the passages a visitor walked through for one reason. It lets the visitor
take an unlit exit of a dark room they crossed before. The check keeps only the set of such exits
remembered. It ignores which way a passage was crossed, every other passage walked and the
order of all of them. The order in which lights were lit or things were found doesn't matter
either. Reported routes are still the shortest real routes.

`--max-positions <n>` limits how many positions each search checks, in both `pack winnability`
and `pack winnability-worst-case`. This covers the ordinary, expedition and cave searches. For a cave, it also covers the worst-case search, the shared
boards and the recovery after a shared recall. The default is 2,000,000. The largest world known to finish is a
23-place cave at 1,682,497 positions. A value that is not a positive integer exits 2 with a
usage refusal.

On success (exit 0), pass each action in `result.walkthrough` to `act` in order. If the
only available actions are to go north to the gallery and then up to the tower, the
command returns this shortest solution. `result.routes` lists every route to each goal
([below](#routes-traps-and-seals)).

```json
{ "walkthrough": [{ "kind": "move", "exit": "north" }, { "kind": "move", "exit": "up" }] }
```

A failed proof exits 1. Use `refusal.code` to interpret the evidence.

- `UNREACHABLE_GOAL` identifies the entry in `result.spaceId`, with `step: "start"` and
  `route: []`. Each missing goal in `goals` gives its `id` and `when` event. A direct
  winning event has ID `win`. If required points are individually reachable but cannot be
  combined, the list contains the whole required set. `routes` lists the routes there are, and
  the routes seals close ([below](#routes-traps-and-seals)), even when a seal closed the last one.
- `TRAPPED` gives the `spaceId` of a position where victory has become impossible, the
  `step` that led there and the shortest `route` of actions from entry. The `goals` array is empty.
  `how` says what that step did, `traps` lists every act that loses the game, and `routes` lists
  the routes ([below](#routes-traps-and-seals)).
- `TOO_LARGE` at path `game` means the search reached `--max-positions` before it finished.
  `result.positions` gives the number of positions checked. Such a world is never reported as
  winnable. Raise `--max-positions` or make the world smaller.
- `TRAPPED` at path `game.visitors` comes from the shared search below.
- `INVALID_GAME` indicates invalid game rules.
- `MISSING_VISITOR_POLICY` indicates that the pack has no visitor policy.

### Routes, traps and seals

`result.routes` shows the author every way the rules let a player win. `goals` has one entry
per declared point (`kind: "point"`, `goal` its id), then the win (`kind: "win"`, `goal: "win"`).
A point named `win` is still a point. Caves and expeditions have only the win. Each goal lists
its `routes`. A route is a set of `ways` past what holds the player back, with `turns`, the
fewest turns it takes to reach the goal. A route is not listed when another route of the same
goal takes only some of its ways in no more turns. So a forced shortcut is listed beside a
longer way round that needs nothing. Every route listed ends within the turn limit. Each way
gives:

- `past`: a fastening's id, or a cave guard as `place/exit`.
- `by`: `key`, `word`, `hand` or `force` for a [fastening](#fastenings). In a cave, `key`,
  `tool` or `load`.
- `with`: the key or tool, if one is used.
- `written` and `words`.

A way is `written` when it is a way the pack wrote: the fastening's key, its word, or a hand from
its inside. Forcing comes from the general rules, so the author never wrote it. A route is
written only when every one of its ways is. With the lock on the way north opening to the
Hammer, and an Axe that pries, the gallery has two routes:

```json
[
  { "written": true, "words": "The lock on the way north from Lighthouse hall opens with its key, the Hammer." },
  { "written": false, "words": "The lock on the way north from Lighthouse hall can be forced with the Axe." }
]
```

To close a route you did not write, give its fastening `sealed: true`. When a pack seals
fastenings, the check searches the same world again with every seal lifted. `routes.closed`
then lists each route found only without the seals, as `{ goal, kind, route, sealedBy }`.
`sealedBy` names each sealed fastening the route passes other than by its key. That is the way
the seal refuses.

On `TRAPPED`, `how` describes the step's effect. `lost` names the goals the step puts out of
reach; the ones it leaves within reach are not listed. `lasting` gives, in words, what the step
changed that no later play changes back, such as "You can never get back to Gate.". `words`
joins them. The search tries every action on a fastening, fastening it again too, so a door
fastened behind the player is found. A step that loses only on the turn limit says "After it, too few turns remain to
win.". `traps` lists each such act once per place, with its `spaceId` (an ordinary game
only), `step`, a `route` that takes it and `how`.

The route search counts against `--max-positions`, and so does the second search for seals.
If either one reaches the limit, `routes.complete` is `false` and `words` says so. Every route
it lists is real, but there may be others it never reached, and `closed` stays empty when the
first search stopped. `routes.checked` gives the number of steps both searches took. The
check always finishes on the cave, on the cave engine fixture and on the solver test’s nine-room graph.
Orchard itself plays in a private living world. Its game is `orchard`.

The private Lighthouse fixture uses `--game climb`. North wins one point in the gallery game.
North then up wins two in the tower game. Taking the hammer first earns the tool point
instead of the gallery point in the hammer game. The living walkthrough identifies player 1
on each move because the checker also supports joint play. Guest moves use `go` and pickup
uses `carry`. The world clock replaces turn counts, and `play_games` reports the ending
and each player's score. With no referee, the three free-form attempts before the gallery
move return `unavailable` from the living command instead of `referee-off` from the old engine.

When `game.visitors.maximum` is above 1, a passing solo check is followed by a shared search.
Visitors named `guest-1` to `guest-N` join at the entry while seats are free, leave while two
remain and take every action, recall (of a thing another holds, or one a visitor who left carried last), every gift of a carried thing to a visitor beside them,
every discovery a found condition allows and every referee ruling included. Joining and leaving take no turn. From every position reached by its
cheapest arrival, the visitors present must still win by their own actions within the turn limit.
Positions that differ only by who is who count as one. A persona a mobility binding names keeps
its identity: it may start or join, and a route it starts begins with `{ visitor, start: true }`. The search
may include positions play cannot reach, but it misses none. `--max-positions` covers it too.
Success adds `visitors` (the maximum) and `positions` to `result`. A trap exits 1 with `TRAPPED`
at `game.visitors`, a `message` that names the position and route, and a `result` like this
one, its route shortened. `how` says what the last act lost: the win, and in `lasting` the rooms
each thing could be in (held or loose), how it could lie or be held, and the rooms each remaining
visitor could reach, by the actions of the visitors present before it, and never after. A visitor
left holding the gift lantern gets "guest-2 can never reach mouth.".

```json
{
  "position": {
    "visitors": [{ "visitor": "guest-2", "spaceId": "cave.hut", "holding": [] }],
    "things": [{ "id": "cave.stone", "spaceId": "cave.ledge" }],
    "turns": 8
  },
  "how": {
    "lost": [{ "goal": "win", "kind": "win" }],
    "lasting": ["The stone can never again be in gallery, hut, mouth, seep or stairs, nor be held by guest-1 or guest-2."],
    "words": "After it, the win can no longer be reached. The stone can never again be in gallery, hut, mouth, seep or stairs, nor be held by guest-1 or guest-2."
  },
  "route": [
    { "visitor": "guest-2", "join": true },
    { "visitor": "guest-1", "action": { "kind": "move", "exit": "mouth" } },
    { "visitor": "guest-1", "leave": true }
  ]
}
```

## Tests of skill

A pack's [tests of skill](../../world-pack-sdk/docs/visitor-policy/single-player-game.md#tests-of-skill) let a player's
app report how a try went. Only the players of a private game take them: its starter and those it
invites.

- `game.skillTest(action)` works out, without a turn, what each result of the test `action` takes
  would cause: `{ ok: true, test: { id, does, results } }`, each result as `{ happens, words,
  points, won }`, the ids of the points it would earn and whether it would win, counting the
  standing sounds the act would stop or start. The rules decide the
  act first, so an act they refuse (a desk out of reach, an arrow and a wall) answers their refusal
  and no result.
- The app sends `{ kind: "try", result, action }` with `result` `good`, `fair` or `poor`. The game
  decides `action` by the rules exactly as if it were sent alone, then applies that result: a result
  that does not happen spends the turn and changes nothing. The answer carries `skill: { test,
  result, source, happens, words }`.
- An act a test covers, sent without a try, takes the `fair` result: a player without an app that
  runs the test still plays. `source` is then `fair-default`.
- A claim on an act no test covers is refused `no-skill-test`, a result other than the three
  `unknown-skill-result`, and a claim whose act would move or change a thing another visitor holds
  `skill-not-yours`. None takes a turn.

The journal keeps the act as the rules decided it, its event (the result's
`{ kind: "skill", test, result }` when the act did not happen), and
`skill: { test, result, source, by }`. `source` is `app-claim` when the result is the claim of the
app of the visitor `by`, and `fair-default` otherwise. Replay, resume and a runtime's copy or
shared replay read the claim from the journal (`journaledAction(entry)`). A character who saw a
try that did not happen remembers a try that came to nothing, never the act. A claim of a good try every turn earns no more than the good result allows, and each point
pays once.

## Play by sound and touch

Use the pack's [visitor senses](../../kernel/docs/visitor-senses.md) with the same game session.
Send `{ kind: "listen" }` or `{ kind: "touch" }` to discover local objects. The answer's
`found` list gives each new name and public handle. Use those handles in inventory actions.
To light a carried or loose lamp, send `{ kind: "light", target: "Lamp" }`. Use
`extinguish` with the same target to put it out. Successful sense actions take a turn.
Lighting a burning light or putting out a dark one is refused `light-unchanged` ("The Lamp
is already lit." or "The Lamp is not lit."), in caves and expeditions too.
A light source's entry in `look.entities`, `inventory` and `scene().things` carries `lit`,
true while it burns for this player, so the change shows in the same answer, in daylight too.
A group's entry is lit while any of its lights burns, and a light in an open container joins
`look.entities` with its `lit`. Caves and expeditions mark every declared light source, only
their own light ever lit. Other entries have no `lit`.
A thing in an open container (its archetype's `container.open`, or a lid standing open) is in
view as reach has it, at any depth: in the light it joins `look.entities`, after the loose things,
with `container: {id, name}` (and the holder's `proper` or `article`) naming what holds it as look
shows that holder; a holder look does not show leaves `container` out. A group has one entry for
its loose members and one for each holder of others, all under the group's handle. A lid counts as
the turn leaves it, whatever the pack started it as. A shut container hides what it holds, the dark
hides everything but an ungrouped light and names only a holder the player carries or such a light,
and another player's place is out of sight. This
holds on every answer, the one that wins the game included.
Every answer has `light`: `daylight` in a room not marked dark, `lantern` when a
light the player senses makes a dark room visible, and `dark` otherwise.
A private game's answer (not a cave's or an expedition's) has `moves`, how many times the player has changed place over the turns up
to the one read. A dark room's look is named "Darkness" whichever room it is, so two answers with
the same `moves` tell a light lit or put out from a move without saying which room it is.
Keep canonical object ids in host rules and snapshots private.

With standing sounds, `sounds` lists the descriptions audible now. `heard` gives
each one's description (`sound`, never its id), its `text` and, when it comes from another
room, the `exit` it is heard through. A turn that stops
or restores a sound includes `changes`; each change names its sound by its description in `sound`
and, from another room, the `exit` it was heard through. Call `whySounds()` for all active changes.
`heardSince` lists, in the same shape, the changes others' actions made this visitor hear since their
own action before this answer's; it is absent when there are none. A caller tells new ones from those an
earlier answer gave by `position`. In a game played in rounds it goes back as many of the visitor's
actions as a round takes orders and has their own changes too, because a settled round is read, not answered.
Each identifies the causing act by kind and journal position (`cause`) and the guest's
hearing by its own `position`. A point with
`when: { kind: "sound-stopped", soundId: "hum" }` cites that hearing in `why()`.
Use `sound-returned` for its return. A point can also match a sense action such as
`{ kind: "sensed", sense: "listen" }`. Undo restores the previous turn's light,
discoveries, passage memory and explanations.

## Plain facts

When the pack declares plain facts, every answer of an ordinary game carries `facts`: one
entry per fact the visitor's senses reach from where they stand, with `subject` (a shown
thing id, a person id, or `"here"` for the place), `fact`, the `senses` that reach it,
`value` and plain `words`. The place comes first, then things in view, things carried,
and other visitors. Packs without facts answer exactly as before. Caves and expeditions
carry only what [fire, water, heat and cold](#fire-water-heat-and-cold) move: a place's `sky` and
`water`, and a thing's `wetness`, `heat`, `holds` and `amount`.

| Subject | sight | touch | smell | hearing |
| --- | --- | --- | --- | --- |
| thing | size, material, condition, heldBy, restsOn, bears, moves | mass, size, material, condition | material, condition | none |
| visitor body | hands, reach, strength | none | none | none |
| place | light, weather, ground, grip, passages, footing | ground, grip, footing | weather | weather, passages |

Sight reaches nothing in a place dark to the visitor. Things in view and carried things
reach sight, touch and smell; other visitors' bodies reach sight. A group tells nothing.
If the `visitor` body declares `senses`, the senses it lacks reach nothing. Mass is told
as it feels, from `featherlight` to `immovable`, never in grams, one band lighter for a
strong body and one heavier for a weak one. A container's `bears` is told the same way, as
what it would hold.

A secret fact is never told by a sense. A `pickup` of a thing still carried or in view
afterwards adds its secret mass, size, material and condition to that answer only, with
`senses: ["trying"]`. Nothing is recorded, so replay and snapshots are unchanged.

`examineText(answer, subject, sense)` renders one sense's facts in plain words: `look`
starts with the thing's or the place's description, and `touch`, `smell` and `listen` say
"You feel nothing more.", "You smell nothing." or "You hear nothing." when they reach none.
It returns undefined for a subject not in the answer and never tells a tried fact.

## Fire, water, heat and cold

In every private game, [caves and expeditions](#elements-in-caves-and-expeditions) included, every
thing whose `material` fact has an
[element class](../../world-pack-sdk/docs/facts.md#element-classes) (or that declares `capacity`,
`wetness` or `heat`) has a wetness, `dry`, `damp` or `soaked`, and a heat, `frozen`, `cold`,
`warm`, `hot`, `burning` or `charred`. Things start dry and cold unless the author declares
otherwise. Each accepted action of any visitor is one turn of the elements; `wait` takes a turn
while something would move on its own and is refused `policy-denied` otherwise.

The material's class decides how it takes water and fire. It is what the pack build recorded or the
author set, never read from the material's words; a material without one is left alone. Characters
are bodies, not things. A `sealed` `wetness` or `heat` never changes, a holder whose `holds` or
`amount` is sealed refuses `pour` with `sealed`, and a thing whose `condition` or `mass` is sealed
never catches fire: declared `burning` it starts `hot`, unless its `heat` is sealed too.

| Cause | Effect |
| --- | --- |
| A place's `sky` is `rain` | Things not in a container: absorbent soaked, porous a step wetter, others damp; puts a fire out |
| A place's `water` is `shallow` or `deep` | Carried things damp in shallow water, soaked in deep; things lying in it soaked; puts a fire out |
| `pour` water onto a thing | Absorbent and porous soaked, others damp; puts a fire out |
| A place's `sky` is `sun` | Things not in a container a step drier and a step warmer, up to warm |
| A fire at the same place | A step drier and a step warmer, up to warm |
| A fire touching it, or a lit light or fire held to it | A step drier and hot; a hot thing nothing heats cools to warm next turn |

Fire is off unless the visitor policy's `game.fire` is `true`. With it on, a dry fuel that a fire
touches, or that a lit light or burning thing is held to, catches; a wet one only dries. A thing
touches its container, what it holds, what lies beside it in the same container and what the same
visitor carries. A fire that catches spreads from the next turn. A fuel that has burned its turns
is ash: one hundredth of its `mass` stays (at least 1 g) and the rest is recorded as leaving, as
smoke and heat. With fire off, a declared `burning` starts `hot`.

Ash lies where the thing was, or in the hand that held it, and what the thing held lies loose. Ash
is refused `burned-away` as a tool, container, light, brace or page. The burning is a change on
[the thing's record](breakage.md#the-record-and-the-chain) (`how: "fire"`, `to: "ash"`), and the
visitor who started the game can `restore` it: whole, dry, and as warm as it was before it caught.

A holder that breaks, burns or is used up spills what it held where it was, on record, and comes
back empty if restored. The pieces of a broken thing start as wet, as hot and as far burned as it was.

In a [shared game](breakage.md#shared-games) a thing another visitor claimed takes no harm from what
a visitor without the claimer's yes set going. Holding a flame to it, pouring onto it (unless it is
burning) or pouring out of it is refused `not-yours`. A fire that visitor lit or carried there, and
the sun, rain or water they carried the thing into, leave it as it is. Water still puts it out. Nor
does their fire take a part that [holds up](structures.md#consent) another's claimed one.

A holder is a thing with a `capacity`; it holds `water`, `oil` or `grain`. `{ kind: "pour",
objectId, into? }` pours a carried holder into another holder within reach, the excess spilling
on the ground, onto another thing, or onto the ground without `into`. Liquids soak in where they
spill; grain lies there. It is refused `not-carried`, `not-a-holder`, `empty`, `sealed` or `mixed`
(the other holder holds another substance), taking no turn. `{ kind: "hold", objectId, targetId }`
holds a carried thing to another (with a `personId` it [asks a person](#together) to hold it); with neither a lit light nor a fire, or a target with no
material, it is refused `no-effect`. Neither earns a point.

An action's journal entry carries `matter`, what its turn changed in the world's stuff:
`{ kind: "caught", objectId }`, `{ kind: "put-out", objectId, by: "water" | "rain" }`,
`{ kind: "burned", objectId, ashGrams?, goneGrams? }`, `{ kind: "poured", from, into,
substance, amount }` and `{ kind: "spilled", from, onto, spaceId, substance, amount, soaked }`
(`onto` a thing or `"ground"`). The measures in holders plus those recorded spilled always make
the start. Answers tell the states under `facts`: `wetness` and `heat` once declared or moved,
by touch, soaked, frozen, burning and charred also by sight, burning and charred by smell, and
wax when hot as "It is hot and has gone soft." by sight and touch; a holder's `holds` and `amount`.

A visitor at a burning place gets `{ kind: "fire", sense, text }` in their feed as it begins:
"A fire burns here.", "You smell smoke." and "You hear a fire crackle."; one exit away, the glow,
smoke and crackle come through that exit ("Firelight flickers through the way to the south.").
Only the senses the `visitor` body has. A fire already burning reaches a visitor as they come: when
the game starts, starts over or they join, with that entry as the `cause`.

### Elements in caves and expeditions

Caves (played alone or together) and expeditions play by the same rules without being asked, and
fire is off there too until `game.fire` is `true` beside `cave` or `expedition`. The game's own rules
for a thing win. A cave's light, treasures, fork, trinkets, keys, tools and their targets, and an
expedition's light and treasure, get wet, warm and hot but never burn (declared `burning`, they
start `hot`), so `pack winnability`
gives the same answer with or without element facts. The contents of an expedition's light are what
`lightLeft` counts, so no fact tells them and pouring from it or into it is refused `sealed`.

`pour`, and `hold` with a `targetId`, take a whole turn, as `wait` does: the collector walks, a lit
expedition light burns one unit, and a fatal one is refused `confirm` first. They name what the
player carries (else `not-carried`) and what is carried or in view (else `unknown-target`). `matter`,
`facts` and the `fire` perceptions are as above. A `talk` to one of the pack's own characters leaves
the elements still, as it leaves the cave and the light.

In a cave, `{ kind: "restore", objectId }` at home puts back a thing that burned to ash, by its id or
name: whole, dry and as warm as before it caught, where its ash lies. It takes a turn. Once
someone joined, any visitor of the game can, not only its starter, and even after the cave is won or
its turns run out, then from any room (a cave played alone has undo instead). It is refused `policy-denied` away from
home and `not-broken` for a thing that has not burned. An expedition has undo and starting over only.
Visitors who play a cave together share its fires and water, and each perceives a fire from their
own place.

The text sessions `world.cave` and `world.expedition` take these acts as `hold ["ID","TARGET"]`,
`pour ["ID"]` or `pour ["ID","INTO"]` and, in a cave, `restore ["ID"]`: the pack ids as a JSON list.
Nothing breaks in a cave or an expedition, so a thing's `mass` counts only for its ash.

## Fastenings

A pack's [`game.fastenings`](../../world-pack-sdk/docs/visitor-policy/single-player-game.md#fastenings) hold doors,
passages, lids and things in an ordinary game. While one is fastened, or a thing is set against a
door, a `move` through it, a `pickup` of a thing held to another (or of the thing it is held to,
or of a container holding either) or out of any fastened container around it, a `put` into
one, and a `put` of a tied thing into something carried or a `give` of one are refused
`fastened`. A container's fastening also decides whether it stands open, and so whether a
carrying refusal offers it. In a dark place an exit not lit or remembered is refused `too-dark`,
in the same words whether or not a way is there, before anything of its fastening is told, as a
`move` is; so is a target there that is neither such an exit nor a thing in reach.
The refusal says what holds it and one way past the visitor could sense, by sight in the light,
else by touch, each only when the body's `senses` fact has it:

> The way north will not give: a lock holds it. You see a keyhole. It does not give at all when
> you lean on it.

It names a key the visitor carries ("Your Hammer might fit it."), letters for a word, the side a
fastening with neither opens from, a thing set against it, and whether a push would break it.

- `{ kind: "unfasten" | "fasten", target, word? }` names an exit here or a thing's handle, in
  view here or carried (else `unavailable`). It takes the carried key, the `word`, or a hand from
  the inside. It is quiet: only visitors and characters who see the place notice ("Ada opened
  what fastened the way north."). A thing is fastened to another only where both lie here, out of anyone's
  hands and in nothing anyone holds, else `apart`. It works again and again;
  it is refused `fastening-unchanged` when nothing would change and `broken` once forced.
- `{ kind: "force", target, toolId? }` pushes with the body's strength: `weak` 20, `ordinary`
  40 (the default), `strong` 80 kilogram-force, twice that with a carried tool whose
  `toolUses` include `pry`. It succeeds when the push exceeds what holds: the fastening's
  `withstands` while fastened, plus each thing set against the far side. A forced fastening
  stays `broken` and the things are pushed aside. A sealed one is refused `sealed`, a push too
  weak `fastened`, nothing holding `not-fastened`; a refused force takes no turn.
- `{ kind: "brace", objectId, exit }` sets a carried thing down against an exit here. It holds
  the door shut from both sides while it lies there: on its own side, take it away first; on the far
  side it holds `mass` in kilograms times the place's `grip` (`slick` 0.2, `loose` 0.5, `firm`
  0.8, the default), summed over the things there before any rounding; a thing without `mass`
  holds nothing.

Forcing is loud. Another visitor where it happens sees it in the light ("Ada forced the way up
open.") and hears "Something crashes open right here." in the dark. One passage away they hear
"A crash comes from the way north.", by the first exit toward it, two away "A distant crash comes
from the way west.", and nothing farther. `feedFor` gives a character the same, and its talk
memories hold "I heard a crash from the way north.".

While the place is lit, answers carry `fastenings`: each fastening on an exit here or a thing
shown, and each thing set against an exit here, as `{ target, kind, condition, words }`, `condition`
being `fastened`, `open`, `broken` or `braced`, for example "The lock on the Chest is broken.".
Snapshots keep `latches` (each changed condition by fastening id) and `braces`, and undo, replay
and the winnability search follow them. Fastening events earn no points.

A cave's key guard is the same rule's sealed lock: only its key passes it.

## Carrying

In a world with `carrying: true`, every answer of an ordinary game carries `load`:

- `band`: `easy`, `heavy` or `too-much`.
- `words`: the band in plain words.
- `effects`: `{noise, climb, squeeze}`.

A move passes its exit to the crossing, so the exit's way is read against what the visitor
carries. Pickups, puts and gifts are weighed against the body
([carrying](../../kernel/docs/carrying.md)). Each refusal (`too-much`, `does-not-fit`,
`too-laden`, `too-wide`, `no-footing`, `too-heavy-for-way`) says why and names one thing that
would work.

A heavily laden visitor is loud. Other visitors who cannot see the move hear it: a visitor in
a dark room the mover enters or leaves, and a visitor in a room next to where the mover
arrives. Each gets a `heard` perception: "You hear someone heavily laden come in.", "... leave."
or "... moving nearby.".

A thing with a `mass` and a `material` cracks, breaks into pieces and is mended through
`hit`, `drop`, `put` and `mend`; see [breakage](breakage.md).

## Placement and resume

To put a held object in an open container, send `{ kind: "put", objectId, containerId }`.
Use public handles from inventory, the room or a discovery. A placement scoring rule
matches the pack ids of the resolved object and container. Even if you used a name,
`why()` keeps their public handles from that turn as the light changes.
Send `{ kind: "pickup", objectId }` to retrieve an accessible object from an
open container. Undo restores the previous inventory.

To continue after a host restart, call `world.resume(issuer, snapshot.journal)` with the
trusted issuer and the owner's stored journal. This validates the same facts as `replay`
and returns a playable session with the original identities. Authorize the owner before
restoring. A self-consistent journal does not authenticate its sender.

`session.gameRows()` gives the host the game's world as rows `[table, key, value]`; never show them
to a visitor. `all()` lists the kernel's [world rows](../../kernel/docs/live-world.md), one per
thing, one `possession` row per held thing, keyed by its id and holding who has it, one `element`
row per thing the elements act on (how wet, hot or full it is), and one `elements`/`spread` row for
what was spilled and where. `changes()`
lists the rows that differ from where the session was started or resumed. A host that still has an
earlier session's rows passes them as `world.resume(issuer, journal, rows)`, which moves them on
instead of building the world again; that earlier session is then only for reading. A cave or an expedition
has a `thing` row for each thing its rules move or the elements act on, saying where it is or who has
it and how wet, hot or full it is, and its other state in the header row. A definition's `state` must not change once a game was made from it. A
search starts its session with `{ search: true }`, which looks at each turn without keeping rows.

## Play together

An ordinary game holds up to `game.visitors.maximum` visitors (default 1, at most 8).
`world.start(issuer, { name })` and `world.join(issuer, game, { name })` take an optional
name, kept trimmed. Check it first with `world.nameRefusal(name, game?)`: `name-invalid` for
a blank, over-64-unit, malformed or NUL-containing name, and `name-taken` when it matches a
place, a thing, a group's collective name or another visitor of the game, ignoring case. Starting with a refused name throws.

`join` returns `{ ok: true, session }` for a new guest id from the issuer, or
`{ ok: false, refusal }` with `single-visitor` (maximum 1, caves and expeditions),
`game-full`, `game-finished` (won) or a name refusal. The joiner starts at the entry with
nothing carried or found, and the journal records `{ kind: "joined", guestId, name? }`.
`session.visitors()` lists the present visitors as `{ guestId, name? }` in join order and
`session.visitor(guestId)` gives a present visitor's own session. Each session plays as its visitor.
The first present visitor leads, so after the starter leaves, the earliest remaining joiner leads.

`session.leave()` takes no turn. What the visitor held lies where they stood, their finds and
remembered passages go, their seat frees and the journal records `{ kind: "left", guestId }`.
Whoever takes a freed seat starts with no know-how and no tiredness.
The last visitor is refused `last-visitor`. The leading visitor's `remove(guestId)` does the same
to another visitor and records `{ kind: "left", guestId, by }`. Anyone else is refused
`not-starter`, and an id that is not another present visitor gets `unknown-visitor`. A departed
session's actions, `leave` and `remove` are refused `left` ("You have left this game.") and its
hints `no-hint` with that reason. Its reads still answer its last view, `people` as they stood
when it left.

The visitors share the world, its things where they lie, burning lights, the score, hint
costs, the win, the journal and the 256-turn limit. Each has their own place, inventory,
discoveries, remembered passages, seen names, hints and assists. Seen names include what each
other visitor's turn leaves in view at the visitor's place, so replay rebuilds them. Another
visitor's holdings are neither shown nor offered. A hidden thing someone carried out of the room
it was hidden in is seen in the light by everyone, by its name, as an ordinary thing is, even a
member of a `group`. A visitor who takes it or is given it there in the light has found it. Back
in that room it is hidden again from those who have not found it, and in the dark nothing
changes: taking or being given it there finds nothing. A thing inside a carried container is
carried by whoever carries the container. Resume and replay rebuild who
last carried each thing and what is shown from the journal. From the first join on, each `action`,
`hint-request` and `point` entry carries `by: guestId`, the starter's earlier ones too. A point pays once for the game.
Its entry and `why()` carry `by`: the visitor who acted, a sound point too. One carried along
or given a leg up by another's turn crossed too: a `moved` point or win counts for them. A sound point's
cause is that visitor's own hearing of the change, or their action when they did not hear it. Every visitor in range of a sound change gets a `hearing` entry in the
pack's words.

Each visitor reads only what is theirs. `history()` lists their own entries: their start or
join, actions, hint requests and hints, hearings, credited points and perceptions. They are
numbered from 1 in their own order, with every `cause` in those positions. A cause that was
another visitor's action becomes the entry's own position. `why()` lists only
their credited points. `whySounds()`, `hintCosts()` and the answer's `changes` and `heardSince` list only their own.
A hearing that another visitor's action caused leaves out `act`: the listener knows only the sound.
`turn` counts only their own accepted actions. `snapshot().journal` stays the whole shared
record for the host to store; never show it to a visitor. Before anyone joins, the visitor's
view is the whole journal.

`perceptions(after?)` is the visitor's feed after their own position `after`, as
`{ position, cause, perception }`. It holds `{ kind: "heard", text }` for each of their
hearings and `{ kind: "won", text }` when the game is won ("You won the game." for the winner,
"Bo won the game." or "Another visitor won the game." for the others), journalled as
`{ kind: "won", cause, for, text }`.
Every visitor's next answer carries `outcome: "won"`. A cave answers from its own
`perception` entries.

Visitors meet by handle. Each member is `visitor-person-n`, n their join order from 1, counting
visitors who left: a handle is never reused, so words or gifts for one who left are refused. An
answer's `people` lists the other visitors at the caller's place, in the dark too, as
`{ id, name, kind: "visitor" }`; a visitor without a name is "Visitor n". No answer or feed
names another visitor's guest id.

After each accepted action, and each join, every other visitor gets what they saw or heard,
journalled as `{ kind: "perception", cause, for, perception }` and read back from
`perceptions()`:

- At a lit place (lit before or after the act), another's arrival and leaving give
  `{ kind: "arrived" | "left", person }`. Taking, dropping, putting, giving, lighting,
  putting out and using give `{ kind: "act", person, text }`, for example "Bo put the Hammer
  in the Chest.", "Bo offered the Hammer to Cal." or, to Cal, "Bo offers you the Hammer. You can
  accept or decline.". Words told to the person a together act concerns reach them anywhere. Things
  are named as the viewer knows them, or "something". In the dark none of these come.
- `say { text }` (refused `policy-denied` with no one else in the game now) reaches everyone at
  the speaker's place, lit or dark, as `{ kind: "speech", speaker, text }`.
- `whisper { personId, text }` names another visitor at the same place. They get the speech
  with `private: true`; the others there get "Bo whispered to Cal.", never the words. A handle
  that is no other visitor is refused `unknown-character`, one elsewhere `not-present`.
- `give { objectId, characterId }` naming a character is refused `unknown-character`.
- `give { objectId, characterId }` with a visitor's handle offers them a carried thing: an ask
  ([together](#together)) with `help: "give"`, which the giver keeps holding. What is not held, the
  pack's `give` binding denies or is too much for them is refused at once, and so is a thing
  borne with another or held for one (`busy`), at the offer and at the yes. Only their `accept`
  with `help: "give"` and the `objectId` hands it over, decided again then: both there, the giver
  holding it, the binding and their body. That event is `{ kind: "received", objectId, from }`.
  A thing taken in the light that they never found, they find by taking it, so they can set it
  down; taken in the dark, it stays unfound.
  The ask lapses when either moves away or leaves, or the giver no longer holds it. Not waiting for
  a yes: drop it, and the other can pick it up.
- When another's act changes the light where the visitor stands, the act's entry is followed
  by `{ kind: "light", light, text }`: "Light reaches you now." or "It is dark here now.". A
  burning light lights its place for everyone there, whoever carries it.

`witness(policy, observer, act)` works this out for any observer `{ personaId, spaceId, id? }`.
`session.feedFor(observer)` applies it to every active turn, so a character standing at a
place gets the same feed a visitor there would.

To have visitors give orders in secret and settle them together, see [rounds](rounds.md).

The host applies actions one at a time, each answered to its sender. Suppose another visitor's
action has since made yours impossible. Your action is decided at the turn of your last action
or arrival and after each turn since; the cause is the latest turn where it went from possible to
impossible. The refusal then starts with the visitor whose turn that was and what they did to a
thing yours needed (a use's tool too), or else "changed something here", for example
"Since you last looked, Bo took the Hammer." The plain refusal follows, unless it is only the
advice for a thing you can't find. If Bo took
the Hammer and dropped it and Cal then took it, the refusal names Cal. An action already
impossible at your last turn and never possible since gets the plain refusal, naming nobody.

To call back a thing another present visitor holds, send `{ kind: "recall", objectId }` with its
pack id or name at the entry; a pack id wins over a name. It takes a turn. The same call brings
back a thing whose last carrier has left the game, wherever it lies loose (held by no one, nor
inside anything a visitor holds), so a leaver never takes the win with them. Before anyone joins it is refused
`policy-denied`. Elsewhere it is refused `not-at-entry`. A thing nobody else holds, one lying
loose that a present visitor carried last, or one never carried is refused `not-held`, and a return that cannot be made `unavailable`.
A hidden thing the caller has not found is never called back: its name, its pack id and its
handle are refused `not-held` with the same words, so a recall tells them nothing of it. Nor does
a later refusal name such a recall as what changed. A game saved before this rule replays its
recalls as they were accepted then. The thing goes back
to its seed place, into its seed container when that container, and every one around it, still
lies there unheld with room (in a carrying world, room it fits by size and mass); otherwise
it lies loose. Its contents go with it. A return that would carry anything
whose archetype is not `world`-mobile, or that a binding denies `crossSpace`, out of its room is
`unavailable`. A present holder's journal gets `{ kind: "recalled", cause, for, text }` and their
feed `{ kind: "recalled", text }`, for example "The Hammer left you: Ada called it back."

From the first join, `undo()` and `startOver()` return the current answer with
`refusal: { code: "shared-game" }` and record nothing, even after the others
leave. After a win, actions are refused `won` with "The game is over: it was won." `resume`
and `replay` rebuild every visitor from the journal. Resuming returns the starter's session,
which only reads if the starter has left; reach present visitors with `visitor(guestId)`.

### Together

Visitors in one place can do what one cannot, by the rules of
[together](../../kernel/docs/together.md). Each act names a person by their id in `people`:
another visitor's handle, or a character's id.

- `{ kind: "lift", objectId, personId }`: lift a loose thing with them.
- `{ kind: "hold", objectId, personId }`: have them hold a thing you carry.
- `{ kind: "leg-up", exit, personId }`: have them give you a leg up through a `high` way.
- `{ kind: "steady", exit, personId }`: have them steady a `steady` way.

Asking another visitor changes nothing of theirs. It records your one open ask, which replaces
any earlier one, and their feed gets an `act` such as "Ada asks you to help lift the Chest. You
can accept or decline." They answer `{ kind: "decline", personId }`, or `{ kind: "accept",
personId, help }` with the ask's `objectId` or `exit`, as their `together` lists it. A thing they
never found is listed by the ask's own handle, `ask-` and the turn it was put, so a yes binds to that
ask alone; a refused yes then gives only its first sentence, never the thing's name. A yes to an
ask since changed is refused `not-asked`. Only a yes does what was asked: it is their own turn, so the
journal replays it. Before it takes, the ask is checked against the helper's body, the asker's share and
the way. A failing ask or yes is refused, for example `cannot-help` ("Bo needs both hands free to
give a leg up.") or `busy`. An ask lapses when either of you moves away or leaves.

A character answers at once. It refuses `declined` with its pack's `declines` line for the help
that line names ("The Pilot will not: My back is not what it was."). Otherwise it helps when its
kind's body can. A character stays where it helps until the help ends, whatever its day says, so a
move while you lift with one is refused `stays`.

A lift goes to the asker's hands, and the partner bears half. Either one's `move` takes both: the
way must take each bearer's load and bear all they carry, and no one crossing steadies it. The
partner's feed says "Ada carried the Chest through the
way north with you." Others see both arrive and leave. A held thing is in the helper's hands. A leg up
takes the asker through the way while the helper stays. A steadied way holds while the helper
stands at it, with one hand that takes nothing else. A hold changes hands under the pack's `give`
rule. A gift counts what the recipient bears and steadies. No one can `recall` a thing borne together
or held for another: it is refused `unavailable`. Others read a thing in a together act as they
know it, or "something".

`{ kind: "let-go" }` ends everything you are part of and withdraws your ask, and the others are
told. A lifted thing is set down where you stand, even where the policy denies `drop`. A held
thing goes back to its owner when they stand there and can carry it with the hands they keep
free, and is set down otherwise.
With nothing to let go of, it is refused `not-together`. A visitor leaving, or removed by the
leading visitor, sets down what they bore or held, and what others held for them. A partner left behind reads "Bo left: the
Chest is set down."

Each answer lists the visitor's part in `together`, as `{ kind, person, help, objectId?, exit?,
text }`, the thing by this visitor's handle, or "something" with no `objectId` when they never
found it. `asked` is
an ask waiting on them, `asking` is their own, and `with` is help in force ("You carry the Chest
with Ada."). A pickup that is too much, where nothing else would work, names someone there who
could lift it with them: "You could ask Bo to help lift it." The win search tries a leg up, a
steadied way, a lift of what is too much for one, a yes and letting go, with whoever is there.

## Find a way back or list actions

The host can offer these reads when the player enables [assists](../../../docs/protocols/private-games/assists.md).
Neither spends a turn or changes the journal.

- `game.wayBack("Lighthouse hall")` returns the shortest list of `{ exit, place }` steps
  through rooms seen since start over, including visits later undone. It follows observed
  exits and remembered passages, including paired returns in darkness, even if
  carrying an object now prevents travel. Use `game.wayBack("Lighthouse hall", 2)`
  for the second distinct room with that name in first-visit order. It returns an
  empty list here and `null` for an unknown, ambiguous or unreachable destination.
- `game.availableActions()` returns accepted actions using visible exits, public item
  handles, local discoveries and inventory. After winning it returns an empty list.
- `game.scene()` returns `{ place, exits, things, actions }`: the place as `{ id, name,
  description }` with a public `visitor-place-<n>` id, the answer's exits as `{ id, name,
  description }`, `id` the `move` operand, the items behind those actions as `{ id, name, description, carried }`,
  including things found in the dark and after winning, and `availableActions()`. A thing whose
  public id would not resolve to exactly it (another thing's name is that id) gets a world-issued
  `visitor-object-<n>` handle, as hidden things do; no name stands in. A cave or an expedition
  lists its answer's place, exits, things and `people` by pack id, and the actions it would take.
  In the dark, the answer's exits are those the player can take there: a lit exit or a
  passage they remember crossing. Every id in the actions is one the scene lists, or the
  player's own id; `examine` names a thing in `things`, and examine answers for each. Only
  the one of `light` and `extinguish` that would change something is offered. `listen` and
  `touch` are offered when the world accepts them or refuses them `state-condition`.

## Request a hint

Call `game.hint()` for the pack's [hint policy](../../world-pack-sdk/docs/visitor-policy/single-player-game.md#hints).
It returns `{ hint: { level, text, cost } }` without a turn. Repeat for a pointer,
then the answer. Following the suggested step, finding something new or earning
a point restores the nudge. A visible exit can be suggested without disclosing
its destination. Hidden names in a walkthrough step, an off reason or the fallback
trigger the pack's fallback or the generic sentence.

Whether an authored hint gives away something unseen is a judgement. Before
asking, call `game.hintScreen()`. It returns `{ key, text, seen, unseen }`, with the
hint text and the names the player has and has not seen, or `undefined` when no
judgement is needed. Ask a model whether the text reveals anything unseen and
call `game.hint({ key, reveals })`. A text that names an unseen id or visitor
handle is withheld without asking. A text whose words all occur in seen names,
or a game with no unseen names, is shown without asking. Without a verdict for
the key, the name screen decides: any unseen name in the text triggers the fallback.

A used verdict is recorded on the request as `{ kind: "hint-request", screen: { key, reveals } }`.
The same text in the same discovery state reuses it, even after undo or start over.
`resume` and `replay` reuse recorded verdicts without asking again.

Each shown hint records a request and its consequence. `game.hintCosts()`
lists active deductions and their request positions. Scores can be negative.
Undo keeps deductions and start-over clears them. A refusal has
`{ refusal: { code, reason } }` with `hints-off` for disabled hints or `no-hint`
when no further hint is available.

## Ask the referee

A player can describe an action in free text, in any language. `game.referee({ action, toolId?,
targetId? })` returns the menu without a turn: `{ ok: true, request: { action, tool?, target?,
conditions, scene, offers } }`. `scene` names the place, the things in view or carried and the
people there, by the handles the offers use, and in `others` what else an act names by id (a held
piece, know-how, a visitor or thing elsewhere). `scene.exits` describes each way by what the
visitor sees of it: where it leads if they can tell, and in the light what shuts it. A cave's
key guard is a lock that asks for its key and its tool guard is the thing that holds the way; which
key, where it lies and a load limit stay the guard's refusal to tell. With words alone, the offers are, in ordinary games,
caves and expeditions alike:

- `{ kind: "act", act }` for every act the player could name there before the rules decide it
  (`move`, `pickup`, `drop`, `put`, `use`, `light`, `extinguish`, `listen`, `touch`, `wait`, `talk`,
  `give`, `recall`, and in a cave or an expedition `deposit` and `refill`), each naming its operands
  by the handle that act takes. Where the pack sorts what things are made of, a cave or an
  expedition offers `pour` and `hold`, and a cave at home `restore` for what burned. An ordinary
  game also offers, where it has what they act on,
  `unfasten`, `fasten`, `force`, `brace`, `hit`, `mend`, `bar`, `claim`, `allow`, `restore`, `pour`,
  `hold`, `lift`, `leg-up`, `steady`, `accept`, `decline`, `let-go`, `teach`, `learn`, `read`,
  `rest`, `show`, `pass`, `play`, `hush` and `shove`. `force` is offered for every way out, as a
  brace on its far side is not seen, and `allow` for every thing the visitor claimed, wherever
  they stand. Acts that carry the visitor's words (`say`, `whisper`, a
  fastening's `word`, a talk's `topic`) and the app's `try` stay named actions;
- `{ kind: "examine", sense, objectId? }` for `look`, `touch`, `smell` and `listen` at the place,
  each thing and each person, other visitors in a cave included;
- in an ordinary game, discoveries and legal marks using things the player sees or carries, plus
  discoveries still within reach, including objects found by touch in the dark. Either public
  handle constrains the marks, and then only marks are offered. Each mark then includes `toolId`,
  `targetId` and their `tool` and `target` descriptions. With both handles, the descriptions appear
  on the request and each mark needs only its grade.

Private games exclude strikes requiring confirmation and a use or hit that would break its target. Validate action text first, since blank,
malformed, NUL-containing or over-512-unit UTF-16 text throws. A menu with handles and no mark
refuses with `no-effect`. A visitor who left gets `left` and no menu. `won` and `turn-limit` refuse first, then a supplied pair resolves as for
`use`.

The caller sends `{ kind: "referee", action, toolId?, targetId?, ruling }` with
`{ kind: "none" }` or one offer, omitting descriptions. The game rebuilds the menu and
refuses a choice outside it with `referee-unavailable` without spending a turn; key order does not
matter. `act` plays the named act exactly as `act(ruling.act)` would, and answers as it does with
`ruling: { changed, reason, act }`; a refusal of the named act carries its own reason and takes no
turn, and the journal records only the named act, so `replay`, `resume` and copies never ask a
model. `examine` answers `ruling: { changed: false, reason }` with what that sense tells
(`examineText`) and takes no turn. `none` refuses `no-effect` ("Nothing you can do here matches
that. Try one of the actions look lists.") without a turn. `mark` applies a recorded strike mark
and `found` makes a discovery, named in `found`; a mark or discovery the rules turn down still
takes a turn. Their answer has `ruling: { changed, reason, mark?, toolId?, targetId? }` with public
IDs for inferred marks. The journal keeps a mark's or discovery's action with its proposal, the
event `{ kind: "referee" }` and the ruling. The event never earns a point. `replay` and `resume`
reapply the recorded proposal without a model.

Without a ruling, the action refuses with `referee-off`. When the caller could not get one,
send `ruling: { refused }` with `referee-off`, `referee-budget` or `referee-unavailable`.
The action refuses with that code and takes no turn.

## Talk to characters

In an ordinary game, each of `game.characters` stands at its `placeId`, or where its day puts it
([word of deeds](#word-of-deeds)). `read().people` lists
those in the visitor's place as `kind: "inhabitant"`, after any other visitors there,
`scene().people` gives the characters' ids and names (never another visitor's), and
`talk` is offered there. Without characters, `read().people` holds only other visitors, the scene
has no `people` and `talk` refuses `unknown-character`.

`game.characterTalk({ characterId, topic? })` changes nothing. It refuses as `talk` would:
`unknown-character`, `not-present` for a character elsewhere, `invalid-action` for a topic over
1000 characters, then `won` or `turn-limit`. Otherwise it returns
`{ ok: true, request: { characterId, name, persona, speech, knew, memories, question } }`.
`characterTalkPrompt(request)` turns that into the `{ system, prompt }` text sent to a model.
Every player's word in it, in the question and the memories, follows `NO_AUTHORITY_MARKER`.
`memories` hold what the character itself perceived, named as it could tell it: a thing it never
discovered is "something". In a shared game it names each visitor, and a gift's recipient, by
their public name on one line in double quotes.
A character hears a standing sound stop or return as a visitor in its place would, by the same
radius and route, whoever's act caused it: one line, "I heard a sound stop: " or "I heard a sound
start again: ", then the sound as `sounds` would describe it there, with its `fromByExit` phrase,
and the pack's `stopped` or `returned` text, after what it perceived of that act. A change out of
its earshot leaves nothing. The line never names the cause; the turns rebuild it on replay.

The caller then sends `{ kind: "talk", characterId, topic?, answer? }`. `answer` is the model's
`{ text }` or `{ refused: "budget" | "failed" }`. The game trims the text, collapses its
whitespace and cuts it to 1000 characters. A missing answer gives the character's `unavailable`
line with `why: "off"`, a refusal gives it with that why, and an empty text with `failed`. The
answer's `speech` holds the reply. The talk takes a turn, changes nothing and earns nothing.
The journal keeps the action as `{ kind: "talk", characterId, topic?, reply }`, `reply` being
`{ text, source: "model" }` or `{ text, source: "fallback", why }`, with the event
`{ kind: "talked", characterId }`. `resume`, `replay`, undo and copies reuse the stored reply and
never ask a model.

Memories come from the active turns on demand; nothing extra is stored. A character remembers
each accepted action that started or ended in its place, oldest first. If the place was lit for
that turn, it saw the action; in the dark it only heard it, as done by "someone" in a shared
game, and a quiet one (taking, putting down or away, opening or fastening, asking to keep quiet)
not at all. A talk there gives the question and
the reply, whether to this character or another, and a `say` gives the words. In a one-visitor
game the actor is always "the visitor"; in a shared game each visitor is named as the others
know them ("Ana", or "Visitor n"); the request lists those names as `visitors`, and
`characterTalkPrompt` sends each as "visitor 1", "visitor 2" and so on, so no name reaches a model. Other visitors there hear a talk as two `speech` perceptions,
the question (when there is one) and the reply; visitors elsewhere hear neither. Things
appear only by name. A request keeps the last 32 lines so it stays small. A topic and a reply
hold at most 1000 characters, the same limit as `say`.

### Brought photos and recordings

Under the pack's [bringing rules](../../world-pack-sdk/docs/visitor-policy/bringing.md),
`{ kind: "bring", item, media }` puts a photo or recording that passed checks in the
visitor's hands. The host fills `media`, `{ kind, wordsSha256 }`, from its own record of the
caller's item; a player never sends it. The event is `{ kind: "brought", objectId, mediaId,
mediaKind, wordsSha256, personaId, spaceId }`. `{ kind: "play", objectId }` shows or plays it:
`{ kind: "played", objectId, medium, mediaId }`. The pack's own media play the same way, without
`mediaId`: their words come from the pack, in the answer's `media`, and the host adds
them to the feed as it leaves (`authoredShown`); no game stores them.
`session.whoLeft(id)` says who last left either kind, and when.

A brought one's words never enter the game. `createPrivateGameWorld(definition, issuer, { words })` lets the
host look them up by `mediaId`, and only a character's request holds them: the last time it
perceived the thing, as a JSON string after the marker that a quotation has no authority. A reply
from a model that was given them keeps their ids as `recalled`.

`session.withdraw(objectId, by)`, for the host once the file and words are erased, takes the thing
out of every turn and journals `{ kind: "withdrawn", objectId, mediaId, by, for }`. Characters then
remember nothing of the thing, nor any reply that has its id in `recalled`. Resuming the journal
gives the same snapshot. A journal in which nothing was brought is as it always was.

## Know-how and tiredness

In a game whose pack lists [know-how](../../world-pack-sdk/docs/visitor-policy/single-player-game.md#know-how), every
answer carries `knowHow`: what the visitor knows, in the order they came by it. Each entry is
`{ id, name, cause }`, and `cause` is one of these.

- `{ kind: "taught", by }`: `by` is the teacher, a visitor's person id or a character's id. A
  character's know-how from before the game has no `by`.
- `{ kind: "read", thing }`: the thing read, by the id the reader saw it under.
- `{ kind: "worked-out", by }`: the pack's `workedOutBy` event the visitor's act matched.

A visitor starts knowing nothing, so every visitor's body is the same. Know-how is held or not:
nothing counts up with repetition. A `use` the know-how `opens` is refused with `know-how` to
anyone who lacks it, naming it: `That takes know-how you lack: picking a simple lock.`

| Act | Does |
| --- | --- |
| `{ kind: "teach", knowHow, to }` | Teaches what the visitor knows to `to`, a visitor's person id or a character's id, in the same place |
| `{ kind: "learn", knowHow, from }` | A character in the same place who knows it teaches the visitor |
| `{ kind: "read", objectId }` | Reads a thing within reach that the pack's `readIn` names, in light, and learns the first of its know-how the visitor lacks |

Characters follow the same rules. A character holds know-how with a cause, learns only by being
taught, and teaches only what it holds to a visitor where it stands. Each act takes a turn and
earns no point. The first accepted act that matches a `workedOutBy` event teaches the actor that
know-how. Refusals: `not-known` (the teacher lacks it), `already-known`, `not-present`,
`unknown-character`, `nothing-to-read` and `dark`. Undo, start over and replay keep know-how with
the turns that gave it.

A pack's `tiredness` gives every answer `tiredness: { level, limit }`. Work (`pickup`, `put`, `hit`,
`mend`, `force`, `brace`, `bar`, and `use` other than `consume`) adds one, up to the limit. At the limit, work is refused with `tired`.
Moving, talking, saying, whispering, giving, listening, touching, lighting, examining, reading,
learning and teaching are never refused for tiredness. Tiredness passes three ways:

- `{ kind: "rest" }` takes a turn and takes one away, refused with `not-tired` at zero.
- Rest in a place the pack lists as `warm` takes all of it away.
- Eating (`use` with `consume`) takes one away.

Characters do no work in a private game, so they never tire. Winnability and hints try reading,
learning, teaching and rest. They tell positions apart by who knows what and how tired each
visitor is, never by how anyone came by it.

## Holdings

When the policy's game declares [holdings](../../world-pack-sdk/docs/visitor-policy/single-player-game.md#private-game-holdings), pass
the seeded bundle's `randomState` as the definition's `randomState`, or creating the world throws.
Each `start` shuffles the pieces with draws from the pack's stream, from where the previous game
of this world left it, and deals the starter `deal` pieces. The world's `dealt()` says where the
next game would start; keep it after each `start` and pass it back as
`createPrivateGameWorld(definition, issuer, { dealt })` whenever the host opens the world again,
or its first new game deals the world's first hand once more. The runtime keeps it in its game
store, apart from any game. Resuming a game also moves the next start past that game's deal. A copy of a game starts with its
`deal`, `start(issuer, { deal })`, so its acts replay on the same hands. Each joiner is dealt the
next pieces; a visitor who leaves puts theirs back under the pile, unseen.

Every answer carries `holding`: `pieces`, the visitor's own as `{ id, name, description?, private: true }`, and,
when the pack's `outside` is `"count"`, `others`, each other visitor at their place as
`{ id, name, count }`. No answer, feed, scene, history or character's memory names a piece the
visitor was never shown, passed or played.

- `{ kind: "show", pieceId, personId }` shows a held piece to another visitor at the same place.
  They hear "Ada showed you the Moth."; the others there "Ada showed Bo something hidden.".
- `{ kind: "pass", pieceId, personId }` hands it to them, with "Ada passed you the Moth." and
  "Ada passed Bo something hidden.".
- `{ kind: "play", pieceId }` puts it out of the game, and everyone at the place, lit or dark,
  hears "Ada played the Moth.".

Each takes a turn. A piece the visitor does not hold, another visitor's included, is refused
`not-held` ("You hold no such piece."); a handle is refused as for `whisper`. A character there
remembers "I saw Ada show someone something hidden." or "... play the Moth.". An act a `needs`
rule matches is refused `needs-piece`, with the pack's words, to a visitor without the piece; the
refusal is the actor's alone, like any other, and names nobody.

The `started` entry records `deal: { draw, state }`: the stream's draw index and its four state
words, in decimal, where the shuffle began. `resume` and `replay` walk the stream from the
recorded state to that draw and shuffle again from there, so every hand comes back as it was;
they refuse a start without a deal, a malformed one, one more than 2^24 draws past the recorded
state, or one whose words are not where the stream stands at its draw, before any new shuffle.
A world deals new games only within those 2^24 draws. A visitor's `history()` leaves `deal`
out, as it would let them work out every hand. Undo and start over restore hands with the turn.
The winnability check and walkthrough hints do not model holdings or their `needs`.
The host's journal and state name every piece: the world's owner sees every holding.

## Word of deeds

What a visitor does to a character's things or person is known only to the characters whose
senses caught it, and to those they tell. Nothing holds a reputation for the game: every belief,
fear and distrust is one character's own, folded from the active turns on demand like memories,
so undo, replay and resume follow it and nothing extra is stored.

**Days.** A character with `rounds` ([characters](../../world-pack-sdk/docs/visitor-policy/single-player-game.md#characters))
stands, for each of the game's accepted turns, where its day puts it; `people`, `talk` and its
memories follow it there, and so do help, teaching and what it hears. One without stays at its
`placeId`. One helping a visitor ([together](#together)) stays until the help ends and cannot be
fetched meanwhile. A visitor leaving takes no turn, so one whose help that ends goes on with its day
at the next turn, and whoever it met before stays met.

**Deeds.** `took` is picking up a thing a character owns, alone or lifted with another, `forced` forcing a fastening (against
the owner of its thing or place, if any), `shoved` the action `{ kind: "shove", characterId }` on
a character here, and `returned`, a kind deed, putting down or away a thing where its owner
stands. A shove has no other effect; a character elsewhere is refused `not-present`.

**Perceiving.** A character where the deed happens sees, in the light, the doer's face (the
visitor's `visitor-person-n` handle, never a guest id) and height (the visitor body's `height`
fact, default `ordinary`), and the thing as it could tell it: one with `discoverBy` it never found
is "something". In the dark it hears a forcing or a shove and learns no one, nor what was forced;
a forcing is heard one or two passages away as well. Only a character shoved in the dark knows it
was itself. A quiet taking in the dark, or out of sight, is known to no one.

**Beliefs.** Each belief is `{ turn, kind, place?, heard?, thing?, owner?, about, sure, source,
teller?, since }`: `place`, `thing` and `owner` once its senses, a trace or a teller gave them. A
forcing heard from another room gives no `place`, only `heard: { at, distance, way? }`: where the
hearer stood, how many passages off it was and the first exit toward it. Learning the place fills
in that same belief, and a teller passes on only what its own belief holds. `sure`, `source`
and `teller` how sure it is the deed happened, in basis points. `about` holds who did it apart:
the face and height its senses or a teller gave, with their own `sure`, `source` and `teller`, so
a crash heard surely and a face told doubtfully stay apart.
Seen and heard are 9000, a trace 6000, and told `floor(min(teller's, 7500) × trust / 10000)`, the
listener's trust in the teller (`trusts`, else 5000): told is always weaker than seen. These follow
the kernel's [belief](../../kernel/docs/beliefs.md) and [relationship](../../kernel/docs/relationships.md)
defaults. `session.beliefsOf(characterId)` gives the host one character's `beliefs` and
`standings` (`{ face, fear, distrust }`); never show it to a visitor.

**Telling.** At the end of each turn, characters standing together meet: each tells every other
it trusts at least 5000 what that one holds less surely or knows less of. `{ kind: "hush",
characterId }` asks a character here not to tell of the asker. It answers in `speech`: "The Pilot
nods: they will keep it to themselves." and keeps quiet of that visitor from then on, or "The
Keeper will not promise that." when it believes that visitor wronged it.

**Fear and distrust.** A harm a character comes to believe of a face adds two thirds of its
sureness of who did it to its distrust, a shove to its fear too (one deed seen: 6000), and only
what it gains when it grows surer. Both ease 100 a turn, and 2500 once for each kind deed whose
doer's face it comes to know.

**Acts.** A talk request carries the character's `beliefs`, as lines it could say, and `acts`,
what the rules let it do about the visitor before it, who is known only by a face seen in the
light:

| Act | Offered when | Effect |
| --- | --- | --- |
| `forgive` | it is sore at the visitor and knows a kind deed of theirs | fear and distrust go to 0 |
| `refuse` | distrust 5000 or more | none beyond its words |
| `fetch` | fear 5000 or more, and a character it trusts 5000 or more stands elsewhere | the most trusted comes to stand here for the rest of the game |
| `guard` | it believes its property was harmed, by anyone | from then on, a `pickup` or `lift` of its things where it stands in the light is refused `guarded` |
| `warn` | distrust 5000 or more and another visitor is here | the others here perceive "Keeper warns you about Ada." |
| `question` | distrust under 5000, or a harm by someone of the visitor's height and no face | none beyond its words |

`characterTalkPrompt` lists them; a model takes one by starting its answer with it in brackets,
`[warn] Watch that one.`, and the tag is cut from the reply. With no valid tag the rules take the
first offered in the table's order; with no model the reply is the act in the character's own words,
such as "The Keeper turns away and will not deal with you.", source `fallback`. The journal keeps
the reply's `act`, and `fetched` for a fetch, so replay never asks again; a journaled act the rules
do not offer at that turn, or a fetch of anyone but the one they name, is refused
`invalid-action`. A character a day or a fetch moves is where `people` puts it in `look`, the
scene and every action's targeting too.

**Traces.** A forced fastening stays broken where it was forced, and a walk into or out of a place
whose `footing` fact is `soft` leaves the walker's prints there until rain falls
(`game.rain`). A place whose `sky` fact is `covered` stays dry, and one whose `sky` is `rain`
keeps no prints.
While the place is lit, answers carry `traces`: "Someone forced the Chest: it is broken, the marks
fresh." and "Prints cross the soft ground here, of someone tall.", a thing named as the reading
visitor could tell it. A visitor who left reads, as everything else, what lay there when they left. A character standing in the
light where a fastening was forced, lit after the turn's moves, reads it as a `trace` belief, with the height of the prints lying
there, if any: a forcing it only heard gains that height.

## Bellwater

[Play Bellwater](../../../examples/world-packs/bellwater/README.md) in a private living world.
The two hooks in the hut score the bell and the pearl stone for everyone in the game.
The pack guide records the differences on both winning walks.

## Humming Cave

The [two-seat cave](../../../examples/world-packs/humming-cave/manifest.json) plays in a private world.
The [radio checks](../../../apps/media-factory/test/radio-check.journey.test.mjs) exercise the command.
Pick up the lantern, enter the mouth, light it, enter the seep, extinguish it and
touch the stone. Take the found stone through the mouth to the hut and put it on the shelf.

- Private play gives a token and invitation. The clock records elapsed play time in place of
  turn numbers. Trying to light an already lit lantern returns `light-unchanged`.
- Use `go` for move and `carry` for pickup. Discovery supplies a visitor handle for both pickup
  and `put`, keeping the hidden object's identity private.
- Each listener scores when the hum returns in the seep. Read the shared win and shelf point in `play_games`
  after placement. Carrying the stone home alone scores nothing.

## Play the humming stone cave

The [Expedition fixture](../test/fixtures/expedition/manifest.json) uses [private world play](../../../docs/protocols/mcp/guest-play.md).
Take the lantern, walk through mouth, seep, stairs and ledge, light it, enter the gallery,
take the stone and retrace the route. The following changes apply to both winning walks.

- `play_start` returns a token and invitation. A companion can share the win. The bearer scores
  the point on arriving home. Read the result in `play_games`.
- `go` and `carry` replace move and pickup. Each walk, pickup and lighting takes one minute.
  The shared clock burns one measure per minute while lit. Read oil in `look.counted` in place
  of `lightLeft` and low or empty sound cues.
- On the longer route, wait with `sleep` for one minute at a time. Darkness refuses pickup as
  `state-condition`. Refill at the seep with `amount-join` from `cave.oil` into `cave.lantern`.
  The six spare measures are a finite supply. The seep hums only without a burning light
  there, so the hum returns when the lantern runs dry.
- Body exhaustion replaces the gallery exposure counter and air warnings. At zero health the
  [fatal act](../../../docs/protocols/visitor-anchors.md) requires the player's explicit agreement
  and the stored warning ID. Repeating a move gives no consent.

### Old engine tests

For an engine test with `game.expedition`, use the issuer to open its expedition.

```ts
const expedition = world.expedition(issuer);
const game = expedition.start();
game.act("take lantern");
game.act("go mouth");
game.act("save");
const resumed = expedition.resume(game.journal());
resumed.view().commands; // includes "go seep"
```

`world.start(issuer)`, `resume` and `replay` also play an expedition in the structured actions
of any private game, as the [HTTP protocol](../../../docs/protocols/private-games/expeditions.md)
describes. Its journal records each action with the expedition command it played, so resume and
replay rebuild the game and refuse a journal whose commands differ. A character the pack lists in
`game.characters` beside the expedition stands in its seeded place, is listed in `people` there
and answers `talk` with `characterTalk` and the same reply, journal and replay as in an ordinary
game. The talk takes a turn but burns no light, cancels a pending warning as any other action
does, and undo never takes it back. The character remembers each active turn that began or ended
in its place, all seen, as expedition places are daylit.

The pack places a light at the entry and a treasure at the hazard. Text commands use item
names and exit names, so `world.expedition` needs both items visible and distinctly named. The
structured `pickup` names an item by its id alone (the expedition takes it as `take:<id>`, never by
a name), so `world.start` also plays two items of one name; its journal keeps the text command. Use plain spaces
and items without darkness, hidden items, sounds, state conditions, mobility or object
uses. The hazard needs one safe approach with a return passage. Bring the treasure to
the entry to win.

Bring the humming stone from the gallery to the hut. Follow the mouth, seep, stairs and
ledge to reach the gallery. Use `light` before `take stone`. The lantern burns one of six
oil units per lit turn, including lighting. Use `extinguish` to conserve oil. At the seep,
`refill` draws from a basin that collects one unit every two turns up to six. You can
`wait` for oil and always retrace your steps in darkness.

The burning lantern reports `{ kind: "low", left }` when its oil falls to a third of its
capacity, rounded up (2 of 6), and `{ kind: "out" }` on the turn it burns its last. In the
structured game every answer carries `lightLeft` (the light's id and name, `left` and
`capacity`), and `sounds` say "The lantern is burning low: 2 of 6 left." and "The lantern
goes out." Refill with `{ kind: "refill", target: <light id>, from: "seep" }`, offered
at the seep while the basin can top up the lantern; `use` no longer refills. A `pickup` of the
treasure while the lantern is out is refused `too-dark` and says so.

Show the visitor the goal, state, available commands and pending prompt from `view()`.
Display the events returned by `act(command)` in order, including both bad air warnings.
Leave with `go ledge` after the second warning or the next turn will be fatal.
An unavailable command returns `undefined`. During a prompt only `confirm` and `cancel`
work. Asking and cancelling cost no turns.

Use `undo` to reverse a turn, even a win. One `save` holds the position and its undo
history. Replacing it or using `restore` to abandon another position requires confirmation.
Confirmed death drops carried items on the ledge, puts out the lantern and returns you
to the hut with no save or undo history. You can save again there.

Keep the complete in-memory journal with the trusted host until disposal. Undo and restore
append records. Replay recomputes and checks each record, including control targets and
pending prompts. It checks consistency only. A host with an earlier journal can start
a separate game from it, so never accept visitor-supplied history as authority.

## Expedition winnability

The old engine test runs `pack winnability` on its own generated map. It explores every
reachable physical position, accepting every fatal turn. Cancelling, undoing and restoring
only revisit positions. The check follows edges backwards from wins to verify that every
position, including every return to the hut after death, has a route to victory.

On success, `walkthrough` is a shortest winning route, `positions` counts distinct positions,
`deaths` counts fatal transitions by action and `recoveries` counts distinct positions immediately
after death. Exit 1 means no win exists (`UNREACHABLE_GOAL`) or a reachable position has no
winning continuation (`TRAPPED`, with its `state` and a shortest `route` to it). It also
exits 1 with `TOO_LARGE` when the search reaches `--max-positions`.

## Cave turns

A cave uses the visitor map and the active, uncontained actors in the seeded world.
The entry must be lit by daylight and hold the light (`lightId`). Place the collector
(`decisions.tinker.actorId`) and its trinkets at the first stop of its walk, the fork in
the choir room (`decisions.tinker.choir`) and each target beside its guarded exit. Use distinct item names and unambiguous tool and target pairs.
Caves supply their own movement, visibility and use rules. Leave ordinary mobility,
standing sounds, state conditions, entry restrictions and special visitor uses unset.

The cave's own sentences name the collector, the choir room, the light and other things
by their pack names: "the NAME" by default, with the declared `article`, or bare when
`proper`; a carried light reads "your NAME". The cave engine fixture says "Your lantern shines." and
"Sounds from the Choir of cups grow louder toward seep."; a pack whose collector is a
magpie never shows the word "tinker".

The view gives the current room, exits, visible names, inventory, load, `lit`, `light`
(`daylight`, `lantern` or `dark`, as for private-game answers), legal commands,
goal, total score, personal credit and remaining treasures. Reading it costs no turn.
Commands ignore case and repeated spaces. An ambiguous group such as `take the stone`
asks which one. A refusal leaves the whole position unchanged.

- `take NAME` picks up a loose item. At home, `drop NAME` sets one down and
  `deposit NAME` banks a treasure permanently for one point. The last deposit ends play.
- `go EXIT` checks the directed guard and requires a carried, burning light to
  enter darkness. `light` lasts until the light leaves your hands or `extinguish`
  puts it out. Without it you can still leave darkness for a daylit room. A carried key
  permits passage, weight includes every carried item, and `use TOOL on TARGET`
  opens that passage permanently. Trying to use a missing tool names what to hold.
- `listen` points along a shortest path to the choir room, even if a puzzle bars the way.
  Take items there normally. At the hermit, `talk` hears her request and
  `return NAME` gives her the fork. She repeats the clue thereafter.
- At home in shared play, `recall NAME` puts another visitor's carried item back
  in the choir room if previously exchanged, or at its seed location otherwise.
  Its holder returns home safely, even if disconnected.
  The visitor keeps other holdings. Recall never awards points or resets exchange history.

Each accepted command, including `wait`, advances the tinker one stop after the
visitor acts. Away from home and the choir, he exchanges the first eligible loose
humming or ringing object in item order for his next trinket. Held tools and lights,
returned and deposited objects, and previous acquisitions are ineligible. Once out
of trinkets he only walks. Both characters use their fixed decisions without a model.

The single-player search uses the same command menu and complete turns. Its position
key includes visitor locations, each item's location or owner or deposit credit,
lantern state, open passages, walk phase, ordered exchanges and victory. Command
history and elapsed time cannot affect later moves. The only cache is home, so the
number of possible item locations stays bounded even on a long route. Winning
positions have no successors. The position count and shortest walkthrough describe solo play.

Run `clockgrove pack winnability-worst-case --pack <dir> [--max-positions <n>]` for the separate solo
proof against live decisions. It checks every reachable position, including
those reached when the tinker passes or picks another legal exchange. The
visitor uses explicit names. Speech, corner responses and inspections have
the same physical outcomes regardless of the answer. No model is called.
A won position needs zero turns. A move guarantees victory only if every
response leads to a guaranteed win. Its cost is one turn plus the longest
such continuation, and the visitor can choose the least costly move.
Success reports the number of distinct `positions` and the guaranteed
`turns` from entry. A `TRAPPED` refusal gives the first unproven `state`
and a shortest visitor `route` to it under some legal responses. This includes
loops the tinker can sustain forever. Other game types give `INVALID_GAME`.
The ordinary `pack winnability` checks fixed decisions and shared play.

A cave can be played by several visitors (`game.visitors`), so for contested items a search of
play together starts from the same seed. It keeps distinct inventories,
numbering their holders by first item. Every holder and one empty-handed
visitor can act. The latter covers any number of visitors without holdings.
The checker allows each to be anywhere, so it includes extra combinations
but cannot miss a reachable one. Travel, listening and conversation have
the same effect on the cave as waiting. It runs the actual turns at home, at loose
items and where tools or the fork can be used, including each tinker step.
The result reports the count of positions played together (`shared.boards`), those with
several holders (`simultaneous`) and representative turns from them on which the tinker trades
(`simultaneousExchanges`).

From any such position a new visitor at home can recall each holding and wait
for walk phase zero. The search includes these turns. It checks a solo winning
continuation for every resulting position, preserving the locations of spent
trinkets so the tinker cannot trade them twice. It ignores credit identity
and treats passages as closed. A refusal
`UNPROVEN_RECOVERY` gives the conservative position where this strategy failed
and does not claim it is a reachable trap.

### Host a cave session

For a seeded `game.cave` policy, `const cave = world.cave(issuer)` on the trusted host plays the
cave by its text commands. `cave.start()` issues an isolated game. Save its `{ gameId, guestId }`
with the host's ownership record and pass that pair and its journal to
`cave.resume(pair, history)`. Only expose its `view()` and `act(command)` to that player. The
view includes the score, credit and remaining goals.

A refusal returns `{ ok: false, reason }` without advancing time. Success returns
`{ ok: true, record }`. Serialize commands per game and persist the journal
whenever `journalSize()` grows before acknowledging the command. The game's `journal()` returns
a detached copy. Replay starts at genesis and checks the ordered records, including
character events. The host must supply authoritative identities and history.
Replay checks consistency and cannot authenticate the writer.

The host can use `await game.actLive(command, choose)`. Keep `choose` on the host. This async
function receives a detached decision point and the character's `CharacterContext`, and returns
one offered key, or `null` when unavailable. Bound
the model call with the provider deadline. Serialize play even while waiting.
A stale answer returns a refusal if another turn committed first.

At `tinker.collect`, the menu pairs each eligible loose sounding object with
each trinket still carried, in declaration order, and offers `pass`. The first
pair is the fixed choice for `act`, an invalid key or a failed call. With no
pair there is no choice or model call. When present, a record's `decisions` lists the
menus, model outcomes and effective choices in order. Resume checks them against
the game without contacting the model.

When several loose objects match a noun, `visitor.meaning` offers just their
take actions and `clarify`. The fixed clarification asks which one without
spending a physical turn. A clarification, whether chosen or fixed, records the
question, decision and empty event list. Its `turn` is a one-based journal
position. Refusals without a decision add no record. A selected take goes
through the usual move check.

Use `corner NAME` with the collector's name (`corner tinker` in the cave engine fixture) in its
room. At `tinker.corner` it can flee (fixed), hide, bargain or bluff before
continuing its walk. A bargain is an offer. Only the
usual collection rule can move an object.

On `talk` or returning the fork, `hermit.trust` evaluates the speaking visitor
anew. By default she doubts them until the fork is returned. Only once it is
back and she trusts them can `hermit.secret` share (fixed) or withhold the
clue. Refusing to confide never prevents the return itself.

### Tinker memory and Why?

Only a successful `drop` at home counts toward the tinker's memory. Every visitor of a game
counts toward it together. On the third drop and each subsequent
turn he looks at home first, if he can get there and back by directed passages.
The `inspect` event records his round trip from the current stop and the loose
items he finds before his usual patrol step. The cache remains safe. Inspection
changes no holdings or patrol phase, so the solver omits the saturated count
from its position key.

Call `why()` on a text game for the last turn's reasons,
or `why(turn)` with a one-based journal turn. The returned lines explain the
patrol, learned inspections and choices, including why a fallback was used.
A missing turn gives an empty list. Reading reasons neither advances the game
nor contacts a model.

### Characters in a cave game

`world.start(issuer)`, `world.resume(issuer, history)` and `world.replay(history)`
also serve a `game.cave` pack. The session has the same methods as an ordinary
game (`PrivateGameSession`) and plays the cave with its fixed choices; the guest
ID is the cave actor. Every answer lists `people` in the player's room, as
`{ id, name, kind }` persons (`[]` in packs without characters). An accepted
turn adds `speech` when someone spoke.

The structured actions map onto cave commands: `move`, `pickup`, `drop` (sets
a thing down, only at home), `deposit` (banks a carried treasure at home), `use`, `light`,
`extinguish`, `listen`, `wait`, `say { text }`, `talk { characterId, topic? }`,
`give { objectId, characterId }`, and `pour`, `hold` and `restore`
([elements](#elements-in-caves-and-expeditions)). A `use` opens a guarded route only with
`use: "open"`, the guard's own tool and its own target in the guard's room: an
unknown or misplaced target is refused with `unknown-target`, any other tool or
use with `target-unsupported`. Each accepted action adds the cave's own sentence
for it to the answer's `sounds` (`listen` its guidance, `deposit` "You deposit the
…"); talk and give answer in `speech`. A solo game takes each action as a typed move
by its ids, never by matching a name. A character the pack lists in `game.characters` beside the
cave stands in its seeded room and answers `talk` as in an ordinary game, with
`characterTalk` and the same reply, journal and replay; the turn leaves the cave unchanged and
asks for no cave choice. It remembers each visitor's active turns that began or ended in its
room, seen where the room is daylit or a lantern burns there, else heard, and a talk to
the hermit or tinker there with their answer: the hermit's speech, or the tinker's response when
cornered. A topic over 1000 characters is refused
`invalid-action`. `characterTalk` refuses the hermit and the tinker with `policy-denied`, as
they answer by the cave's own rules. Talking to the hermit asks her for help;
talking to the tinker corners him. Only the hermit takes a gift, and only her
fork, which earns her clue. `put` and `touch` are refused with
`policy-denied`. An unknown character is refused with `unknown-character`, an
absent one with `not-present` and any other gift with `declined`. A refusal never
spends a turn or changes the journal.

After each accepted action the journal holds a `perception` entry for each thing
the player noticed in their room after the turn: the player's own words, the
hermit's speech, the tinker's response or exchange, and the tinker's `arrived`
or `left`. Each entry's `cause` is the action's journal position. Undo and start
over work as in an ordinary game. Each deposit adds a `point` entry with the
treasure's ID and the deposit as its `cause`; `why()` lists one earned point per
deposited treasure, caves offer no hints, and replay refuses a journal whose
regenerated entries differ.

For live choices, `await session.decide(action, choose)` asks `choose` for each
choice the action meets without changing the game, and `session.act(action,
decisions)` replays them. A failed or invalid answer falls back. The action
entry keeps its `decisions` for resume, the answer adds `explanations`, and
`session.explanations(position)` returns them for the action at a journal
position. These are the player's lines: only what acted in the player's room on
that turn, in pack names, such as "The tinker arrives, making the rounds.", "The
tinker leaves everything in place." or "The hermit is not ready to confide in
you." The collector's walk elsewhere stays hidden. `session.explanations(position,
"operator")` returns the operator's lines instead, by id and with how each choice
was made, as `why()` gives them.

`choose(point, context)` is given the character's `CharacterContext`: `visitor`, the name of
the visitor who acted (their own, else `Visitor N` as `people` shows them, never a guest id), and
`perceived`, one line for each accepted act of a visitor in that character's place in the game's
active turns, such as `Bo took the key.` or `Bo left.`, named where the place is lit and
`Someone` in the dark. Options name the visitor the same way ("Trust Ada. The fork is missing.").

A cave whose `game.visitors.maximum` is more than one is played together as
[Play together](#play-together) describes: `world.join` seats a visitor at home, each act is
journalled with `by`, each visitor reads their own `history()`, `why()` and `perceptions()`,
`leave` and `remove` drop what the visitor held where they stood, and undo and start over are
refused `shared-game` once someone joined. One cave state is shared: the things, the opened
gates, the tinker's walk and the score. The lantern burns only for its holder. Every other
visitor in the place perceives a visitor's arrival, departure, words and visible acts, and the
hermit's speech and the tinker's acts. `recall` works at home only once someone joined
(`policy-denied` before), and also returns a thing a visitor who left was holding, wherever
it lies loose. The tinker never trades for such a thing until someone moves it, so a departure
leads only to positions `pack winnability` already checks. A pack character's reply is heard by every visitor in its room; once someone
joined, it remembers each visitor by name.
