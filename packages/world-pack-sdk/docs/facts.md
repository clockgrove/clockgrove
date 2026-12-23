# Plain facts

Things, bodies and places carry plain facts. The vocabulary names no genre, creature or item.

| Subject | Facts | Values |
| --- | --- | --- |
| Thing: a visitor-policy `entities[].id` | `mass` | positive integer grams |
| | `size` | `palm`, `hand`, `armful`, `two-person`, `fixed` |
| | `material`, `condition`, `heldBy`, `restsOn` | a phrase |
| | `bears` | positive integer grams a container holds |
| | `moves` | `carried`, `rolled` (pushed on wheels, like a cart) |
| Body: `visitor`, every visitor's body, or a manifest archetype id, every character's of that kind | `hands` | integer 0 to 16 |
| | `reach` | `short`, `ordinary`, `long` |
| | `strength` | `weak`, `ordinary`, `strong` |
| | `senses` | unique members of `sight`, `touch`, `smell`, `hearing`, kept in that order; may be empty |
| | `wetness` | `dry`, `damp`, `soaked` |
| | `heat` | `frozen`, `cold`, `warm`, `hot`, `burning`, `charred` |
| | `capacity` | positive integer measures |
| | `holds` | `water`, `oil`, `grain`; needs `capacity` |
| | `amount` | integer measures, 0 to `capacity`; needs `holds` |
| | `mends` | unique material kinds the body knows how to mend, kept in `MATERIAL_KINDS` order; may be empty |
| Place: a visitor-policy `spaces[].id` | `light` | `dark`, `dim`, `bright` |
| | `grip` | `slick`, `loose`, `firm`: how well the ground holds a thing set on it |
| | `weather`, `ground`, `passages` | a phrase |
| | `footing` | `firm`, `soft`, `rough` |
| | `sky` | `covered`, `clear`, `sun`, `rain` |
| | `water` | `none`, `shallow`, `deep` |

A world with `carrying` weighs loads with these facts ([carrying](../../kernel/docs/carrying.md)).

`MATERIAL_KINDS` are `loose`, `cloth`, `wood`, `bone`, `clay`, `glass`, `stone` and `metal`, softest
first. `materialKind(phrase)` gives the hardest kind the `material` phrase names by a word ("ash and
iron" is `metal`), or `other`. Damage, pieces and mending follow the kind
([breakage](../../simulator/docs/breakage.md)).

A phrase is trimmed, nonempty, at most 120 characters and on one line. `factValue` checks a value
and `factKind` names a fact's subject kind; the lists are exported as `THING_FACTS`, `BODY_FACTS`,
`PLACE_FACTS` and `FACT_*`. The states (`THING_STATE_FACTS`, `PLACE_STATE_FACTS`) are the
author's: a build never proposes them. A [private game](../../simulator/docs/private-game.md#fire-water-heat-and-cold)
moves them.

## The record

`manifest.facts` is optional: entries `{ subject, fact, status, value?, secret? }`, sorted by subject
then fact, one per subject and fact. A pack with facts needs a visitor policy naming each subject.

- `proposed`: the build's answer, or no `value` when the model gave none. Asked once, never again.
- `confirmed`: the author accepted or changed the value. Needs `value`.
- `sealed`: the author's final value; later rules that change facts may not change it. Needs `value`.
- `secret: true`: the fact is not told; only what trying reveals shows it.

Faults refuse with `MALFORMED_SOURCE` at the entry's field (repeats `DUPLICATE_IDENTITY`, an
unknown subject at `.subject`). Validation exposes the record as `facts` when nonempty.

## Proposals

`buildWorldPack` asks `ports.factProposal.propose` (`FactProposalPort`) once per visitor-policy
entity then space lacking facts of its kind, with its name, description and the missing fact names,
within the port's call `budget`. Each missing fact is recorded `proposed`, with the answer's value
when `factValue` accepts it. A failed call records them without values; no port, or no budget left,
records nothing. A port asks about each subject once.

`WorldPackBuild.facts` is the record after proposals, hashed into the content when nonempty; a pack
without facts builds as before. `WorldPackBuild.source` carries it as `manifest.facts`, and
`clockgrove pack build` writes it into the pack's `manifest.json`. Rebuilding it makes no call and
gives the same artifact. An author edits an entry's status or value to confirm, change or seal it.
