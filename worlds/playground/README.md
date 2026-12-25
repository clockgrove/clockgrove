# Playground pack (`clockgrove.playground@1.1.0`)

## Purpose

The neutral default world, like a 3D editor's default plane and cube: simple and quiet, so the
engine is easy to see. It is a rock plus the smallest set the shared conformance suite requires of
every committed pack. It is unrelated to any other world and separate from
[`worlds/fixture`](../fixture/README.md). Every identity uses the `playground.` prefix.

Under `pnpm dev:world --pack worlds/playground` the owner can Talk to the rock. The owner's privacy
ceiling holds the `conversation` category. The pack declares no model, so the runtime's scripted
conversation fixture answers and no model key is needed.

[word-budget]: # (100)

## Contents

- space `playground.plane` (one rectangular region);
- `playground.cube`, a placed mobile subject with needs (archetype `playground.cube-kind`, trait
  `playground.thirst`);
- `playground.rock`, a stationary object (archetype `playground.rock-kind`) in the `interpreted`
  Conversation mode. It is a shelter (`clockgrove.shelter`, `rainProtection` 5000, no cover radius)
  and is bound to the `playground.voice` embodied-dialogue capability. Weather does not change the
  rock's own properties;
- `playground.puddle`, a water holder the cube drinks from;
- a scripted memory of the puddle for the cube (`cognition/memory.json`);
- rule `playground.drizzle` ([schedule](../../docs/world-and-play.md#time) trigger), emitting a weather command intent;
- clock and behaviour policies, and a `weather` random stream.

The manifest lists no assets; a client that draws this world brings its own.

[word-budget]: # (112)

## Scenario

`scenarios/weathered-rock.json` (golden `goldens/weathered-rock.json`) submits one weather command
through the rock's `playground.voice` binding and two commands that binding refuses, then advances
70 seconds. It asserts:

- the weather command is accepted through `playground.voice@1`; its one `weather.changed` event is
  attributed to the rock and initiated by the scenario;
- `movement.interrupt` through the same binding is refused `CAPABILITY_COMMAND_UNDECLARED`;
- the same weather command by `playground.cube`, which holds no such binding, is refused
  `CAPABILITY_NOT_HELD`;
- the cube uses its scripted memory, seeks water, reaches the puddle and drinks twice, leaving 3
  units;
- `playground.drizzle` fires at 120000 and its weather command commits;
- replay reproduces the final state.

[word-budget]: # (138)
