# World inputs

A world gives the engine two inputs: its pack and an optional `runtime.json`. Neither grants
authority; observation, conversation and command grants still apply. How the world looks and
sounds (theme, art, audio, materials and their review) belongs to the client that draws it.

[word-budget]: # (46)

## The pack

A world pack declares the world's simulation: spaces, archetypes, actors, capabilities, rules,
policies and seeds ([world pack SDK](../../packages/world-pack-sdk/docs/source-and-compatibility.md)).
Its `assets` entries are identities only ([asset ids](shared-contracts.md#asset-ids)).

[word-budget]: # (29)

## Dependency direction

Worlds may import platform packages; platform code may not import a world other than the fixture.
The boundary checks inspect imports, package dependency declarations and resolved module edges.

The world-identifier check fails the build when platform source, JSON included, contains a world
identifier listed in `scripts/world-boundaries.json`. The platform's own `clockgrove.` namespace is
allowed. Only `worlds/fixture` and `worlds/playground` are platform world inputs.

[word-budget]: # (64)

## External local session

Install a Clockgrove checkout at an exact commit as described in
[pack conformance](../../packages/simulator/docs/conformance.md#external-worlds-from-a-pinned-checkout).
The local runtime also needs the pinned PostgreSQL and pgvector toolchain
([development reference](../runbooks/development.md)). From the world repository:

```sh
node ../clockgrove/scripts/dev-world.mjs --pack worlds/sample
```

Inside a Clockgrove checkout the command is `pnpm dev:world`.

- The pack path resolves from the caller's working directory, so the world stays outside the
  Clockgrove checkout.
- It provisions the pack in a disposable PostgreSQL database and starts the workerd runtime. It
  serves the protocol only: no web shell, no static assets.
- It reads `runtime.json` from the pack directory into the runtime bindings below. Without one, the
  generic model defaults apply.
- It prints one JSON ready line with the origin and the owner's and a player's credentials
  ([local world](../runbooks/development.md#local-world)). Any client connects to that origin.
- Ctrl-C stops it and removes its database and runtime storage. It also stops after `--hours`
  (default 4).

This is a development session, not a production deployment.

[word-budget]: # (165)

## Surface state in the scene

A world keeps what its actors do to it as graded surface state: pack-declared zones whose channels
(wear, mud, depth…) sit in named, overlapping bands and keep a short ring of recent marks
([surfaces](../../packages/domain/docs/surfaces.md)). That state is canonical; its look is the
client's, derived and never stored. State is canonical when an actor could notice it later or a
person could ask why it is there. Zone and mark budgets are the pack's own
(`SURFACE_BUDGET_EXCEEDED`, [SDK refusal codes](../../packages/world-pack-sdk/docs/refusal-codes.md)).

The runtime projects these facts into the scene's optional `surfaces` field, the same way for the
live scene and a flashback frame. Its wire shape is in the
[scene protocol](scene-protocol.md#surfaces). The runtime sends:

- the rain the world holds against its schedule, if any;
- each declared zone whose host is in the scene, in the policy's order: a projected object, or a
  region in a projected frame;
- each channel settled at the scene's [simulation time](../world-and-play.md#time) under that hold, with its current bands;
- the zone's `markCapacity` and its marks, oldest first. A mark's `actorId` is `null` when the
  scene does not project the marking actor.

Every value is a function of state, so replay and catch-up give a client the same facts.

[word-budget]: # (208)

## Runtime inputs

`runtime.json` has exactly two fields, `model` and `approver`. Deployment tooling serializes them
into the bindings below; the runtime never reads the file itself.

`WORLD_MODEL_CONFIG` binds a JSON object:

| Field | Meaning |
| --- | --- |
| `alias`, `aliases`, `modelName` | Model gateway routes: provider-neutral route, credential reference, token limit, timeout and price. |
| `identity` | The world's actor identity. Platform instructions still protect grants and treat retrieved text as untrusted. |
| `sceneLabel` | The world's place label. |
| `commandPrefix` | Keeps the world's command idempotency identity across deployments. |
| `context` | Optional actor context budget and history window ([context settings](context-assembly.md#world-context-settings)). |

Omitted model configuration uses the generic actor defaults. Credentials are environment
references resolved by provider adapters; they never go in world JSON.

`WORLD_APPROVER` names who approves protected external writes that route to an operator:
`{"principal":"<id>"}` or `{"role":"<role>"}`. Absent, such a write is refused
`approver_unconfigured` ([runtime runbook](../runbooks/runtime.md)). Any other value refuses the
composition.

[word-budget]: # (238)
