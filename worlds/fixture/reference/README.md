# Platform reference fixture (`clockgrove.fixture-hall@1.8.0`)

A neutral integration pack covering nested spaces, portals, needs, resources, weather, lifecycle,
cognition, rules, capability commands and surfaces. The independent [test-world pack](../README.md)
runs beside it in conformance, so different actors and capabilities are proven on the same engine.
See [pack conformance](../../../packages/simulator/docs/conformance.md) and
[world inputs](../../../docs/protocols/world-presentation.md).

[word-budget]: # (49)

## Actors and conversation

Mobile actors are `fixture.companion`, `fixture.dependent` and `fixture.keeper`; their lexical order
fixes scheduling order. Their archetypes declare the `cognitive` Conversation mode, the cedar's
`interpreted` and the fence gate's `canonical`. Those are the entities Talk addresses, each in its
voice. Scenario assertions keep exact physical values; derived child, successor, command and
planning identities follow from their input identities.

[word-budget]: # (60)

## Shelter and decisions

- The porch, den and cedar hollow are shelters: their archetypes declare `clockgrove.shelter`.
- The porch declares `coverRadius` 1000, so an actor within that distance is under it, walking or
  standing. A keeper leaving the porch stays covered until its walk crosses that boundary
  (`boundary-walk`'s `dawn-walk` and `rain-stop`). One walking past is covered while within range,
  which delays its uncomfortable-wetness crossing (`walk-crossings`).
- The behaviour policy declares `shelterReflexThreshold: 9000`.
- The ambiguity declaration is version 2 with `score-margin` `maxMarginBp: 0` and
  `unperceived-target`. Only an exact tie raises a request, such as the companion's first choice
  between staying and its den.
- The `favorite-snack-house` keeper remembers its snack dish, so choosing it out of view raises no
  `unperceived-target` request (`cedar-growth`'s `keeper-remembered-*` assertions). The dependent
  only believes in its dish (`expectation` 6000), which also counts as evidence
  (`cedar-growth`'s `kit-believed-*` assertions).
- The belief policy declares `assumedFreshness: 7500`: a food holder out of view that an actor
  believes in is scored at that freshness, never its true one (`stale-snack-dish`).

[word-budget]: # (170)

## Surfaces

`policy.surfaces` declares scratchable cedar bark, a fence-line path worn by traffic, muddy prints on
the porch tracked in from the garden bed, and the diggable bed. Residents perceive them by sight
and smell, the dependent by smell. The keeper's `fixture.inspect` binding declares
`surface.interact`. `surface-marks` covers a scratch, the passers-by who notice it, tracked mud,
digging and healing.

[word-budget]: # (59)

## Resources and rules

Resources are closed-world. Five household processes move finite food and water from a separate
household store through ordinary transfers. The water bowl also collects rain up to its capacity
(6). No scheduled source or unbacked offer refills a holder.

Five rules show one trigger kind each:

| Rule | Trigger |
| --- | --- |
| `fixture.storm-watch` | event `weather.transitioned` |
| `fixture.on-choice` | event `routine.selected` |
| `fixture.daily-offer` | [daily schedule](../../../docs/world-and-play.md#time) |
| `fixture.hunger-alarm` | `needs.hunger` threshold |
| `fixture.snack-entered` | the dependent entering `snack-house` |

Each committed firing moves one unit of water from the household store into `fixture.rule-tally`, a
rule-owned holder that nothing else reads. The tally counts firings without changing what residents
see or do.

[word-budget]: # (124)

## Other files

- `scenarios/memory-answers.json` pins the keeper's disclosed meal episode and the companion's
  answer without a relevant memory.
- The manifest lists no assets; a client that draws this world brings its own.
- `runtime.json` holds only the local world's model routes and approver.
- `local-scenarios/` holds the local world's named states
  (`pnpm dev:world --scenario approvals|runs|grants|research|conversations`), described in the
  [runtime runbook](../../../docs/runbooks/runtime.md#local-world-scenarios). They are not part of
  the pack's hashed content.

[word-budget]: # (78)
