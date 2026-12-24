# Mirror room

`clockgrove.mirror-room@1` is a small engine fixture, with no game, media or
pack-specific engine code. Run `pnpm test:world-pack:mirror-room` for SDK
validation, deterministic genesis, both scenario goldens and Node/workerd parity.

The room contains an inert clue tablet with an edible seal, a magic mirror,
a grandfather clock, a distant witness, a narrator and a finite supply of weights.
The clock uses the existing water resource quantity as a deterministic counter;
its 20 units are finite, transferred rather than created. These fixture nouns
exercise existing contracts, rather than introducing clock or mirror components.

At [simulation time](../../docs/world-and-play.md#time) 0 the mirror scratches the tablet and consumes one unit of its seal.
The scratch leaves a physical mark (wear 180, intensity 6000, actor and point)
in surface state and a `surface.interacted` history event. The consumption is the
fixed causal event. The mirror participates, so its full perception forms a
direct episode and, with learning on, a belief. The distant witness receives a
reduced-detail sight perception of the same event and cannot recall what happened.
No answer is supplied as a scripted memory of this event.

Every answer uses the simulator's existing scripted route: there is no model
port, credential or network route. The mirror cites its episode, withholds its
private belief under `private-beliefs`, and explicitly says it is withholding.
The room answers from physical state, with mode `interpreted`, no citations and
no claim to remember. The goldens label the mirror and witness `cognitive`.

The mirror declares a goal in its installed actor resource. Before play, a world
operator posts `actorId: "mirror-room.mirror"` and `initialize: "pack-goals"`
with the world scope to `/v1/runtime/actor-documents/change`. The model-off
goal journey reads that exact `goals.md` in the mirror's own conversation.
The witness's conversation receives no goal.

Four declarative rules provide the clock and destruction behavior:

- `event-tally` transfers two weights to the clock when the mirror consumes the seal.
- `strike` transfers one weight at 5000 ms and every 10000 ms thereafter.
- `moved` transfers one weight only when the clock completes movement.
- `destroy-clue` retires both the tablet and its remaining seal at 12000 ms.

`mirror-room-traces` stops at 10000 ms, preserving the clue and clock count 4.
`mirror-room-surviving-testimony` continues through destruction to 16000 ms.
The seal has zero remaining food. The clock count is 5, and the mirror still
cites its original episode. The event tally, scheduled strike and movement
records retain their rule attribution, while the testimony identifies the mirror,
the seal and the room. The event remains reconstructible without the tablet.

The scenarios record canonical surface state and event history. The runtime
Mirror Room inspection journey selects the tablet, reads its mark history and
opens the journaled scratch as a flashback. Its public response identifies the
tablet as `inspectable` and shows the mark position, intensity, wear and actor.
The shared pack-coverage contract additionally requires the distant witness's
needs and unrelated scripted memory of the weights; neither seeds the mirror's
testimony. Scenario horizons, coordinates, schedule periods, resource quantities
and rule budgets are illustrative fixture choices within the engine's bounds.
