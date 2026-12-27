# Structures

In an ordinary private [game](../../../docs/world-and-play.md#game), a pack's `game.structure`
([visitor policy](../../world-pack-sdk/docs/visitor-policy/single-player-game.md#structures)) makes a building of parts
that hold each other up. Take away the right part and what it carried comes down. A game without a
structure plays exactly as before. Caves and expeditions have none.

## Parts

Each part is a listed thing with a `part` kind (`post`, `beam`, `panel`, `floor` or `door`):
- `restsOn`: the parts that carry its weight. With none, and nothing in `joinedTo`, it stands on
  the ground.
- `joinedTo`: the parts it hangs from. They hold it up only when nothing it rests on still stands,
  as a door hangs from its frame.
- `bears`: the load in grams it bears on top of its own mass.

A part's mass is its live `mass` [plain fact](../../world-pack-sdk/docs/facts.md) (0 without one),
so a mended or worn part weighs what it weighs now. A structure has at most 64 parts
(`STRUCTURE_PARTS`, decision #1959: "a few dozen", with room for a 40-part building).

## Settling

A part stands while it is in the world, not carried, fallen, broken or burned to ash. When an act
takes a standing part away (a blow or a pack's `use` breaks it, a mend uses it up, a visitor takes it
up), or [fire](private-game.md#fire-water-heat-and-cold) burns one away, the structure settles, one
fall at a time:

1. **Loads.** Each standing part's load is its own mass and what the parts it holds pass down. A
   part shares its load equally among what holds it now, in whole grams, the remainder to the first
   in declared order.
2. **The next fall.** Parts are read in a fixed order (`settlingOrder`): lowest first, by how many
   parts lie between them and the ground, then in the order the pack declares them. The first
   standing part that has lost everything holding it up, or carries more than it `bears`, falls.
3. **Where it lands.** It comes down what held it, in declared order (what it rests on, then what
   it hung from), and lands on the first standing part it meets (`on`). With none, it lies on the
   ground where the last part down that way stood. It lies in that part's place and position, and
   what it holds goes with it.
4. **The blow.** The part it lands on takes a blow from its mass and material, by the
   [breakage](breakage.md) rules (`blowSteps`). That may break it, which takes another part away.
5. Repeat until every standing part holds.

Every part falls at most once, so settling ends within as many rounds as there are parts. The order
never depends on anything but the structure and the world, so the same act always ends the same
way. A fallen part stays down: it is an ordinary thing, seen, carried and hit like any other, and
carries nothing. Only parts load parts: things lying on a floor do not weigh on it.

The game's starter can put back what fell: `restore` names a fallen part that lies whole, and it
stands again where it stood, recorded as `how: "restore"` from `fallen` to `standing`, with its
`place`. It is refused `not-broken` until something it rests on or hangs from stands again, so
the starter raises a building from the bottom up. Any restore, of a fallen or a broken part, is
also refused `not-broken` when some part would then carry more than it bears, so a building put
back always stands settled.

## The record

Each fall is one change in the game's damage record ([breakage](breakage.md#the-record-and-the-chain)),
citing the act like every change: `how: "collapse"`, from `standing` to `fallen`, with:
- `after`: the thing whose change came just before it. The first fall names the part the act took
  away, and a blow on what a part lands on names that part.
- `on`: the part it came to rest on; absent, it lies on the ground.
- `place`: the place it came to rest in.

`session.thingHistory(id)` walks back: a thing's changes, those of the thing each `after` names,
and so on, to the act. "Why is the floor down there?" gives the floor's fall, the beam it came
after, the post before that, and the blow that broke the post. A reader other than the game's
starter or a thing's claimer is told `after` and `on` only when they could name those parts.
`session.whyChain(thing)` walks the same way back in words, each step only as the reader perceived it.

What a fire brings down follows the burned part's `fire` change, and `by` is who set the fire. When
several parts burn away in one turn, each fall follows the one that held it up, so unrelated fires
stay apart. Like the burning itself, only the starter and a thing's claimer read it.

## The warning

Before an act brings parts down in the actor's own place, onto them or another visitor beside
them, it is refused once with `would-fall`, if they could tell: they can see the part their act
takes away. The reason names what would fall and on whom: "That would bring the beam and the floor
down on you and Bo. Do it again to go ahead." The journal keeps the warning as a `warned` entry of
the actor's own. When the same act is that visitor's next act or warning since any undo or start
over, it goes ahead. Replay plays the warning again, so a resumed game honours it. A
[test of skill](private-game.md#tests-of-skill) is warned of as its act, whatever result it claims.
In the player's own words, a blow that would take a part away is never offered, as no breaking blow is.

Someone who could not tell is not warned: a visitor above who breaks a floor that falls on people
below, out of sight, brings it down at once. A fire burns a part through some turns after it is lit,
so what it brings down alone comes with no warning. An act that takes a part away on the turn a fire
burns another is warned of what only the two together bring down, if the actor can see what burns.
Falls harm no bodies.

## Consent

In a shared game, an act that would bring down a part another visitor claimed, or make a falling
part strike one, needs that claimer's `allow`, as damaging it does. Without it the act is refused
`not-yours` before any warning, and nothing changes. A visitor who could tell, who sees the part
their act takes away and the claimed part, hears why: "That would bring down the beam a, which is
Bo's; they have not let you." One who could not tell hears only "That can't be done.", naming
nothing they have not seen.

A fire is held to the same rule. Holding a flame to a part that would catch, when its loss would bring
down or strike another's claimed part, is refused the same way, and a fire that visitor lit or carried
there never catches on such a part. Taking a part away counts every part then on fire as gone: when
that would bring down or strike another's claimed part that the fire alone would not, the act needs
their yes, even turns before the fire burns through. The reason is in plain words only for a visitor
who can see the fire too.
