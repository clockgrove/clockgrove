# Made worlds

`clockgrove pack make` makes a world from a pack that declares a
[world generator](../../world-pack-sdk/docs/world-generators.md) and a seed. No model is called while
a world is made. The words and facts come from the pack's parts, and the build is given no fact
proposal port. The command belongs to the [world toolchain](../../world-toolchain/README.md), which plays
the living game it checks. A [player](../../../docs/world-and-play.md#player) is offered only a world that has passed every check below.

```text
clockgrove pack make --pack <dir> --seed <n> --out <dir>
clockgrove pack make --pack <dir> --record <made-world.json> --out <dir>
```

[word-budget]: # (82)

## Making

The seed is a nonnegative whole number. Every choice comes from one kernel
[named random stream](../../kernel/docs/random-streams.md), `parts`, seeded with the canonical
`[layout version, generator id, generator version, seed]`. A draw of `n` choices takes the raw value as
an unsigned 32-bit integer modulo `n`. In order, the draws choose:

1. The number of places, from `places`.
2. Each place in turn: a room allowed at its position (the first place is `first`, the last is
   `last`, the rest are `middle`; a lone place is `first`). For each place after the first, the draws
   also choose a parent and a join. The parent is the previous place under `attach: previous`, or
   any earlier place under `any`. The join is one whose `exit` the parent does not already use.
3. For each place, the number of things it holds, then each thing's part.

Layout version 1 keeps the original draws. The maker replaces the generator with:

- one space per place, a fixed 2 m × 1 m room frame;
- one actor per thing, at (100, 100) in its place;
- a living-only guest policy for one player and a play clock;
- Orchard needs rates at the pack interval if behavior is absent;
- the world-start game `journey`, won at the last place;
- `manifest.facts`, every part fact recorded `confirmed`;
- the seed projection hash.

The same pack, generator and seed always make the same files, byte for byte.

[word-budget]: # (222)

## Checks

A made world passes the checks an authored world passes, in order:

1. It has a seed projection, and it validates (`validateWorldPack`).
2. Every thing and place has every fact of its kind: `MISSING_FACTS` at `facts.<subject>`. A
   missing fact is never proposed.
3. It builds and seeds (`seedGenesis`).
4. It passes [living winnability](../../world-toolchain/docs/distribution.md#checking-a-living-game) for `journey`, including the trap check.
5. Its shortest win meets `requires.walkthrough`: `REQUIREMENT_UNMET`.

A join that cannot be placed refuses `NO_JOIN`. When a seed fails, the maker records the seed and
its refusal under `skipped` and tries the next seed, up to `attempts` seeds in all. When none passes,
the command exits 1 with `NO_SOUND_WORLD` and `result.skipped`, and writes nothing. A generator pack
that also holds a visitor policy or facts refuses `INVALID_GENERATOR_PACK`. One without a generator
refuses `MISSING_GENERATOR`.

[word-budget]: # (132)

## Record

`--out` receives the made pack in the [pack layout](conformance.md#pack-directory-layout) and its
record, `made-world.json` (`clockgrove.made-world`, version 1):

| Field | Meaning |
| --- | --- |
| `seed`, `generator: { id, version }`, `maker` | What made the world: the seed that passed, the generator and the making rules' version (`MAKER_VERSION`) |
| `pack: { id, version, contentHash }` | The generator pack's build |
| `asked`, `skipped` | The seed asked for, and each `{ seed, refusal }` skipped before `seed` |
| `placed` | Why each place and thing is there: `{ subject, part, why, draw }`, the part, the rule that placed it and the draw that chose it |
| `walkthrough` | Solo moves in order, each `{kind: "move", exit}` |
| `world: { contentHash, bundleHash }` | The made world's build and genesis |

Replay (`--record`) needs only the generator pack and the record. It remakes the world from the
record's seed, with no checks and no retries, and writes the same files. It refuses
`REPLAY_MISMATCH` at `record.generator`, `record.pack.contentHash` or `record.world.contentHash`
when the pack's generator, the pack or the remade world differs. A record without its fields refuses
at `record`. Usage errors exit 2: neither or both of `--seed` and `--record` (`MALFORMED_VALUE`), and
an existing `--out` (`OUT_EXISTS`).

[word-budget]: # (224)

## Tower replay

Maker 2 changes the pack and genesis hashes because play time, behavior and the game are part of the build.
Player 1 still climbs with two to four `up` moves. The living game records a win at `arrival` and stops
the private world. Blocked climbs report `TRAP` because the checker finds a reachable position without
a route to the goal. The seed and move choices stay the same.

[word-budget]: # (74)
