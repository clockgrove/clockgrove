# Made worlds

`clockgrove pack make` makes a world from a pack that declares a
[world generator](../../world-pack-sdk/docs/world-generators.md) and a seed. No model is called while
a world is made. The words and facts come from the pack's parts, and the build is given no fact
proposal port. A [player](../../../docs/world-and-play.md#player) is offered only a world that has passed every check below.

```text
node packages/simulator/cli/clockgrove.mjs pack make --pack <dir> --seed <n> --out <dir>
node packages/simulator/cli/clockgrove.mjs pack make --pack <dir> --record <made-world.json> --out <dir>
```

[word-budget]: # (82)

## Making

The seed is a nonnegative whole number. Every choice comes from one kernel
[named random stream](../../kernel/docs/random-streams.md), `parts`, seeded with the canonical
`[maker version, generator id, generator version, seed]`. A draw of `n` choices takes the raw value as
an unsigned 32-bit integer modulo `n`. In order, the draws choose:

1. The number of places, from `places`.
2. Each place in turn: a room allowed at its position (the first place is `first`, the last is
   `last`, the rest are `middle`; a lone place is `first`). For each place after the first, the draws
   also choose a parent and a join. The parent is the previous place under `attach: previous`, or
   any earlier place under `any`. The join is one whose `exit` the parent does not already use.
3. For each place, the number of things it holds, then each thing's part.

The made pack is the generator pack without its generator policy. To it the maker adds:

- one space per place, a fixed 2 m × 1 m room frame;
- one actor per thing, at (100, 100) in its place;
- the visitor policy `<id>.visitors`, whose win is entering the last place;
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
4. Its goal can be reached: the [winnability check](private-game.md#check-winnability).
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
| `walkthrough` | The shortest win the check found |
| `world: { contentHash, bundleHash }` | The made world's build and genesis |

Replay (`--record`) needs only the generator pack and the record. It remakes the world from the
record's seed, with no checks and no retries, and writes the same files. It refuses
`REPLAY_MISMATCH` at `record.generator`, `record.pack.contentHash` or `record.world.contentHash`
when the pack's generator, the pack or the remade world differs. A record without its fields refuses
at `record`. Usage errors exit 2: neither or both of `--seed` and `--record` (`MALFORMED_VALUE`), and
an existing `--out` (`OUT_EXISTS`).

[word-budget]: # (224)
