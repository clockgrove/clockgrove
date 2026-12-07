# Mirror room

`clockgrove.mirror-room@1` is a small engine fixture, with no game, media or
pack-specific engine code. Run `pnpm test:world-pack:mirror-room` for SDK
validation, deterministic genesis, both scenario goldens and Node/workerd parity.

The room contains an edible clue tablet, a magic mirror, a grandfather clock,
a distant witness, a room narrator and a finite supply of clock weights.
The clock uses the existing water resource quantity as a deterministic counter;
its 20 units are finite, transferred rather than created. These fixture nouns
exercise existing contracts, rather than introducing clock or mirror components.

At simulation time 0 the mirror scratches the tablet and consumes one unit of it.
The scratch leaves a physical mark (wear 180, intensity 6000, actor and point)
in surface state and a `surface.interacted` history event. The consumption is the
fixed causal event. The mirror participates, so its full perception forms a
direct episode and, with learning on, a belief. The distant witness does not know
what happened. No answer is supplied as a scripted memory of this event.

Every answer uses the simulator's existing scripted route: there is no model
port, credential or network route. The mirror cites its episode, withholds its
private belief under `private-beliefs`, and explicitly says it is withholding.
The room answers from physical state, with mode `interpreted`, no citations and
no claim to remember. The goldens label the mirror and witness `cognitive`.

Four declarative rules provide the clock and destruction behavior:

- `event-tally` transfers two weights to the clock upon the clue consumption.
- `strike` transfers one weight at 5000 ms and every 10000 ms thereafter.
- `moved` transfers one weight only when the clock completes movement.
- `destroy-clue` retires the remaining tablet at 12000 ms.

`mirror-room-traces` stops at 10000 ms, preserving the clue and clock count 4.
`mirror-room-surviving-testimony` continues through destruction to 16000 ms.
The retired clue has zero remaining food; the clock count is 5, and the mirror
still cites its original episode. The event tally, scheduled strike and movement
records retain their rule attribution, while the testimony identifies the mirror,
the clue and the room. The event remains reconstructible without the tablet.

The scenarios assert physical inspection evidence directly from canonical
surface state and the event history. The scenario document format has no inspect
step: it does not invoke the runtime's HTTP inspector or claim an HTTP proof.
The shared pack-coverage contract additionally requires the distant witness's
needs and unrelated scripted memory of the weights; neither seeds the mirror's
testimony. Scenario horizons, coordinates, schedule periods, resource quantities
and rule budgets are illustrative fixture choices within the engine's bounds.
