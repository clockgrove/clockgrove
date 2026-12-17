# Test-world fixture pack (`clockgrove.test-world@1.6.0`)

## Purpose

Conformance runs this lighthouse hall alongside the [reference fixture](reference/README.md).
Its `beacon.` identities expose engine assumptions about reference names, places and actors.

## Contents

- space `beacon.hall` (one rectangular region);
- `beacon.master`, a mobile subject with `beacon.needs`. Its `beacon.keeper-kind` archetype
  enables cognitive Talk.
- `beacon.pilot`, a cognitive actor without autonomous needs. Its policy permits one
  `world.weather.set` v2 proposal per turn. The fixture staging pilot key routes only its
  Talk turns to the model. `beacon.master` stays scripted.
- `beacon.lamp`, a stationary conversational object and rain shelter, bound to the `beacon.speak`
  embodied-dialogue capability;
- resource holders `beacon.larder` (food) and `beacon.cistern` (water);
- a scripted memory (`cognition/memory.json`);
- rules `beacon.on-choice` (event trigger) and `beacon.on-tide` (schedule trigger), each emitting a
  weather command intent;
- rules `beacon.rain-rise` and `beacon.rain-fall`, which answer a `weather.changed` at rain 3000
  with 4000 and at 4000 with 3000, so each triggers the other; `maxDepth` 4, no cooldown;
- clock and behaviour policies, and a `weather` random stream;
- `beacon.crisis-referral`, placeholder crisis referral wording.
- `beacon.ai-disclosure`, placeholder AI disclosure and minors warning wording.

The [visitor variant](../../packages/simulator/test/fixtures/visitor-world.ts) adds [routes](visitors.json) north to the pilot, up to the lamp, and east from the hall to a staff-only store.

The hall contains a world-mobile hammer and axe (`beacon.axe-01`), a space-mobile chair,
a bolted desk and an open four-slot chest. The keeper accepts gifts. The lantern room
overrides the world default for drops under `private-lantern-room@3`.

## Scenarios

`scenarios/neutral-conformance.json` (golden `goldens/neutral-conformance.json`) tests three commands
and advances 70 seconds. It verifies the following outcomes.

- the weather command is accepted through `beacon.speak@1`, with events attributed to the lamp and
  initiated by the scenario;
- `movement.interrupt` through the same binding is refused `CAPABILITY_COMMAND_UNDECLARED`, since
  `beacon.speak` declares only `world.weather.set` v2;
- a weather command through `beacon.speak@1` by `beacon.master`, which holds no such binding, is
  refused `CAPABILITY_NOT_HELD`;
- the subject eats once from the larder and drinks once from the cistern (leaving 4 units), then
  seeks water using its scripted memory of the cistern and reaches it;
- the choice rule's weather intent commits as a command;
- replay reproduces the final state.

`scenarios/rule-chain.json` (golden `goldens/rule-chain.json`) sets rain 3000. The two rain rules
answer each other at depths 1 to 4, each firing a committed weather command whose events carry its
`ruleFiringId`. The fifth `weather.changed` fires both rules past `maxDepth`, so both are recorded
`suppressed: depth` and the chain stops. A `restart` follows; the `uninterrupted` variant without it
records the same firings.

`long-runs/` holds the 30-day and one-year qualification scenarios: summarised, no goldens, not
packed. Only the qualification workflow runs them
(`pnpm run qualify:wave1:long-runs`).

## Deploy inputs

Pass `--world worlds/fixture` to deploy the `development` or `staging` environment from
`deploy/` ([infrastructure runbook](../../docs/runbooks/infrastructure.md)). This world is pinned
to the current checkout.
