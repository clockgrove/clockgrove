# Genesis

## Genesis bundle

The bundle is the canonical document hashed into `bundleHash`. Every field is always present:

- `kind`: `clockgrove.genesis-bundle`; `version`: `1`; `simulatorVersion`: `SIMULATOR_VERSION`.
- `engineVersion`: the world-pack engine version used to seed.
- `artifact`: the eight artifact reference fields (`packId`, `version`, `contentHash`,
  `engineCompatibility`, `resourceManifestHash`, `assetManifestHash`, `migrationSetHash`,
  `buildToolVersion`).
- `world`: `{ tenantId, worldId, timelineId, partitionId }`, derived from `packId` and `version` only
  (not `contentHash`, which covers the expected seed projection hash).
- `clock`: the pack clock policy. `cognitiveSeeds`: the pack cognitive seed entries.
- `genesisCommandId`: derived from `packId` and `version`.
- `seedCommands`: `{ key, type, version, commandId }` per seed command, in manifest order. Each
  `commandId` is derived from `packId`, `version` and the seed key, so all ids are distinct.
- `events` and `decisionTraces`: every kernel event and decision draft of the seed commands, in
  execution order.
- `schedules`: the schedule queue after seeding.
- `counters`: `{ seedCommands, events, schedules }`.
- `state`: the world state after the last seed command.
- `initialStateHash` and `finalStateHash`: the kernel's `worldStateFingerprint` of the state
  before any seed command, and of `state`.
- `seedProjection`: `{ expected, actual }`, equal in every successful bundle.
- `randomState`: kernel `serializeNamedRandomState` of the pack random streams after seeding.
- `bundleHash`: SHA-256 of the canonical bytes of the bundle without this field.

[word-budget]: # (215)

## Initial state

The initial state has revision 0 and simulation time equal to the [clock](../../../docs/world-and-play.md#time) policy epoch. It has a frame for
every declared space (with its regions and anchor graphs) and one entity per actor with a `placement`, in
actor id order.

When the behaviour policy declares optional sections, the state also carries their records. The domain
`*Disagreement` helpers check each; a disagreement is `INVALID_INITIAL_STATE` at `manifest`.

After the seed commands, the seeded world and its schedules pass every state check over the whole
world (`checkWholeWorld`, [live rows](../../kernel/docs/live-world.md#whole-state-checks)), since
an act on a place checks only its place. A world with no behaviour policy passes the checks that read
no policy: the state's validity and the entity budget with its pinned archetypes. A refusal is
`INVALID_INITIAL_STATE` at `manifest`, naming the check and its path. `pack build` runs this seed
run before it writes the artifact, and a world's birth runs it too.

- `environment`: `deriveEnvironmentState(policy.environment, epoch)`. `weather.rainIntensity` stays 0
  until a seed command or the kernel changes it.
- `ecology`: one `perishables` entry per policy holder, in policy order. `arrivedAt` is the epoch when the
  holder holds a positive food quantity, else `null`. One `plants` entry per policy plant, with `stage`,
  `growingMs`, `wetness` and `wetnessRemainder` 0 and `integratedAt` the epoch.
- `wellbeing`: one entry per needs actor, in object id order: `thirst` 0, `thirstRemainder` 0, `health`
  10000, `healthRemainder` 0, `comfort` from `deriveComfort`, `integratedAt` the actor's
  `needs.integratedAt`.
- `boundaryExchanges`: `{ boundaryId, supplyRemaining, absorbRemaining }` per declaration, in order, from
  each finite `supply` and `absorb` quota. Declared empty lists stay empty.
- `utility`: no state of its own; see scripted cognition below.
- `lifecycle`: one entry per needs actor, in object id order. `householdId`, `parentIds`, `generation` and
  `bornAt` come from the actor's lifecycle seed. `stageIndex` is `deriveLifecycleStage(kind, bornAt,
  epoch)`, where `kind` is `lifecycleForKind(policy.lifecycle, archetypeId)`. An actor whose archetype is
  in no declared kind is outside the lifecycle: `stageIndex` 0, and it never ages, dies of age or
  conceives. `conceptions` is 0; `lastBirthAt`, `gestation` and `death` are `null`. `households` lists the
  distinct household ids, sorted. Refusals are in [Refusal codes](refusal-codes.md); `parentIds` may
  name at most two other declared needs actors.

**Actor lifecycle seed.** An actor document may carry `lifecycle: { householdId, parentIds, generation,
bornAt }`; the SDK checks its shape. It is used only for actors with needs, and only when the policy
declares `lifecycle`.

**Scripted cognition.** A cognitive seed `{ type: "clockgrove.scripted-cognition", schemaVersion: 1,
entries }` seeds `state.scriptedCognition` (`{ schemaVersion: 1, source: "scripted", entries }`) when the
policy declares `utility`. Entries of all such seeds are merged and sorted by `ref`. Without one, the
state has no `scriptedCognition`. Seeds of any other `type` leave the state unchanged. Refusals are
`INVALID_COGNITIVE_SEED`.

An entry may carry `attributedTo`, the object id of the actor the evidence came from. Only `belief`
entries take it. It must name an actor with needs other than the entry's `actorId`; otherwise genesis
refuses `INVALID_COGNITIVE_SEED` at the entry's `attributedTo` path. An attributed entry whose
`effectiveAt` is after the attributing actor's death is never effective (kernel
[utility decisions](../../kernel/docs/utility-decisions.md)).

[word-budget]: # (508)

## Seeding

`seedGenesis` runs these steps in order and stops at the first refusal:

1. Input shape: a plain record with exactly `artifact` and `source`; the artifact has exactly its eight
   string fields.
2. `artifact.engineCompatibility` contains the engine version.
3. The SDK builds `source`; its refusals pass through unchanged.
4. Each artifact field is compared with the built artifact.
5. A pack with seed commands needs a behaviour policy. Scripted cognition seeds are checked. Seed
   payloads must be plain data whose `schemaVersion` equals the seed version. Then the initial state,
   schedules and random streams are built.
6. Seed commands run in manifest order through `executeWorldKernel` at the epoch, each expecting the
   revision the previous one produced.
7. The seed projection is computed and compared with `expectedSeedProjectionHash`.
8. The bundle is assembled, hashed and encoded.

[word-budget]: # (134)

## Seed projection

The seed projection hash is the SHA-256 of `canonicalBytes` of:

```
{
  kind: "clockgrove.seed-projection",
  version: 1,
  state,        // the world state after seeding
  schedules,    // the schedule queue after seeding
  randomState   // serializeNamedRandomState of the manifest streams after seeding
}
```

A pack records the hash in `expectedSeedProjectionHash`; seeding refuses when it differs. Get the value
with `previewSeedProjection` or from a conformance failure ([conformance](conformance.md#authoring-values-from-failures)).

[word-budget]: # (73)
