# Hashing and output

## Hash inputs

Each hash is `sha256(canonicalBytes(document))` over a `{ kind, version: 1, ... }` document.

| Hash | Inputs |
| --- | --- |
| `resourceManifestHash` | archetype, trait, actor, policy, cognitive-seed, space and rule entries: field, id, version, path, sha256; each list sorted by id and version |
| `assetManifestHash` | `{ kind: "clockgrove.world-pack.asset-manifest", version: 1, assets }`, the declared asset ids sorted by id, plus `cueBindings` sorted by cue when nonempty |
| `migrationSetHash` | migration entries sorted by `fromPackVersion`: id, version, path, sha256, `fromPackVersion`, `toPackVersion` and the ordered steps (key, type, version, payload) |
| `contentHash` | schema version, id, version, engine range, build tool version, resolved dependencies, components, those three hashes, random streams, `expectedSeedProjectionHash`, clock policy, optional [opening run](opening-run.md), sorted capabilities, ordered seed commands, behaviour policy and any [published copy](../../simulator/docs/cli.md#published-copies)'s visitor policy |

Lists are sorted before hashing, so manifest key order, list order and resource order never change
a hash. Any changed resource byte, asset id, version or dependency does. The `media/` files are in no hash:
hashes are public, and one would tell anyone who has a recording which thing holds it. The policy's words and file names are.

[word-budget]: # (202)

## Immutable output

`buildWorldPack` returns `{ artifact, bytes }`. `artifact` is a frozen `WorldPackArtifactRef`:
`packId`, `version`, `contentHash`, `engineCompatibility`, `resourceManifestHash`,
`assetManifestHash`, `migrationSetHash`, `buildToolVersion`. `bytes` is a frozen record of canonical bytes:
`artifact` (the reference itself) and the four hashed documents, `content`, `resourceManifest`,
`assetManifest` and `migrationSet`. Typed arrays cannot be frozen; treat them as read-only. Inputs are never mutated.

[word-budget]: # (58)
