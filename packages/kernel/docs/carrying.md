# Carrying

What a body can carry depends on its hands, its strength and the thing. The rule is in
`src/visitor/loads.ts`. A world opts in with the visitor policy's `carrying: true`
([visitor policy](../../world-pack-sdk/docs/visitor-policy/carrying.md)). A world without it plays
exactly as before.

## Bodies

Every visitor has the one `visitor` body. A character's body is the one recorded for its kind:
its archetype id, without the version (`bodyKind`). `bodyOf(policy, kind)` reads the
[plain facts](../../world-pack-sdk/docs/facts.md) `hands` and `strength`. A body without them
has 2 hands and ordinary strength.

## Load

`carriedLoad(policy, state, body, held)` weighs the inventory roots `held`. Each thing's mass
is its own `mass` fact plus everything inside it. A thing without a mass fact weighs nothing.

- **Hands.** Each hand grips `UNITS_PER_HAND` (4) units. A thing held directly takes units by
  its size: `palm` 1, `hand` 2, `armful` 8 and `two-person` 16. A `fixed` thing cannot be
  gripped at all, so it is always too much. A thing with no size takes 2.
  Things inside a held container add their mass but take no hands.
- **Carts.** A thing whose `moves` fact is `rolled` is pushed. It takes 8 units, and a quarter
  of its mass (contents included, rounded up) is felt.
- **Bands.** `STRENGTH_GRAMS` sets the easy and heavy edges by strength:
  - weak: 5,000 and 12,000 g;
  - ordinary: 10,000 and 25,000 g;
  - strong: 20,000 and 50,000 g.

  The load is `too-much` past the heavy edge or past the hands' units, `heavy` past the easy
  edge, and `easy` otherwise.
- **Felt and carried mass.** `felt` is what the body bears. `mass` is what it really carries,
  as a way bears it.

`ladenEffects(band)` is what a heavy or too-much load does: `noise: "loud"`, `climb: false` and
`squeeze: false`. An easy load is quiet and can climb and squeeze. `LOAD_WORDS` puts each band
in plain words.

## Containers

`fitDenial(policy, state, thing, container)` says why a thing does not fit:

- **By size.** A container holds only a thing strictly smaller than itself, in the order palm,
  hand, armful, two-person, fixed. A thing with no size counts as hand-sized. A container with
  no size holds any size.
- **By mass.** The contents' mass may not pass the `bears` fact of the container, nor of any
  container around it.
- **Fixed.** A `fixed` thing goes in nothing.

The containment `capacity` count still applies.

## Brought things

A photo or recording a player brought ([player files](../../../docs/protocols/player-media.md#bringing-it-into-the-world))
has the engine's archetype `clockgrove.brought-photo@1` or `clockgrove.brought-sound@1` (`src/brought.ts`).
With no mobility archetype of the pack's for it, its ceiling is `world`, not `anchored`: it goes
wherever the world's mobility bindings let a thing go. It has no `mass` fact, so it weighs
nothing.

## Ways

An exit's `way` is `{width?, bears?, climb?}`; a missing `way` is ordinary width, bears anything
and is not climbed. `wayDenial(policy, state, body, held, exit, {from, to}, canDrop)` checks, in
this order:

1. **Carts.** A cart needs a `wide` way, and ground whose `footing` is `firm` or unknown both
   where it starts and where it goes. Refused `too-wide` or `no-footing`.
2. **Climbing.** A heavy load cannot take a `climb` way: `too-laden`.
3. **Tight ways.** A heavy load cannot squeeze through a `tight` way (`too-laden`). Nor can any
   held thing of armful size or more (`too-wide`).
4. **Bearing.** The carried mass may not pass `bears`: `too-heavy-for-way`.

A thing borne together counts an equal share for each bearer ([together](together.md#shared-loads)).
   `wayBears(way, carried)` is this rule alone. The cave game's `maximumLoad` guard reads it too.

## Refusals

In a carrying world, `decideVisitorMobility` refuses:

- **`too-much`** for a pickup or take-out that would be too much for the visitor's body, or a put
  into a carried container that would be. A gift is refused `too-much` too, when the recipient's
  own body (a visitor's, or a character's kind) could not carry it with what they hold.
- **`does-not-fit`** for a put into a container the thing does not fit.
- **A way refusal** for a `crossSpace` whose optional `exit` names a way the load cannot take.
  The live world command passes the exit its move resolved, as the private [game](../../../docs/world-and-play.md#game) does.

A carrying world also lets a visitor put a loose thing at hand straight into a container,
without lifting it first.

Every reason says why in felt words, never grams. It then names one thing that would work, the
first of these that does:

1. putting the thing in a named container at hand that takes it;
2. putting down a named held thing first;
3. for a way, putting down what is carried;
4. keeping hold of it (for a gift, keeping it), leaving it where it is, or (for a way) staying.

A suggestion is checked as the act it names would be: the container is one the visitor's senses
know, lying loose or held by them, with room, that the thing fits; and the mobility policy allows
the put or the drop on everything it moves.

## Live worlds

The runtime keeps the pack's plain facts with its authoring declarations at birth.
For a world that is `carrying` or has `mobility`, it passes them to the world command as the installed visitor policy's
`facts`. A heavily laden crossing's `VisitorTransition` carries `laden: true`. A character who
witnessed it then reads that the visitor moved noisily. A world born before its facts were kept
has none, and its bodies and things take the defaults.
