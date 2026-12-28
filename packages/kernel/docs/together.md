# Together

Some [acts](../../../docs/world-and-play.md#act) take two. The rules are in `src/together.ts`. Their [carrying](carrying.md) part is
in `src/visitor/loads.ts`. The [shared private game](../../simulator/docs/private-game.md#together)
plays them. In a living world, [people](../../domain/docs/people.md#lifts) lift together, as many as
the thing takes.

## Kinds of help

`HelpKind` is one of four:

- `lift`: two bear one thing between them;
- `hold`: one holds a thing for the other, freeing their hands;
- `leg-up`: one adds their reach to the other's, through a `high` way;
- `steady`: one keeps a `steady` way still for the other. Bracing is the same act.

## Holding a thing for someone

`decideHoldFor` checks a proposed handoff under the giver's mobility rules.
Call it again when a player accepts, using current possessions and presence.
A resident must be free and heed `hold`. Its own refusal takes precedence.
The helper takes the whole load, including contents, alongside anything
already borne. A handoff grants no ownership.

For a voluntary release, pass the current asker to `endHoldFor`. The root
returns only in the same room and at its present load. Omit the asker for
a forced set-down. A lost root requires reconciliation by the command owner.
Living visitors ask a resident with `visitor.commons` action `hold-for`,
naming `objectId` and `personId`. The root records the asker in `heldFor`.
After shared lifts and ways are released, `let-go` ends the asker's holds.
The last body leaving play sets them down. Ordinary gifts never pause rounds.

## Shared loads

A player asked to lift a load they cannot identify gets an invitation for
“something”. Use its `objectId` and bearer’s `personId` to accept or decline.
The neutral `pending-lift-<revision>` operand resolves only for a reply to that bearer’s
outstanding request. Accepting applies the ordinary pickup and consent checks.


`carriedLoad(policy, state, body, held, shared)` counts each thing in `shared` as borne with
another person. It counts whether this body or the other holds it. Each body takes an equal
share of its mass and grip units, rounded up: half, unless its `people` fact says more than two lift
it (`peopleToLift`). A `two-person` thing (16 units) then takes 8 units from each
of two bodies, which is two hands each. A visitor's `shared` things (`Visitor.shared` in
`decideVisitorMobility`) count in every pickup, put and crossing it decides. `wayDenial` reads them
too. It never suggests putting a shared thing down: it suggests letting go first. A way bears all
that crosses it at once: a shared thing whole, and `Visitor.alongside`, what the partner carries.
A gift counts what the recipient shares (`recipientShared` on `give`).

## Ways that take two

An exit's `way` may be `high` or `steady`
([visitor policy](../../world-pack-sdk/docs/visitor-policy/carrying.md)).
`wayHelpDenial(exit, {legUp, steadied})` refuses:

- **`out-of-reach`** for a `high` way without a leg up: "The way east is out of your reach alone.
  You could ask someone here for a leg up."
- **`unsteady`** for a `steady` way that no one else steadies: "The way up will not hold still for
  one. You could ask someone here to steady it."

These apply whether or not the world carries. In a living world ask with
`visitor.commons` and `{kind, personId, exit}`. A `leg-up` keeps both hands for the
asker's next crossing. Each bearer needs their own leg up. Once yours is ready,
ask another helper for each resident carrying with you, in lift order. A `steady` or `hold-open` keeps one hand on a steady way
for anyone else while the helper stays there. Nobody crossing can steady the way.
A resident answers by its [manner](../../world-pack-sdk/docs/visitor-policy/manner.md). A player answers with `accept` or `decline`,
the asker's `personId`, the same `exit` and the requested kind as `help`.
A look lists each party's part in `wayHelp` and `lifts`, with `actions` to answer or end it.
An undiscovered way or load has a reply handle scoped to the pending request. Answering
by that handle grants no discovery. Local witnesses who see both parties see the exchange.
A visitor's `let-go` ends all their commitments and outgoing requests across rooms. Participants
hear when help ends. Steady hands can stay on the way the asker crossed. The asker still sees and can end that help from the next room.

Residents feel each agreement start and end, including a leg-up spent crossing.
Their private `wayHelp` names the exit, kind and beneficiary, which can be another
bearer. A rule's `character.let-go` releases all ways the resident holds here.
With no way in hand it acts on a shared load. Full local sight of `way.released`
gives the helper and exits alone.

## Who can help

A new request replaces the previous pending request to the same helper from the same asker, even across kinds. An outdated reply describes the current request. Check capacity before inviting a helper and suggest a visible alternative when possible.

`helperDenial(policy, state, body, held, help, thing?, shared?, steadying?)` says why a helper's
body cannot help, in words after its name. It is undefined when the body can. The same rule judges
visitors and characters, each by their own [body](carrying.md#bodies):

- any help needs at least one hand ("has no hands to help with");
- `lift` needs the helper's half share, with what they hold, not to be too much;
- `hold` needs the thing, with what they hold, not to be too much;
- `leg-up` needs two hands, both free;
- `steady` needs one free hand.

A hand on a steadied way holds nothing else until it lets go. `freeHands(body, steadying)` is the
body with those hands taken. `Visitor.steadying` and `recipientSteadying` on `give` count them.
