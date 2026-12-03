# Platform reference fixture

A neutral integration fixture covering nested spaces, portals, needs, resources, weather,
lifecycle, cognition, rules and capability commands. The independent beacon fixture remains
at `worlds/fixture`, so conformance continues to prove that different actors and capabilities
work with the same engine.

The pack ID is `clockgrove.fixture-hall@1.6.0`. Mobile actors are `fixture.companion`,
`fixture.dependent` and `fixture.keeper`; their lexical order preserves deterministic scheduling.
Their archetypes declare the `cognitive` Conversation mode, the cedar's the `interpreted` one and the fence gate's the `canonical` one,
so those are the entities Talk addresses, each in its declared voice.
Scenario assertions retain exact physical values. Derived child, successor, command and planning
identities change with their neutral input identities.

The porch, den and cedar hollow are shelters because their archetypes declare `clockgrove.shelter`;
the porch also declares a `coverRadius` of 1000 units, so an actor anywhere within that distance of it is
under it, walking or standing. A keeper setting out from the porch stays under it until its walk crosses
that boundary (`boundary-walk`'s `dawn-walk` and `rain-stop`), and one walking past is under it while it is
within that distance, which delays its uncomfortable wetness crossing mid-walk (`walk-crossings`). The behaviour policy declares its wet-weather reflex, `shelterReflexThreshold: 9000`. The
`favorite-snack-house` keeper's remembered snack dish is familiar, so choosing it out of view raises no
`unperceived-target` planning request (see `cedar-growth`'s `keeper-remembered-*` assertions). Nor is the
dependent's snack dish, which it only believes in (`expectation` 6000): under the version-2 ambiguity
declaration, novelty means no evidence at all (`cedar-growth`'s `kit-believed-*` assertions, issue 523).
The declaration's `score-margin` is `maxMarginBp: 0`, so only an exact tie, such as the companion's first
choice between staying and its den, raises one.

The world remembers what its actors do to it (issue 267): `policy.surfaces` declares a scratchable cedar bark,
a fence-line path on the street buffer worn by traffic, muddy prints on the porch tracked in from the garden bed,
and the diggable bed itself, with sight and scent for the residents and scent for the dependent. The keeper's
`fixture.inspect` binding declares `surface.interact`. `surface-marks` walks through a scratch, the passers-by who
notice it, tracked mud, digging and healing; `presentation.json` and `runtime.json` bind each zone's bands to a
treatment per quality tier and a text-path sentence.

Resources are closed-world: five declared household processes move finite initial food/water
inventory from a disconnected household store through ordinary transfers. The water bowl also
collects rainfall up to its authored capacity. No scheduled source or unbacked offer refills a
holder.

Five rules demonstrate one trigger kind each (`fixture.storm-watch`, event `weather.transitioned`;
`fixture.on-choice`, event `routine.selected`; `fixture.daily-offer`, a daily schedule;
`fixture.hunger-alarm`, a `needs.hunger` threshold; `fixture.snack-entered`, the dependent entering
`snack-house`). Each committed firing moves one unit of water from the household store into
`fixture.rule-tally`, a rule-owned water holder in the same store that nothing else reads, so the tally
counts the rules' committed firings without changing what the residents see or do.

Presentation uses synthetic rectangle placeholders from `../assets`. Their fixture review records
are test data, not approval of artwork for a deployed external world. Normal license, manifest,
atlas, golden and upload refusal checks still apply.

See [conformance](../../../packages/simulator/docs/conformance.md),
[asset pipeline](../../../packages/assets/docs/pipeline.md) and
[world presentation](../../../docs/protocols/world-presentation.md).

`local-scenarios/` holds the local world's named states (`pnpm dev:world --scenario runs|grants|conversations`),
described in the [runtime runbook](../../../docs/runbooks/runtime.md#local-world-scenarios). They are not
part of the pack's hashed content.
