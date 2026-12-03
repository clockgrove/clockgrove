# Source and compatibility

## Source

`source = { manifest, resources, dependencyArtifacts }`.

- `manifest` is the PRD 24.5 manifest. Source uses `id`; only the built artifact has `packId`.
- `resources` maps normalized relative paths (no `..`, no leading `/`, at most 256 bytes) to
  `Uint8Array` bytes (at most `limits.resources` resources of `limits.resourceBytes` each; see Size limits). Every resource must be referenced by
  exactly one manifest entry and match its declared `sha256`.
- `dependencyArtifacts` are the only dependency candidates. Nothing is looked up implicitly.

### Closed-world compatibility

Food and water use declared genesis inventory, rainfall collection, finite plant-stage yield and
ordinary finite transfers. Legacy ecology `sources` fields are refused, including empty lists;
remove the field and declare physical causes before building against this contract. Off-screen
agents must be explicit world processes using the same validated commands as characters.
See [closed-world authoring](collections.md#closed-world-authoring) for migration details.

### Resource encoding

Definition, policy and cognitive-seed resources are compact UTF-8 JSON with keys sorted by
UTF-16 order. Integers are safe JSON numbers and `bigint` values are written as
`{"$bigint":"123"}`. Decoding is strict: invalid UTF-8, invalid JSON, non-integer numbers and
malformed `$bigint` text are `MALFORMED_RESOURCE`. Use `encodeResource` / `decodeResource`.

## Compatibility rules

- `schemaVersion` is `1` (upcast) or `2`; the engine version is `1.0.0`.
- `engineCompatibility` and dependency `versionRange` use only `>=A.B.C <D.E.F`. The engine must
  be in range (`ENGINE_INCOMPATIBLE`).
- Pack versions are explicit `A.B.C`. A plan or document names a pack by id and major version
  (`fixture-hall@1`, `test-world@1`).
- A content change bumps the pack version: once a committed pack's content differs from what was
  qualified or released under its version, the change raises the minor version (`1.0.0` to `1.1.0`,
  decided by the maintainer on 2026-10-27 in issue 802). The major version, and with it the `@1` pin, stays. The
  version is part of the seed projection and of every identity a world derives from it, so the same
  change re-records `expectedSeedProjectionHash`, updates the `pack.version` of the pack's scenario
  and long-run documents, and regenerates its scenario references through the reference review
  ([pack conformance](../../simulator/docs/conformance.md#reviewing-a-changed-reference)).
- A dependency is resolved from the supplied artifacts: none for the id is `MISSING_DEPENDENCY`,
  none in range is `INCOMPATIBLE_DEPENDENCY`, several in range is `AMBIGUOUS_DEPENDENCY`, and a
  pack naming itself is `DEPENDENCY_CYCLE`. The chosen version and content hash are pinned.
- Declared components must exist at the declared version in the domain component registry, and
  every component used by a trait, archetype or actor override must be declared.
- Every archetype and actor is resolved by the domain resolver against the registered traits, so
  missing definitions, cycles and invalid overrides are caught at build time.
- Exactly one clock policy and at least one named random stream are required. Random streams use
  `pure-rand@8.4.2/xoroshiro128plus` version 1, four int32 words, not all zero.
  `expectedSeedProjectionHash` must be a lowercase SHA-256 and is copied verbatim; it is no
  longer compared with the random-stream hash (it becomes the simulator genesis projection hash).
- Schema 2 declares spaces, rules, capabilities and seed commands ([see collections](collections.md)). `migrations` (see
  [Migrations](migrations.md)); a schema-1 manifest predates these collections, so a non-empty one is refused there
  with `UNSUPPORTED_CAPABILITY`.
- At most one `clockgrove.world-behavior-policy` resource is allowed next to the clock policy. So is at most one `clockgrove.actor-command-policy`.
- At most one `clockgrove.perception-policy` (schema version 1) declares which actors have cognition and how they perceive: `actors` (a non-empty list of unique actor ids the pack declares), `modality` (the default: `sight`, `sound`, `smell`, `touch`, `social`, `system` or `interpreted`), `modalities` (event type to modality; may be empty) and `policy` (an audience resolver policy, `version` 3, with `modalities`, `occlusions`, `attention`, `access`, `subscribers` and `viewers`). A second one is `DUPLICATE_POLICY`; a wrong member set, schema version, unknown actor, bad modality, or a policy that is not version 3 or names an observer that is not a pack actor in `occlusions`, `attention`, `access` or `subscribers` is `INVALID_POLICY` at the offending path. The checks are structural; the kernel resolver validates the deep policy at use.
- At most one `clockgrove.belief-policy` (schema version 1) sets how actors learn beliefs from their episodes: `learning` (`on` or `off` for the whole world), `optOutActors` (unique pack actor ids in sorted order whose learning is off) and the integer basis points (0 to 10000) `initialConfidence`, `reinforcement`, `weakening`, `contradictedBelow` and `episodeMemoryValue`. A second one is `DUPLICATE_POLICY`; a wrong member set, schema version, learning value, unknown, duplicate or unsorted actor, or out-of-range number is `INVALID_POLICY` at the offending path. A pack without one gets the engine's default policy, with learning on; see the [kernel belief policy](../../kernel/docs/beliefs.md).
- At most one `clockgrove.relationship-policy` (schema version 1) sets how actors form subjective relationships with one another: `relationships` (`on` or `off` for the whole world), `optOutActors` (unique pack actor ids in sorted order whose relationships are off), `decayIntervalMs` (a positive safe integer of simulation milliseconds), `types` (exactly `trust`, `affection`, `familiarity` and `fear`, each exactly an integer `cap` and `decay` from 0 to 10000) and `evidence` (exactly `presence` and `harm`, each exactly the four types with an integer delta from -10000 to 10000). A second one is `DUPLICATE_POLICY`; an unknown or missing member is `UNKNOWN_FIELD` or `MISSING_FIELD`, and a wrong schema version, relationships value, unknown, duplicate or unsorted actor, non-positive interval, or out-of-range number is `INVALID_POLICY` at the offending path. A pack without one gets the engine's default policy, with relationships on; see the [kernel relationship policy](../../kernel/docs/relationships.md).
- Assets need a media type, exact byte length, SPDX license and provenance, plus four
  required schema-2 keys:
  - `generation`: `null` or `{ provider, model, parametersSha256 }` (64 lowercase hex characters,
    else `INVALID_PROVENANCE`); any other type is `INVALID_PROVENANCE`.
  - `dimensions`: `null` or `{ width, height }`, positive safe integers up to 16384
    (`INVALID_ASSET`).
  - `anchors`: at most `limits.anchors` (64) `{ name, x, y }` entries (`LIMIT_EXCEEDED` beyond that); integers in
    `0..width` and `0..height`; unique names (`DUPLICATE_IDENTITY`); non-empty only when
    `dimensions` is set (`INVALID_ASSET`).
  - `footprint`: `null` or `{ width, depth }`, positive integers up to 256 (`INVALID_ASSET`).

### Licences

An asset `license` is an SPDX identifier or expression parsed by `spdx-expression-parse`:
`MIT OR Apache-2.0` and `(MIT AND CC-BY-4.0)` pass; `Proprietary`, `CC-BY-NC` and any
`LicenseRef-*` or `DocumentRef-*` are `INVALID_LICENSE`.

## Size limits

`DEFAULT_WORLD_PACK_LIMITS` holds every size bound as a safety bound against hostile or runaway
source. The world's owner raises one by passing `limits: { name: value }` in the `WorldPackPorts`
the composition root hands to `buildWorldPack`. A value below the default, a non-integer or an
unknown name is `MALFORMED_SOURCE` at `ports.limits.<name>`. Limits are not part of the artifact.

The simulator takes the same raises as `packLimits` on its `SimulatorPorts`, and
`createSimulatorPackPorts` passes them on, so `seedGenesis`, `previewSeedProjection` and
`runScenario` build, validate and seed under them. The world's owner sets the raises as
configuration, `WORLD_PACK_LIMITS`: a JSON object such as `{"resources":2048}`, read by
`parseWorldPackLimits`. The `clockgrove` CLI reads it from its environment for every `pack` and
`simulate` command, and the runtime's birth workflow from its `WORLD_PACK_LIMITS` binding; absent,
the defaults hold, and a malformed value fails rather than falling back. Build and seed a pack with
the same raises: a pack over a default that is seeded without its raise is `LIMIT_EXCEEDED`.

| Limit | Default | Reason |
| --- | --- | --- |
| `resources` | 1024 | About 80 actors and 100 assets plus their archetypes, traits, policies and spaces, with room to spare; bounds memory and hashing work. |
| `resourceBytes` | 1,048,576 | One resource is decoded in memory. |
| `seedCommands` | 1024 | Seed commands replay at world start. |
| `capabilities` | 256 | Capabilities are checked on every command. |
| `capabilityCommands` | 64 | Commands one capability names. |
| `regions` | 64 | Regions per space; membership tests scan them. |
| `anchors` | 64 | Anchors per asset. |
| `migrationSteps` | 256 | Steps per migration resource. |

Asset dimensions (16384), footprint (256) and payload depth (32) are format bounds, not size
limits, and are not configurable.

## Schema versions and upcasting

`WORLD_PACK_SCHEMA_VERSION` is `2`. Schema 2 has the same top-level manifest fields as schema 1;
each asset additionally carries `generation`, `dimensions`, `anchors` and `footprint`.
`upcastWorldPackManifest(manifest)` is pure and synchronous and never mutates its input. For a
schema-1 manifest it sets `schemaVersion: 2` and, for every asset, adds `generation: null`,
`dimensions: null`, `anchors: []` and `footprint: null`, keeping every other field. Other
manifests are returned unchanged. `buildWorldPack` and `validateWorldPack` upcast schema 1 first,
so a validated pack always has `schemaVersion: 2`, and every schema-1 refusal keeps its code and
path. Any other `schemaVersion` is `UNSUPPORTED_SCHEMA_VERSION` at `manifest.schemaVersion`.

An upcast schema-1 pack must re-record `expectedSeedProjectionHash` (the simulator-computed genesis
projection hash) before seeding.

`test/historic-upcast.test.ts` upcasts committed fixtures under `test/fixtures/historic/`: a
schema-1 manifest, a `clockgrove.needs` version-1 component snapshot and a version-1 event. Each
result is compared with a committed literal SHA-256.

## Asset style presentation data

A world's `reference/asset-style.json` sits beside `reference/presentation.json`, outside
`source.resources` and the simulation manifest. It is versioned independently with
`styleProfileVersion: 1`; changing it does not change the pack content hash or simulation
goldens. Tools can read it with `decodeAssetStyleProfile` from `@clockgrove/contracts`.
See the [complete format](../../../docs/protocols/shared-contracts.md#world-asset-style-profile)
for alpha modes and bounds thresholds, palette strictness, edge kinds and limits for
actor, object, terrain and effect frames. The fixture profile is the pixel-art example.

The asset validator and fixture CLI now enforce this declaration, including soft alpha,
world palette strictness, edge rules and role limits. Assets without a declared profile are
refused with `STYLE_PROFILE_REQUIRED`; malformed profile data is `STYLE_PROFILE_INVALID`.
Asset-manifest version 3 permits frame edges up to the 2048 px platform envelope, within the
profile's role limits and atlas strip budget. A manifest describes the asset: it records no atlas
position (the atlas index the asset build writes holds those), its `palette` may be in any order
and is omitted when the profile's colour mode is `unrestricted`. A manifest that still carries
`atlas` is refused naming `manifest.atlas`, by the decoder and by the external pack check. Generated art requires the complete provenance and provider
grant described in the [manifest contract](../../../docs/protocols/shared-contracts.md#generated-provenance). External
asset commands support validation, atlas builds and golden review from a pinned checkout.
This presentation profile does not replace the SDK's
simulation asset-resource provenance and dimension fields described above.


Asset presentation is separate from simulation content. Declare
`reference/asset-style.json` using the versioned
[style-profile contract](../../../docs/protocols/shared-contracts.md#world-asset-style-profile).
World-location validation, atlas builds and golden review use the
[external asset commands](../../assets/docs/pipeline.md#external-world-commands)
from a pinned Clockgrove checkout; no world npm package is needed.

Audio is presentation data too (issue 474). A world declares `reference/audio-target.json` beside
`reference/presentation.json` and its clips as `kind: "audio"` asset manifests; the presentation's
optional `audio` field binds a soundtrack and the pack's actor events (a name, the trigger in the
actor's committed state that fires it, `move` or `arrive`, optionally limited to selected-action
kinds, an optional repeat interval, a sound or variant set and a drop priority) to them,
per the [pack presentation contract](../../../docs/protocols/shared-contracts.md#asset-manifests-and-pack-presentation).
The web client fires each event from the actor's committed movement and activity in the scene feed,
whatever the actor's species or art, and plays it ([world audio](../../../docs/protocols/world-presentation.md#world-audio-474)).
None of it is pack source: changing it changes no pack content hash, state hash or golden.
