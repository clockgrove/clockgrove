# Source and compatibility

## Source

`source = { manifest, resources, dependencyArtifacts }`.

- `manifest` uses `id`; only the built artifact has `packId`.
- `resources` maps normalized relative paths (no `..`, no leading `/`, at most 256 characters) to
  `Uint8Array` bytes, within the [size limits](#size-limits). Exactly one manifest entry must
  reference each resource, and the bytes must match its `sha256`.
- `dependencyArtifacts` are the only dependency candidates. Nothing is looked up implicitly.

Food and water come only from declared causes; the ecology `sources` field is refused
([closed-world authoring](collections.md#closed-world-authoring)).

### Resource encoding

Definition, policy and cognitive-seed resources are compact UTF-8 JSON with keys in UTF-16 order.
Integers are safe JSON numbers; a `bigint` is `{"$bigint":"123"}`. Invalid UTF-8 or JSON,
non-integer numbers and malformed `$bigint` text are `MALFORMED_RESOURCE`. Use `encodeResource` and
`decodeResource`.

## Compatibility rules

- `schemaVersion` is `2` ([schema version](#schema-version)). The engine version
  (`WORLD_PACK_ENGINE_VERSION`) is `1.0.0`.
- `engineCompatibility` and dependency `versionRange` take only `>=A.B.C <D.E.F`. An engine outside
  the range is `ENGINE_INCOMPATIBLE`.
- Pack versions are explicit `A.B.C`. Plans and docs name a pack by id and major version
  (`fixture-hall@1`, `test-world@1`).
- Any content change to a committed pack raises its minor version (`1.0.0` to `1.1.0`); the major
  version and its `@1` pin stay. The version feeds the seed projection and every derived identity.
  So the same change re-records `expectedSeedProjectionHash`, updates `pack.version` in the pack's
  scenario and long-run documents, and regenerates its scenario references
  ([pack conformance](../../simulator/docs/conformance.md#reviewing-a-changed-reference)).
- Dependencies resolve from the supplied artifacts. None for the id is `MISSING_DEPENDENCY`; none
  in range is `INCOMPATIBLE_DEPENDENCY`; several in range is `AMBIGUOUS_DEPENDENCY`; a pack naming
  itself is `DEPENDENCY_CYCLE`. The chosen version and content hash are pinned.
- Declared components must exist at their version in the domain registry. Every component a trait,
  archetype or actor override uses must be declared.
- The domain resolver resolves every archetype and actor at build time, catching missing
  definitions, cycles and invalid overrides.
- Exactly one clock policy and at least one named random stream are required. Streams use
  `pure-rand@8.4.2/xoroshiro128plus` version 1: four int32 words, not all zero.
- `expectedSeedProjectionHash` is a lowercase SHA-256, copied verbatim; it is the simulator's
  genesis projection hash.
- Schema 2 adds spaces, rules, capabilities and seed commands ([collections](collections.md)) and
  [migrations](migrations.md). A schema-1 manifest with any of these nonempty is
  `UNSUPPORTED_CAPABILITY`.
- An `assets` entry is exactly `{ "id": "<identity>" }`; it claims no resource bytes. Any other
  field is `UNKNOWN_FIELD`; a repeated id is `DUPLICATE_IDENTITY`. An asset's files, style, licence
  and review belong to the client that draws it.

### Policy resources

At most one of each. A second is `DUPLICATE_POLICY` (clock policy aside); an unknown type is
`UNSUPPORTED_POLICY`.

| Type | Contract |
| --- | --- |
| `clockgrove.materiality-policy` | optional, exact `{ type, weights }`; see below |
| clock policy | exactly one: `MISSING_CLOCK_POLICY`, `DUPLICATE_CLOCK_POLICY`, `INVALID_CLOCK_POLICY` |
| `clockgrove.world-behavior-policy` | [collections](collections.md) |
| `clockgrove.actor-command-policy` | [collections](collections.md) |
| `clockgrove.perception-policy` | see below |
| `clockgrove.ecology-envelope-policy` | [ecology envelopes](#ecology-envelopes); optional |
| `clockgrove.belief-policy` | see below; absent means the engine default, learning on ([kernel beliefs](../../kernel/docs/beliefs.md)) |
| `clockgrove.structural-relationships` | Optional v1 catalog. `kinds` declares names. Initial `relationships` have unique IDs, a declared kind and two placed actor IDs (`fromId`, `toId`). |
| `clockgrove.relationship-policy` | see below; absent means the engine default, relationships on ([kernel relationships](../../kernel/docs/relationships.md)) |

**Perception policy** (schema version 1) declares which actors have cognition and how they perceive:

- `actors`: a nonempty list of unique pack actor ids;
- `modality`: the default, one of `sight`, `sound`, `smell`, `touch`, `social`, `system`,
  `interpreted`;
- `modalities`: event type to modality, possibly empty;
- `policy`: an audience resolver policy, `version` 3, with `modalities`, `occlusions`, `attention`,
  `access`, `subscribers` and `viewers`.

A wrong member set, schema version, unknown actor or bad modality is `INVALID_POLICY` at its path.
So is a resolver policy that is not version 3, or that names a non-actor observer in `occlusions`,
`attention`, `access` or `subscribers`. These checks are structural; the kernel resolver validates
the policy in depth at use.

**Belief policy** (schema version 1) sets how actors learn beliefs from episodes:

- `learning`: `on` or `off` for the whole world;
- `optOutActors`: sorted, unique pack actor ids whose learning is off;
- `initialConfidence`, `testimonyConfidence`, `reinforcement`, `weakening`, `contradictedBelow`, `episodeMemoryValue`,
  `assumedFreshness`: integer basis points, 0 to 10000.

A wrong member set, schema version or learning value, a bad actor list or an out-of-range number is
`INVALID_POLICY` at its path.

**Relationship policy** (schema version 1) sets how actors form relationships:

- `relationships`: `on` or `off` for the whole world;
- `optOutActors`: sorted, unique pack actor ids whose relationships are off;
- `decayIntervalMs`: a positive safe integer of simulation milliseconds;
- `types`: exactly `trust`, `affection`, `familiarity` and `fear`, each exactly an integer `cap`
  and `decay`, 0 to 10000;
- `evidence`: exactly `presence` and `harm`, each exactly the four types with an integer delta,
  -10000 to 10000.

An unknown or missing member is `UNKNOWN_FIELD` or `MISSING_FIELD`. A wrong schema version or
relationships value, a bad actor list, a nonpositive interval or an out-of-range number is
`INVALID_POLICY` at its path.

## Size limits

`DEFAULT_WORLD_PACK_LIMITS` holds every size bound, as a guard against hostile or runaway source.
The world's owner raises one by passing `limits: { name: value }` in the `WorldPackPorts` given to
`buildWorldPack`. A value below the default, a non-integer or an unknown name is `MALFORMED_SOURCE`
at `ports.limits.<name>`. Limits are not part of the artifact.

| Limit | Default | Bounds |
| --- | --- | --- |
| `resources` | 1024 | memory and hashing work; about 80 actors with their archetypes, traits, policies and spaces fit |
| `resourceBytes` | 1,048,576 | one resource, decoded in memory |
| `seedCommands` | 1024 | commands replayed at world start |
| `capabilities` | 256 | capabilities checked on every command |
| `capabilityCommands` | 64 | commands one capability names |
| `regions` | 64 | regions per space, scanned by membership tests |
| `migrationSteps` | 256 | steps per migration resource |

Payload depth (32) is a format bound, not a size limit, and cannot be raised.

The owner sets raises as configuration: `WORLD_PACK_LIMITS`, a JSON object such as
`{"resources":2048}`, read by `parseWorldPackLimits`. A malformed value throws; it never falls back
to the defaults.

- The `clockgrove` CLI reads it from its environment for every `pack` and `simulate` command.
- The runtime's birth workflow reads its `WORLD_PACK_LIMITS` binding.
- The simulator takes the raises as `packLimits` on `SimulatorPorts`; `createSimulatorPackPorts`
  passes them on, so `seedGenesis`, `previewSeedProjection` and `runScenario` use them.

Build and seed a pack with the same raises. A pack over a default, seeded without its raise, is
`LIMIT_EXCEEDED`.

## Schema version

`WORLD_PACK_SCHEMA_VERSION` is `2`, the one manifest format. `buildWorldPack` and
`validateWorldPack` refuse any other `schemaVersion`, including `1`, with
`UNSUPPORTED_SCHEMA_VERSION` at `manifest.schemaVersion`. No manifest is converted from another
version.

An optional `clockgrove.graph-extraction-policy` policy resource opts text ingestion into graph
proposals. It declares extractor/version, claim and identity confidence floors in basis points,
and a bounded structured model gateway alias and budget. Compilation rejects invalid floors,
duplicate policies or malformed route settings. See [world graph](../../../docs/protocols/world-graph.md#text-extraction).

### Death policy

Optional `clockgrove.death-policy` requires exactly `type`,
`schemaVersion: 1`, and `privateMemories: "retain" | "inaccessible"`.
Duplicates yield `DUPLICATE_POLICY`; missing, unknown, and invalid fields yield
`MISSING_FIELD`, `UNKNOWN_FIELD`, and `INVALID_POLICY` at field paths.
SDK validates; runtime application delivered separately: identity/causal references
persist, sessions lock, memories stay private under either choice, retrieval/consolidation
stop, outgoing ties freeze. Survivors revise ties/household knowledge through perception or
attributed testimony only. Commitments/subscriptions end with recorded dispositions;
these fixed consequences grant neither memory access nor omniscience.

### Materiality policy

`clockgrove.materiality-policy` requires `weights`:
`semanticImportance`, `relationshipRelevance`, `memberRelevance`, `novelty`,
`consequence`, `unresolvedPromises`, `lifecycle`, `safety`, and `currentInterest`.
Weights: nonnegative safe integers; zero disables inputs.
Negative zero/unknown/missing fields fail at exact paths. Optional, unique; ranking grants no access.

### Ecology envelopes

An optional `clockgrove.ecology-envelope-policy` resource declares exactly `type`,
`schemaVersion: 1`, `windowMs` and `measures`. At most one is allowed; another is
`DUPLICATE_POLICY`. `windowMs` is a positive safe integer of simulation milliseconds.
`measures` contains exactly the eight entries below, each exactly `{ min, max }`.
Both bounds are nonnegative safe integers, inclusive, with `min <= max`.
The pack chooses its window and bounds; the engine supplies no default envelope.

| Measure | Unit |
| --- | --- |
| `population` | Living actors at sampling time |
| `foodAvailability` | Total edible quantity in native resource units at sampling time |
| `averageUnmetNeeds` | Mean unmet needs in integer basis points, 0–10000, at sampling time |
| `shelterUse` | Share of living actors using shelter in integer basis points, 0–10000, at sampling time |
| `eventVolume` | Journaled events during the declared window |
| `modelCalls` | Model calls during the declared window |
| `dormantActivations` | Dormant actor activations during the declared window |
| `storageGrowth` | Storage growth in bytes during the declared window |

`parseEcologyEnvelopePolicy` returns a frozen typed declaration. Both `validateWorldPack`
and `buildWorldPack` validate the resource. Missing and unknown fields are `MISSING_FIELD`
and `UNKNOWN_FIELD`; malformed values and reversed bounds are `INVALID_POLICY`, with the
precise field path. Resource hashes commit the declaration into the built artifact.
This SDK contract validates envelopes only; measurement, intervention and operator controls
are separate runtime behavior. Declaring an envelope never creates or corrects resources.

