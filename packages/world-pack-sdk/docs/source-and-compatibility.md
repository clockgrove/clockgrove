# Source and compatibility

## Source

`source = { manifest, resources, media?, builtAs?, dependencyArtifacts }`.

- `manifest` uses `id`; only the built artifact has `packId`.
- `resources` maps normalized relative paths (no `..`, no leading `/`, at most 256 characters) to
  `Uint8Array` bytes, within the [size limits](#size-limits). Each resource has exactly one declaration with `id`, `version` and `path`.
  The SDK hashes the exact bytes during validation. The built copy includes `sha256` for each resource.
- `media` maps paths to `{ bytes, type? }`, exactly the files the visitor policy's
  [found media](visitor-policy/found-media.md) name (`namedMediaFiles`); their reader finds `type` from the bytes.
- `builtAs` marks a copy without those files, as a pack artifact: the `contentHash` of the build that
  checked them. One that builds another is refused: `MISSING_MEDIA_FILE`. In a published copy
  (`withholdMedia`) a thing's `media` also says `"withheld": true` in place of the file's name,
  `assetId` and words. `contentHash` covers that policy too: one changed or without `builtAs` is
  `HASH_MISMATCH`, one naming a file `MISSING_MEDIA_FILE`. Never run a world from such a copy.
- `dependencyArtifacts` alone supply dependencies.

Food and water come only from declared causes; the ecology `sources` field is refused
([closed-world authoring](collections.md#closed-world-authoring)).

### Resource encoding

Definition, policy and cognitive-seed resources are compact UTF-8 JSON with keys in UTF-16 order.
Integers are safe JSON numbers; a `bigint` is `{"$bigint":"123"}`. Invalid UTF-8 or JSON,
non-integer numbers and malformed `$bigint` text are `MALFORMED_RESOURCE` (`encodeResource`,
`decodeResource`).

## Compatibility rules

- `schemaVersion` is `2` ([schema version](#schema-version)). The engine version
  (`WORLD_PACK_ENGINE_VERSION`) is `1.0.0`.
- `engineCompatibility` and dependency `versionRange` take only `>=A.B.C <D.E.F`. An engine outside
  the range is `ENGINE_INCOMPATIBLE`.
- Pack versions are explicit `A.B.C`. Docs name a pack by id and major version
  (`fixture-hall@1`).
- Changing committed content increments the minor version (`1.0.0` to `1.1.0`, keeping `@1`),
  affecting seed projection and derived identities. Update
  scenario and long-run `pack.version`, and regenerate scenario references
  ([pack conformance](../../simulator/docs/conformance.md#reviewing-a-changed-reference)).
- Dependencies resolve from the supplied artifacts. None for the id is `MISSING_DEPENDENCY`; none
  in range is `INCOMPATIBLE_DEPENDENCY`; several in range is `AMBIGUOUS_DEPENDENCY`; a pack naming
  itself is `DEPENDENCY_CYCLE`. The chosen version and content hash are pinned.
- Declare every trait, archetype and actor override component at a registered domain version.
- The domain resolver resolves every archetype and actor at build time, catching missing
  definitions, cycles and invalid overrides.
- Exactly one [clock](../../../docs/world-and-play.md#time) policy and at least one named random stream are required. Streams use
  `pure-rand@8.4.2/xoroshiro128plus` version 1: four int32 words, not all zero.
- The build derives `expectedSeedProjectionHash` through the simulator's `seedProjection` port.
  Use `createSimulatorPackPorts` to build author source. Store the returned `WorldPackBuild.source`
  with the artifact. Rebuilding that copy verifies its resource pins and genesis verifies the projection.
- Schema 2 adds spaces, rules, capabilities and seed commands ([collections](collections.md)) and
  [migrations](migrations.md). A schema-1 manifest with any of these nonempty is
  `UNSUPPORTED_CAPABILITY`.
- Each `assets` entry is exactly `{"id":"<identity>"}`, without resource bytes. Extra fields cause
  `UNKNOWN_FIELD`, repeated ids `DUPLICATE_IDENTITY`. Clients own files, style, licensing and review.
- Optional `cueBindings` maps each [scene cue kind](../../../docs/protocols/scene-protocol.md#transient-cue)
  once at most to an effect, sound or both.
  `[{"cue":"splash","effect":"water.spray","sound":"water.slosh"}]` requires both ids in `assets`.
  Clients resolve matching cues through the built asset manifest. No extra fields are allowed.

### Policy resources

At most one of each: a second is `DUPLICATE_POLICY` (clock aside); an unknown type
`UNSUPPORTED_POLICY`.

| Type | Contract |
| --- | --- |
| `clockgrove.materiality-policy` | optional, exact `{ type, weights }`; see below |
| clock policy | exactly one, optional [`time`](../../../docs/protocols/time-with-play.md): `MISSING_CLOCK_POLICY`, `DUPLICATE_CLOCK_POLICY`, `INVALID_CLOCK_POLICY` |
| `clockgrove.world-behavior-policy` | [collections](collections.md), [places](../../../docs/protocols/places.md); `policy.ownership` says [whose things are whose](../../domain/docs/ownership.md) |
| `clockgrove.actor-command-policy` | [collections](collections.md) |
| `clockgrove.visitor-policy` | optional [visitor spaces, exits and descriptions](visitors.md) |
| `clockgrove.crisis-referral-policy` | `version`, `text`, `resource`, `steering`: the operator's wording |
| `clockgrove.ai-disclosure-policy` | optional, exact `{ type, version, text, minorsWarning }`: the operator's AI disclosure and minors warning wording; `version` at most 256 bytes, the policy at most 8 KiB |
| `clockgrove.perception-policy` | see below |
| `clockgrove.ecology-envelope-policy` | [Ecology envelopes](ecology-envelopes.md) |
| `clockgrove.belief-policy` | see below; absent means the engine default, learning on ([kernel beliefs](../../kernel/docs/beliefs.md)) |
| `clockgrove.deed-policy` | optional: what [deeds](../../kernel/docs/deeds.md#the-policy-resource) do to regard |
| `clockgrove.structural-relationships` | Optional v1 catalog of `kinds`; initial `relationships` have unique IDs, a declared kind and placed actors `fromId`, `toId`. |
| `clockgrove.relationship-policy` | see below; absent means relationships on ([kernel relationships](../../kernel/docs/relationships.md)) |

**Perception policy** (schema version 1)

- `actors` lists unique cognitive pack actors (nonempty).
- `modality` defaults events to `sight`, `sound`, `smell`, `touch`, `social`, `system` or `interpreted`.
- `modalities` maps event types to overrides (possibly empty).
- `policy` requires audience resolver `version` 3, `modalities`, `occlusions`, `attention`,
  `access`, `subscribers` and `viewers`.
- Optional `knownSounds` maps one of `actors` to the pack actors whose sound it knows from the next
  room, e.g. `{"beacon.pilot": ["beacon.bell"]}` ([characters](../../kernel/docs/characters.md)).
- Optional `resourceModalities` lists unique senses (nonempty), e.g. `["smell", "sight"]`.
  Any listed sense granting full detail at decision time adds food or water candidates beyond
  utility `perceptionRange` without creating memories. Ranges come from `policy.modalities`.
  Weather, occlusion, attention and access still apply. Omission preserves ordinary decisions.

With learning enabled, witnessing `resource.consumed` in full can make the remembered holder
a later target. The [salience model](../../kernel/docs/salience.md) judges observations the table
drops. Fallback keeps the table result.

Invalid fields, versions, actors or modalities yield `INVALID_POLICY` at their path.
Observers in `occlusions`, `attention`, `access` and `subscribers` must be pack actors.
The kernel validates deeper resolver semantics at use.

**Belief policy** (schema version 1)

- `learning` sets world-wide `on` or `off`.
- `optOutActors` lists exempt pack actor ids, sorted and unique.
- `initialConfidence`, `testimonyConfidence`, `reinforcement`, `weakening`, `contradictedBelow`,
  `episodeMemoryValue` and `assumedFreshness` take integer basis points, 0 to 10000.
- `guesses` is optional: [rules by which characters guess](../../kernel/docs/guesses.md#the-rules).
  Every actor, object and place a rule names must be the pack's.

Invalid fields, version, learning mode, actors or numbers yield `INVALID_POLICY` at their path.

**Relationship policy** (schema version 1)

- `relationships` sets world-wide `on` or `off`.
- `optOutActors` lists exempt pack actor ids, sorted and unique.
- `decayIntervalMs` takes positive safe integer simulation milliseconds.
- `types` requires exactly `trust`, `affection`, `familiarity` and `fear`, each with only integer
  `cap` and `decay`, 0 to 10000.
- `evidence` requires exactly `presence` and `harm`, each mapping exactly those four types
  to integer deltas from -10000 to 10000.

Extra or missing fields yield `UNKNOWN_FIELD` or `MISSING_FIELD`.
Invalid version, mode, actors, interval or numbers yield `INVALID_POLICY` at their path.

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
Runtime applies separately: identity/causal references
persist, sessions lock, memories stay private under either choice, retrieval/consolidation
stop, outgoing ties freeze. Survivors revise ties/household knowledge through perception or
attributed testimony only. Commitments/subscriptions end with recorded dispositions;
memory access and knowledge remain restricted.

### Materiality policy

`clockgrove.materiality-policy` requires `weights`:
`semanticImportance`, `relationshipRelevance`, `memberRelevance`, `novelty`,
`consequence`, `unresolvedPromises`, `lifecycle`, `safety`, and `currentInterest`.
Weights: nonnegative safe integers; zero disables inputs.
Negative zero/unknown/missing fields fail at exact paths. Optional, unique; ranking grants no access.

## Physics materials

A physics state may declare a [`surface`](../../domain/docs/component-catalog.md#physics-surface).
A `material` equal to a class name uses that class. `buildWorldPack` classifies each other
material lacking a `surface`, on traits, archetypes and actors' physics overrides: one
`ports.materialDecision.decide` call (`MaterialDecisionPort`) offers the class list, within its call
`budget`. A listed pick records `classified: true`; anything else, or no port or budget, records
`generic`, `classified: false`. A port decides each material once.

`WorldPackBuild.materialClasses` (`MaterialClassRecord[]`, sorted by material) is hashed into the
content when nonempty. `WorldPackBuild.source` is the input with that record as the manifest's
`materialClasses`: store and seed it (`clockgrove pack build` writes it into the pack's `manifest.json`). Rebuilding it reuses every entry without calls, keeping the
hash. Validation fills classified surfaces only for ids outside the common and pack tables. It exposes the
record as `materialClasses`; provisioning keeps it so installed definitions get the same surface.
Malformed entries refuse with `MALFORMED_SOURCE` (repeats `DUPLICATE_IDENTITY`).
