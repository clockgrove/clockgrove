# Looking closely

In every living [world](../../../docs/world-and-play.md#world), shared or started from a pack, a visitor can look closely at one
thing, a visible way, the place or another player and learn plain facts ([vocabulary](../../world-pack-sdk/docs/facts.md)).
`examineThing` in `src/visitor/families/examining.ts` is the one rule. Examination takes no time and leaves the thing unchanged.

## Ways

Use the local exit name or `way:<name>` as the target, with `look` or no sense.
Looking along, down, up or through it tells its name, optional near-side description
and whether it is shut, too dark to see into or open. It never names the destination.
In darkness only a lit way is visible. Remembering a route does not make it visible.

## Places and players

Name the current place by `here` or its id, or another player here by their persona id. Existing
thing matches take precedence. Cover screens a player even from someone who knows their name or id. A body with sight in the light sees another player's declared hands,
reach, strength and height, and their directly held things by the names the observer sees. Contents
and hidden identities stay out of sight. With player needs, sight also distinguishes worn
things, wounds, illness, treatment and death. Diagnostic knowledge adds the kind of wound,
signs of impact or immersion, contributing needs at illness onset and whether symptoms remain. It never identifies an unseen attacker.

Sight in the light reaches every declared place fact. Touch reaches ground, grip, footing and water.
Smell reaches weather. Hearing reaches weather, passages and sky. Only senses the observer has count.
Combined examination includes the room description, visible fresh tracks and ways with their
current holds, and sounds within earshot. A general look, listen or feel names no object and
uses this combined reading of `here`. In darkness a sighted visitor hears that it is too dark
to see and still gets what their other senses reach. Exposed rain can be heard even without a declared sky.

## What is told

The answer depends on the world's state, the pack's facts and the visitor's knowledge.

- `material` is the thing's own, or that of the amount it was divided from.
- `condition` is what visitors changed (marked, opened, broken, used up, bound, on a lead), and
  whether it burns. Once a thing is marked, opened, broken or used up, the `condition` the pack gave
  it is no longer told. A visible crack takes precedence over a mark. A new mark after repair counts as damage again.
- An amount is told in words as it is now, and its `value` is the number only for whoever holds it.
- `mass` is what the thing weighs now, with its units and what is in it. Something inside whose mass
  is `secret` is left out of it.
- `heldBy` and `restsOn` are told only of a thing nobody can move, since they say where the
  pack first put it.
- `writing` is told to anyone who sees it when there is no script. Otherwise the body must
  list the script in `reads` or the visitor must know a matching `readsScript` lesson. Without
  either, they see that there is writing they cannot read. Neither the fact nor its words
  enter their answer. The same rule gates reading lessons and offers to read.
  Seeing scripted words records the message once as read. The visitor can teach it
  immediately without studying any other lessons on the thing. A listener remembers
  the words as told and still needs the script to decipher the original.

Each fact comes with the senses that told it:

| Sense | Facts |
| --- | --- |
| `sight` | all but `mass`; needs light |
| `touch` | `mass`, `size`, `material`, `condition`, amounts |
| `smell` | `material`, and the pack's `condition` |

The body fact `senses` limits a visitor to those it lists; without it they have all of them. A
character is seen, never handled. To a visitor without sight, a look names only personally discovered loose things.
It withholds room and destination names and visual descriptions. Touch tells the amount in words. A look gives an exact count (`counted`), and what can be made from those counts
(`makes`), only of held amounts whose number looking closely would tell, under the handle it takes
(`countedHandle`): none for a thing the light shows only as its group. What acts divided off or made
is called `one` or `many` by its number only in the light, to a body that can count it. Anyone else
knows it as `many`, in the look, the answer and what they name. So the look tells no more than the
answer. Nor is a body without sight told what others there do in sight alone.

## What is not told

A `secret` fact or one no sense there reaches is left out, and
nothing says so. A thing with nothing to tell reads "You notice nothing more about it." either way.
In the dark, only a thing in the visitor's hands or one they
[found](visitor-senses.md) can be examined. Any other is refused as `unknown-target`, as a thing
that isn't there is.

## Trying a lift

A pickup, removal from a container or shared lift reveals secret mass, size, material and unaltered condition to the lifter by touch.
The private answer carries the facts on success or their words with a refusal for weight or an
anchored object. When a load goes up together, each bearer feels it. Asking alone tells nothing. Neither the movement event nor a later look reveals them. A player can whisper
what they learned to another player.

## Who sees it

`examiningWitnesses` gives the living characters who see the visitor look, those with needs alone included: by sight,
in the same room, excluding bodies without sight. Darkness or cover hides a close look or failed gesture.
A knock or a forced lid can still be heard when the visitor is hidden. The
[event](../../../docs/protocols/visitor-anchors.md#looking-closely) records them.


## Choosing one sense

Pass an optional `sense` to `visitor.examine` or `play_act.action.kind: "examine"`. A `look` uses sight,
`listen` uses hearing, and `touch` and `smell` use their own channels. An intentional
`taste` can tell a thing's material and condition as smell can, subject to the body's
declared senses. Listening to a place includes audible standing sounds. Listening to a thing includes only its own sounds. Only sight can read writing or describe another person.
The offered actions include specific examinations with something to tell.
Omitting the choice keeps the combined reading. Searching for hidden things
with `visitor.sense` remains a separate act.
