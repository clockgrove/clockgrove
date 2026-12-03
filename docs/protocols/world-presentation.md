# World inputs

Clockgrove is an engine: it simulates a world and serves it through the renderer-neutral scene
protocol. A world gives the engine two inputs, its pack and an optional `runtime.json`. Neither grants
authority; existing observation, conversation and command grants still apply. How the world looks and
sounds (its theme, art, audio, materials and their review) belongs to the client that draws it, not
to the engine.

## The pack

A world pack declares the world's simulation: spaces, archetypes, actors, capabilities, rules, policies
and seeds ([world pack SDK](../../packages/world-pack-sdk/docs/source-and-compatibility.md)). Its
`assets` entries are identities only, each exactly `{ "id": "<identity>" }`; the engine refers to an
asset by that id and never reads its files. What an id looks like, its files, style, licence and
review belong to the client that draws it ([shared contracts](shared-contracts.md#asset-ids)).

## Dependency direction

Worlds may consume platform packages; platform code may not import non-fixture worlds. The
boundary checks inspect imports and package dependency declarations, and dependency-cruiser
checks resolved module edges. The fixture is the deliberate test-world exception.

The world-identifier check fails the build when platform source contains a configured world
identifier. It distinguishes the platform's `clockgrove.` protocol namespace from a world's
namespace. The scan includes JSON source; its identifier configuration is explicitly allowlisted
in `scripts/world-boundaries.json`. Only `worlds/fixture` and `worlds/playground` are permitted
platform world inputs.

## External local session

Install a separate Clockgrove source checkout at an exact commit as described in
[pack conformance](../../packages/simulator/docs/conformance.md#external-worlds-from-a-pinned-checkout).
The local runtime also needs the repository's pinned PostgreSQL and pgvector toolchain;
see the [development reference](../runbooks/development.md). From the world repository:

```sh
node ../clockgrove/scripts/dev-world.mjs --pack worlds/sample
```

The pack path resolves from the caller's working directory, so the world remains outside the
platform checkout. The command provisions the selected pack in disposable PostgreSQL and starts
the native workerd runtime; it serves the protocol alone, no web shell or static assets. It reads
optional `runtime.json` beside the pack's manifest, serializing `model` (and `approver`) into the
runtime bindings described below; an omitted runtime file uses the generic model defaults. It
prints one JSON ready line with the origin and the owner's and a player's credentials
([development reference](../runbooks/development.md#local-world)). Ctrl-C stops it and removes its
database and runtime storage; the four-hour session bound (`--hours`) also stops it. This local
composition is a development session, not a production deployment. Inside a platform checkout the
command is `pnpm dev:world`.

Any client connects to the ready line's origin through the protocol alone.

## Surface state in the scene (#267)

A world remembers what its actors do to it as graded surface state: pack-declared zones whose
channels (wear, mud, depth…) sit in named, overlapping bands and keep a short ring of recent marks
([surfaces](../../packages/domain/docs/surfaces.md)). That state is canonical. Its look is the
client's: derived from the state, never stored. The test for canonical state: an actor could notice
it later, or the human could ask why it is there. The zone and mark budgets are the pack's own
(`SURFACE_BUDGET_EXCEEDED`, [SDK refusal codes](../../packages/world-pack-sdk/docs/refusal-codes.md)).

The runtime projects the facts into the scene's optional `surfaces` field
([realtime projection](realtime-projection.md)), the same way for the live scene and a flashback
frame: the rain the world holds against its schedule, if any (a simulated value), and for each
declared zone in the policy's order whose host is in the scene (a projected object, or a region in a
projected frame, given by its frame and two-axis bounds), each channel settled at the scene's
simulation time under that hold, with its band set, the zone's `markCapacity`, and `marks`, a copy
of the zone's ring, oldest first (who, when, where, how hard). A mark's `actorId` is the marking
actor when the scene projects it and null otherwise: a scene never names an entity it does not
project. The scene reader loads the installed behaviour policy whenever the world has surface state.
Every value is a function of state, so replay and catch-up give a client the same facts.

## Runtime inputs

`runtime.json` carries exactly two fields, `model` and `approver`. Deployment tooling serializes them
into the runtime bindings below; the platform does not discover or import this file. The native test
composition does this for the explicitly selected pack; the reference world's `approver` names
`principal-runtime`, the operator that composition provisions.

`WORLD_MODEL_CONFIG` binds a JSON object with `alias`, `modelName`, `identity`, `sceneLabel`, `commandPrefix`
and `aliases`. The alias definitions retain the model gateway's provider-neutral route,
credential-reference, token-limit, timeout and price contract. `identity` supplies the world's
actor identity, and `sceneLabel` supplies its place label; platform instructions still protect grants and treat retrieved text as untrusted.
The command prefix preserves a world's command idempotency identity across deployments.
An optional `context` object sets the world's actor context budget (`tokenBudget`, 256 to 65,536
estimated tokens, 4,096 by default) and history window (`historyWindow`, 1 to 64 messages, 16 by
default). A value out of range refuses the configuration
([context settings](context-assembly.md#world-context-settings)).
Omitted model configuration uses the generic actor defaults. Credentials are environment references
resolved by provider adapters and never belong in world JSON.

`WORLD_APPROVER` binds the world owner's approver of protected external writes that route to an
operator, `{"principal":"<id>"}` or `{"role":"<role>"}`; absent, such a write is refused
`approver_unconfigured` ([runtime runbook](../runbooks/runtime.md)). Any other value refuses the
composition.
