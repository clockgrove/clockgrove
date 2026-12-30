# Breakage

In an ordinary private [game](../../../docs/world-and-play.md#game), a thing whose pack declares both a `mass` and a `material`
[plain fact](../../world-pack-sdk/docs/facts.md) wears, cracks and breaks. Its pieces stay in the
world. Packs without both facts play exactly as before. A game's characters are bodies, never things:
they have no pieces, and a `hit` on one is refused `no-harm`. Caves and expeditions take none of
these acts, except that a cave's `restore` puts back
[what burned](private-game.md#elements-in-caves-and-expeditions).

A pack's own `use` (or a referee's mark) that changes a thing's mark or breaks it is damage too,
a stronger mark on a marked thing included (`marked` to `marked`). It is guarded like a blow and on
record (`how: "blow"`). A thing with a mass and a material that it breaks goes to `broken` like a
blow: pieces replace it and what it held spills. A mark on a thing with a mass and a material moves
its live condition to `marked` (never back from `cracked`), so mending and later blows start there.
The pack's words, events and points still follow the act. A thing with no mass or material has nothing to make pieces from: it stays in place, broken,
and the world's owner can put it back.

## Condition

A thing's condition moves in named steps: `whole`, `marked`, `cracked`, `broken`
(`CONDITION_STEPS`). It starts at the step its `condition` fact names, or `whole`. A thing whose
`condition` fact is `sealed` never changes. Steps add up and stop at broken. The answer's `facts`
tell the live condition and mass: "It is cracked." A mended thing shows it was mended: "It is
mended.", or "It is marked, once mended." after later damage.

The material id selects its rules by exact match in the pack or the built-in table.
The following examples use the default values.

| Cause | Act | Steps |
| --- | --- | --- |
| Blow | `hit` with a carried tool | the tool's mass band (under 1 kg 0, under 5 kg 1, under 25 kg 2, else 3), plus 1 if its material is harder than the target's and minus 1 if softer, plus the target's brittleness |
| Fall | `drop` | the brittleness, plus 1 at 25 kg or more |
| Load | `put` into a container | contents (each its mass, whether or not it can break) over its bearing (its own mass times 1 for loose, 2 for glass, 4 for clay and cloth, 6 for bone, 8 for generic, 10 for wood, 20 for stone and metal) move it 1, 2 or 3 steps at over 1, 2 and 4 times the bearing |
| Wear | each `hit` or `mend` with a tool | 1 step every 1 (loose), 3 (cloth), 4 (glass, clay), 6 (bone), 8 (wood), 10 (generic) or 20 (stone, metal) uses |

Brittleness is 3 for glass and loose matter, 2 for clay, 1 for bone, else 0. Hardness ranks
loose and cloth 0, wood and generic 1, bone and clay 2, glass 3, stone and metal 4. These numbers
are decisions (#1956): a 3 kg iron hammer cracks a wooden door in one blow and breaks it in two.
A dropped glass breaks, a dropped clay cup cracks, and wood and metal survive a fall.
`blowSteps`, `fallSteps` and `loadSteps` are exported.

## Pieces

A broken thing leaves the world. Its pieces lie where it was, and what it held spills loose
there. Its bars go, any chain, nail or lock tying it to another thing is broken, so the other
thing is free, and its claim passes to the pieces. The defaults give these pieces.

| Kind | Pieces | Heap |
| --- | --- | --- |
| wood | 2 boards | splinters, 20% |
| glass | 2 shards | grit, 20% |
| clay | 3 sherds | grit, 10% |
| stone | 2 chunks | rubble, 20% |
| bone | 2 pieces | splinters, 10% |
| metal, cloth, generic | 2 pieces (scraps for cloth) | none |
| loose | none | all of it, in one heap |

Masses are whole grams, and the remainder goes to the first piece, so the pieces' masses add up
to the whole (`piecesOf`). A thing whose mass changed in play, by a mend, breaks into pieces that
share the mass it has then, in the same proportions (`shares`). In a world that
[carries](../../kernel/docs/carrying.md), loads, fits and laden moves weigh each thing by this live
mass, not the pack's. A thing set against a door holds it by its live mass too. Each piece has the whole's
material and one size smaller (`fixed` and `two-person` give `armful`), and keeps any of the
whole's facts the author made `secret`. Pieces are derived when the world is created, two levels
deep, with ids `<thing>.piece-<n>` and `<thing>.heap`. Where the pack already uses one of those
ids, they are `<thing>.broken-<k>.piece-<n>` and `<thing>.broken-<k>.heap`, with the first `k`
from 2 that is free. A piece of a piece, or one under 1 kg, breaks into a heap, and a heap never
breaks.

A piece is built anew where the thing lay: it takes none of the thing's physics or state. The
thing's stores, food or water, pass whole to the first piece.

Pieces are ordinary things: they are seen, carried, dropped, put, hit with and hit like any
other, under the archetype `clockgrove.piece`, which goes anywhere.

## Acts

| Act | Fields | Does |
| --- | --- | --- |
| `hit` | `toolId`, `targetId` | a blow on a thing in reach with a carried tool; on a visitor only where harm is allowed |
| `mend` | `targetId`, `materialId`, `toolId` | mends a marked or cracked thing to `whole`, with a mended mark |
| `bar` | `objectId`, `targetId` | lays a rigid thing (at least `armful`) across a container or a thing that opens |
| `claim` | `objectId` | claims an unclaimed thing in reach |
| `allow` | `objectId`, `personId` | the claimer lets that visitor damage it |
| `restore` | `objectId` (pack id or name) | the starter puts a broken thing, or a fallen [part](structures.md), back |

Mending takes three things:
- **Material:** a thing in reach whose material the target's `mendedBy` permits, holding nothing (else `not-empty`) and tied to nothing (else `fastened`). It is used up, and its mass joins the mended thing.
- **Tool:** a carried tool with positive hardness.
- **Know-how:** the body fact `mends` must list the target material's repair skill.

A mend also repairs a pack's own mark and its cause: the thing no longer bears it, and the next
strike marks it again. Whether it was opened or used up stays.

A thing whose `condition` or `mass` fact is `sealed` is never mended (`sealed`). Sealed means final
for a pack's own `use` or a referee's mark too: one that would change the mark or break of a thing
whose `condition` is `sealed` is refused `sealed` for everyone, before any claim is checked, and
nothing changes. A `use` that changes neither still works. In a world that carries, a mend that
would make the thing too heavy for its carrier (`too-much`) or for what holds it (`does-not-fit`)
is refused, without naming what holds it. A `barred` refusal names an enclosing holder only to a
visitor who has discovered it.

While a barring thing lies loose where it was laid, the barred thing refuses `put`, taking things
out and `use … open` with `barred`. What it holds, at any depth, refuses taking it out, `put` into
it, `hit`, `mend`, `bar` and `claim` with `barred` too. Taking the bar up frees it. A bar is told
only to a visitor in its place: elsewhere the act refuses as it would without it.

Refusals: `not-held` (the tool must be carried), `target-unreachable`, `same-object`,
`no-matter` (no mass and material), `not-damaged`, `wrong-material`, `no-tool`, `no-know-how`,
`sealed`, `not-empty`, `too-much`, `does-not-fit`,
`cannot-bar`, `nothing-to-bar`, `barred`, `claimed`, `not-yours`, `not-owner`, `not-broken`,
`no-harm`.

## The record and the chain

Every change cites the act that caused it: its position in the game's journal, its kind and the
acting visitor. The change also records:
- how it happened: `blow`, `fall`, `load`, `wear`, `mend`, `restore`, `fire`, or `collapse` for a part of
  a [structure](structures.md) that fell;
- the steps it moved between;
- for a break, the pieces it left and what spilled;
- for a mend, the thing it used up.

The changes are rebuilt from the journal, so undo, start over and replay keep them.

`session.thingHistory(objectId)` walks a thing's chain back. It gives the thing's changes, and,
for a piece, those of the thing whose break left it, and so on back. `thingHistory()` gives every
change in the game.

- **Who reads every change:** the visitor who started the game, and a thing's claimer for that
  thing and what it broke from. A claimer keeps the claim while the thing lies broken; the parts a
  fall came after are read whole only by their own claimers. Their `cause` is the position in
  `snapshot().journal`.
- **A fire** ([fire](private-game.md#fire-water-heat-and-cold)): `by` is who set it, absent when the
  author did. Only the visitor who started the game and the thing's claimer read it, and what it
  brought down.
- **Any other visitor:** their own changes, and another's only if, when it happened, their
  perception of the act named the thing. That perception keeps the ids it named in its journal
  entry (`named`), and `pieces`, `spilled` and `used` list only those. A grouped thing seen in the
  light is named only by its group, so its own id is never kept. `from` is there only if
  they saw it happen. `cause` is the position in their own journal (`history()`). Finding the thing
  later never names a past change. They also get `shows`, the condition words the thing shows
  them now.

`session.whyChain(thing)` tells the same chain as the reader perceived it, oldest step first, for a
[Why strip](../../../docs/protocols/private-games/requests.md). `thing` is the id their answer
shows, or the pack id of a thing they saw change; for any other it is undefined.

- **A change** they saw happen, or made where they could see, is
  `{ kind: "change", before, act, outcome, thing, things, people }`: "The Chair was whole.", "Bo hit
  the Chair with the Hammer.", "The Chair cracked." The reader is "You".
- **A step they did not perceive** is `{ kind: "missed" }` and nothing else. The game's starter and
  the thing's claimer are no exception, and hearing of it in talk changes nothing. A thing burning
  away out of their sight is missed too, even when their own act passed the turn.
- **The thing now**, when it is in view, ends the chain: `{ kind: "now", text, thing }`. Out of view,
  the chain ends at the last change of the thing itself they perceived, and nothing later adds to
  it, so it never says that more has happened.

Onlookers who can see the act read it in their feed: "Bo hit the Chair with the Hammer. The Chair
cracked."

## Shared games

In a game someone joined, a visitor damages a thing another visitor claimed only after the
claimer `allow`s them. Damage means hitting it, hitting with it, dropping it, loading it, mending
with it, a `use` that marks or breaks it, or [fire, water or heat](private-game.md#fire-water-heat-and-cold)
they set going, and anything else is refused `not-yours`. The visitor who started the game, the world's
owner, may `restore` any broken thing. It returns where it broke, in the condition it had just
before, with its claim and its claimer's allowances, and every remaining piece of it goes,
wherever it is. It goes back into what held it only if that is still in the same place, neither
it nor anything around it carried, and has room, and, in a world that carries, still bears its weight; otherwise it lies
loose. A piece already used in a mend
stays in that mend. No game rule turns the record, the guard or restore off.

## Bodies

Nobody's body is harmed unless the pack declares `"harm": true` in its game rules
([visitors](../../world-pack-sdk/docs/visitor-policy/single-player-game.md)). Then every player agrees when they come in:
- **Start:** `world.start(issuer, { agree: ["harm"] })`. `world.agreementRefusal(agree)` names a
  missing agreement, and `start` throws on one.
- **Join:** `world.join(…, { agree: ["harm"] })` refuses one that does not agree with
  `harm-not-agreed`.

The journal's `started` and `joined` entries record `agreed: ["harm"]`. A `hit` on a visitor
present moves their body from unhurt to `bruised` to `hurt`, and no further. Their answers carry
`hurt`. Without the rule, a `hit` on a visitor is refused `no-harm`.
