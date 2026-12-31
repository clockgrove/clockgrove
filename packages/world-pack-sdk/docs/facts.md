# Plain facts

Things, [bodies](../../../docs/world-and-play.md#player) and places carry plain facts. The vocabulary names no genre, creature or item.

| Subject | Facts | Values |
| --- | --- | --- |
| Thing: a visitor-policy `entities[].id` | `mass` | positive integer grams |
| | `size` | `palm`, `hand`, `armful`, `two-person`, `fixed` |
| | `people` | integer 1 to 16: how many people it takes to [lift](../../domain/docs/people.md#lifts) |
| | `material` | exact material id |
| | `condition`, `heldBy`, `restsOn` | a phrase |
| | `bears` | positive integer grams a container holds |
| | `moves` | `carried`, `rolled` (pushed on wheels, like a cart) |
| | `food` | a phrase: the kind of food it is |
| | `feeds` | integer 1 to 10000: the hunger one meal of it takes away |
| | `serves` | `lead`, `bandage` |
| | `writing` | a phrase: the words on it |
| | `script` | a phrase: what the `writing` is in, when not everyone reads it; needs `writing`. A living [lesson](visitor-policy/single-player-game.md#know-how) can teach it |
| Body: a [visitor body id](visitor-policy/people.md#visitor-bodies) or a manifest archetype id for characters | `hands` | integer 0 to 16 |
| | `reach` | `short`, `ordinary`, `long` |
| | `strength` | `weak`, `ordinary`, `strong` |
| | `senses` | unique members of `sight`, `touch`, `smell`, `hearing`, `taste`, kept in that order; may be empty |
| | `wetness` | `dry`, `damp`, `soaked` |
| | `heat` | `frozen`, `cold`, `warm`, `hot`, `burning`, `charred` |
| | `capacity` | positive integer measures |
| | `holds` | a declared pour id, including `water`, `oil`, `grain` by default. Needs `capacity` |
| | `amount` | integer measures, 0 to `capacity`; needs `holds` |
| | `mends` | unique material ids the body knows how to mend, sorted by id. May be empty |
| | `eats` | unique `food` phrases, sorted; may be empty |
| | `reads` | unique `script` phrases the body knows how to read, sorted; may be empty |
| | `led` | `comes`, `balks`: how the body takes to a lead |
| | `height` | `short`, `ordinary`, `tall`: what a witness sees of the doer of a deed |
| Place: a visitor-policy `spaces[].id` | `light` | `dark`, `dim`, `bright` |
| | `grip` | `slick`, `loose`, `firm`: how well the ground holds a thing set on it |
| | `weather`, `ground`, `passages` | a phrase |
| | `footing` | `firm`, `soft`, `rough` |
| | `sky` | `covered` (shelter), `clear` (world weather), `sun` (always sunny), `rain` (always raining) |
| | `water` | `none`, `shallow`, `deep` |

In every living world [looking closely](../../kernel/docs/examining.md) tells what the observer senses of a thing, the current place or another player.
A world with `carrying` weighs loads with these facts ([carrying](../../kernel/docs/carrying.md)).

Declare [materials and pours](../../domain/docs/amounts.md) by id. Validation names each
thing whose material is absent and each holder with an undeclared good.
Damage, pieces and mending use the same table as surfaces, fire and water.

A phrase is trimmed, nonempty, at most 120 characters and on one line. `factValue` checks a value
and `factKind` names a fact's subject kind; the lists are exported as `THING_FACTS`, `BODY_FACTS`,
`PLACE_FACTS` and `FACT_*`. What [tending a character](../../kernel/docs/characters.md) reads
(`THING_TENDING_FACTS`, `BODY_TENDING_FACTS`) is the author's too, as are `THING_WRITING_FACTS` and `BODY_READING_FACTS`, and never proposed. The states (`THING_STATE_FACTS`, `PLACE_STATE_FACTS`) are the
author's: a build never proposes them. A [private game](../../simulator/docs/private-game.md#fire-water-heat-and-cold)
moves them.

## Element classes

What fire, water, heat and cold do to a material is never read from its words. `ELEMENT_CLASSES` is the
closed list a material is sorted into:

| Class | Water | Fire and heat |
| --- | --- | --- |
| `tinder` | soaks through at once | burns in 1 turn |
| `cloth` | soaks through at once | burns in 2 |
| `wood` | a step at a time | burns in 3 |
| `wax` | sheds it | softens when hot |
| `leather` | a step at a time | only warms |
| `hard` | sheds it | only warms |

`manifest.elementClasses` is optional: entries `{ material, status, class? }`, sorted by material, one per
`material` id. After the facts, `buildWorldPack` asks `ports.materialSort.sort`
(`MaterialSortPort`) once per distinct material the record lacks, within its `budget`, and records the
answer `proposed`. An answer that is no class, or a failed call, is recorded without `class` and never
asked again. The author confirms, changes or seals an entry as with a fact; a build never touches one.
Without a port nothing is recorded: `WorldPackBuild.unsortedMaterials`, `pack build`'s result and the
lint finding `MATERIAL_UNSORTED` name ids without a recorded class. Living play reads common and pack rows from the material table independently of this authoring record. The record is hashed into the content when nonempty, carried in `WorldPackBuild.source`
and exposed by validation as `elementClasses`.

## The record

`manifest.facts` is optional: entries `{ subject, fact, status, value?, secret? }`, sorted by subject
then fact, one per subject and fact. A pack with facts needs a visitor policy naming each subject.

- `proposed`: the build's answer, or no `value` when the model gave none. Asked once, never again.
- `confirmed`: the author accepted or changed the value. Needs `value`.
- `sealed`: the author's final value; later rules that change facts may not change it. Needs `value`.
- `secret: true`: a look omits it. Trying to pick up a thing can reveal its mass, size, material or condition privately by touch.

Faults refuse with `MALFORMED_SOURCE` at the entry's field (repeats `DUPLICATE_IDENTITY`, an
unknown subject at `.subject`). Validation exposes the record as `facts` when nonempty.

## Proposals

`buildWorldPack` asks `ports.factProposal.propose` (`FactProposalPort`) once per visitor-policy
entity then space lacking facts of its kind, with its name, description and the missing fact names (excluding the authored `material` id),
within the port's call `budget`. Each missing fact is recorded `proposed`, with the answer's value
when `factValue` accepts it. A failed call records them without values; no port, or no budget left,
records nothing. A port asks about each subject once.

`WorldPackBuild.facts` is the record after proposals, hashed into the content when nonempty; a pack
without facts builds as before. `WorldPackBuild.source` carries it as `manifest.facts`, and
`clockgrove pack build` writes it into the pack's `manifest.json`. Rebuilding it makes no call and
gives the same artifact. An author edits an entry's status or value to confirm, change or seal it.
