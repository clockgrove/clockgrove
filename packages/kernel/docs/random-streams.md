# Named random streams

The kernel exports pure, project-owned named random stream functions from `src/random.ts`.

| Function | Behaviour |
| --- | --- |
| `initializeNamedRandomStreams({ version: 1, seed }, names)` | Installation-only. Needs an explicit non-empty seed and distinct non-empty names. Names are sorted by UTF-16 code unit. |
| `drawNamedRandomStream(state, name)` | Returns `{ randomState, draw }`; advances only that stream; never changes its input. A missing stream throws. |
| `jumpNamedRandomStream(state, name)` | Advance one private birth sequence using the pinned generator’s 2^64-step jump. Preserve the arrival draw count for local play. |
| `advanceNamedRandomStream(state, name, count)` | The state `count` draws of that stream leave; never changes its input. A missing stream or bad count throws. |
| `serializeNamedRandomState(state)` | Canonical v1 bytes of `["clockgrove-random-v1", sortedStreamTuples]`. |
| `restoreNamedRandomState(bytes)` | Validates everything, then returns frozen state. |
| `forkNamedRandomStream`, `reseedNamedRandomStream` | Always throw: runtime forks and reseeding are unsupported. |

Record the seed and version before initialization, and reuse the recorded state on retries.
Persist the serialized bytes and restore them on restart; never initialize again.

[word-budget]: # (157)

## Algorithm

- Contract `clockgrove-random-v1` pins `pure-rand` to exactly `8.4.2`.
- Algorithm `pure-rand@8.4.2/xoroshiro128plus`, algorithm version 1.
- Stream seed: FNV-1a 32 over the UTF-8 bytes of
  `canonicalSerialize(["clockgrove-random-v1", installationSeed.seed, streamName])` (offset
  2166136261, prime 16777619). The result seeds the upstream generator.
- The derivation is not cryptographic; names can collide in the 32-bit seed space. Streams still
  advance independently.

[word-budget]: # (57)

## State and draws

- `draw.rawValue` is the upstream `next()` result, a signed 32-bit integer as a bigint.
- `draw.drawIndex` is the zero-based pre-draw counter.
- State words are the upstream `[s01, s00, s11, s10]` signed 32-bit words as bigints; all-zero
  state is refused.
- Counters are non-negative bigints with no fixed-width overflow.
- Each serialized tuple is `[name, algorithm, "1", drawsDecimal, stateWordDecimals]`.
- Restore refuses whitespace, duplicate names, reordered tuples, extra fields, alternative number
  spellings, and unknown algorithm or contract versions.
- Consumers compute SHA-256 of the bytes outside the kernel.

[word-budget]: # (96)
