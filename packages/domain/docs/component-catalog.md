# Bounded component catalog

`src/components/catalog/index.ts` exports `createInitialComponentCatalog()` and the production state
schemas and types. The factory returns an immutable tuple of thirteen descriptors, in table order.
Each descriptor has `type`, `version`, `schema`, `canonicalCodec`, `validateState` and `redact`, and imports no registry or resolver. Registry and composition are in
[components](components.md) and [component composition](component-composition.md).

| Type | Version | State |
| --- | --- | --- |
| `clockgrove.identity` | 1 | `objectId: ObjectId`, `displayName: string`, `aliases: readonly string[]`, optional `owner: PrincipalId` |
| `clockgrove.archetype` | 1 | `archetype: {id: string, version: number}`, `traits: readonly {id: string, version: number}[]` |
| `clockgrove.spatial-transform` | 1 | `spaceId: SpaceId`, `pose: SemanticPose`, optional `locationId: ObjectId` |
| `clockgrove.needs` | 1 | `WorldNeeds`: `hunger`, `wetness`, `integratedAt`, `hungerRemainder`, `wetnessRemainder` |
| `clockgrove.weather-exposure` | 1 | `rainProtection: number` (basis points): the object's own protection, such as a coat. In rain the larger of it and its shelter's protection applies. It never makes the object a shelter |
| `clockgrove.containment` | 1 | `kind: "object" \| "persona-inventory"`, `capacity: number`, optional `containerId: ObjectId` |
| `clockgrove.resource` | 1 | `kind: "food" \| "water"`, `quantity: number` |
| `clockgrove.lifecycle` | 1 | `status: "active" \| "retired" \| "dead"` |
| `clockgrove.portal` | 1 | `status: "open" \| "closed"`, `endpoints`: two places ([Portal component](#portal-component-rw-0104)) |
| `clockgrove.conversation-mode` | 1 | `mode: "cognitive" \| "interpreted" \| "canonical"` ([Conversation mode](#conversation-mode-component-rw-0501)) |
| `clockgrove.shelter` | 1 | `rainProtection: number` (basis points), optional `coverRadius: bigint` (fixed point, nonnegative). Declares the object a shelter. Without `coverRadius` it covers only its own coordinates; with it, every position in its space and frame within that Euclidean distance (inclusive) |
| `clockgrove.personality` | 1 | `traits: readonly string[]`, `preferences: readonly ObjectId[]`, `aversions: readonly ObjectId[]`, `communicationStyle: string` ([Personality](#personality-component-rw-0803)) |
| `clockgrove.physics` | 1 | `movable: boolean`, `mass: number` (grams), `material: string`, `shape: "box" \| "sphere" \| "capsule"`, `breakable: boolean`, optional `surface`: a material class or `{frictionMilli, restitutionMilli}` ([Physics surface](#physics-surface)) |
| `clockgrove.obstacle` | 1 | `blockingRadius: FixedPoint` (nonnegative bigint). Blocks [walking](spatial.md) through the boundary and interior. |

Only `clockgrove.shelter` declares shelter. Clients own [presentation](../../../docs/protocols/world-presentation.md).

## State rules

- Schemas are closed, including nested references and poses. Missing or extra fields, explicit
  `undefined`, accessors, symbols, cycles and non-data prototypes refuse.
- IDs use `decodeOpaqueId`: nonempty, no outer whitespace. `owner` is an opaque `PrincipalId`,
  never a provider identity.
- Display names, aliases and reference IDs are at most 512 UTF-16 code units. Alias and trait
  arrays hold at most 10,000 entries. Aliases are unique; trait IDs are unique across versions.
- Versions are positive safe integers. Collections sort by UTF-16 order, then version.
- Parsing, encoding and redaction copy inputs and never mutate them. Returned states are frozen.
- `pose` is exactly `frameId`, `frameVersion` and `coordinates`: two or three bigint `FixedPoint`
  values, at most 256 characters each including a sign. Units and axes come from the declared
  frame. The context frame must match ID, version and dimension.
- Needs and rain protection are integer basis points, 0 to 10,000. Negative zero refuses.
- `integratedAt` is a `SimTimeMs` from 0 to `2^63 - 1`, no later than the context's simulation
  time. The hunger remainder is below `2^63 - 1`; the wetness remainder is below
  `(2^63 - 1) * 100,000,000`.
- Containment `capacity` ranges from 1 through 9,007,199,254,740,991. Resource `quantity` starts at
  0 with the same maximum. Only `food` and `water` qualify.
- Physics requires every field except `surface`. Mass in grams must be a positive safe integer, even
  for immovable objects. Material requires 1–512 UTF-16 code units without outer whitespace. Shape
  specifies a collision primitive. Breakability alone causes no damage.
- The kernel checks references, containment, movement and shelter existence.

## Physics surface

`surface` declares how the object slides and bounces. It is either a class name from the closed
list below (`MATERIAL_CLASSES` in `src/components/catalog/surface.ts`) or
`{frictionMilli, restitutionMilli}` in integer thousandths: `frictionMilli` 0–2000,
`restitutionMilli` 0–1000. Any other name or number refuses with `invalid-state` at
`state.surface` or the field below it. The numbers are typical engine values, recorded in #1759.

| Class | Friction | Restitution |
| --- | --- | --- |
| `generic` | 0.5 | 0.2 |
| `ice` | 0.03 | 0.1 |
| `rubber` | 0.9 | 0.8 |
| `wood` | 0.5 | 0.3 |
| `metal` | 0.4 | 0.15 |
| `stone` | 0.6 | 0.15 |
| `glass` | 0.3 | 0.25 |
| `fabric` | 0.7 | 0.05 |
| `soil` | 0.8 | 0.05 |
| `plastic` | 0.4 | 0.4 |

`physicsSurface(state)` resolves, in order: declared numbers, declared class, a `material` exactly
equal to a class name, then `generic`. A free-text material that names no class is classified at
pack build (see the world-pack SDK); otherwise it gets `generic`. `livingPhysics(state)` gives the
scene shape: the other physics fields plus `friction` and `restitution` as decimals, without
`surface`.

## Canonical codec

`CanonicalCodec<T>` has `encode(value: T): string` and `decode(canonical: string): T`. Compact JSON
orders keys as `type`, `version`, `state`, state fields as tabulated, pose fields as
`frameId`, `frameVersion`, `coordinates`, and references as `id`, `version`. Omit absent fields.
Bigints use decimal strings (`0` or optionally negative digits without leading zeros).
Quantities and versions use JSON integers. Decoding requires byte-identical re-encoding.

```json
{"type":"clockgrove.needs","version":1,"state":{"hunger":10000,"wetness":0,"integratedAt":"99","hungerRemainder":"1","wetnessRemainder":"2"}}
{"type":"clockgrove.containment","version":1,"state":{"kind":"persona-inventory","capacity":2,"containerId":"parent"}}
{"type":"clockgrove.resource","version":1,"state":{"kind":"food","quantity":0}}
{"type":"clockgrove.lifecycle","version":1,"state":{"status":"retired"}}
```

`test/canonical-codecs.test.ts` pins these bytes and the refusal of other encodings.

## Validation context and refusals

`ComponentValidationContext` carries tenant, world, timeline and object IDs, simulation time,
spatial frames, an optional `partitionId`, and optional `expectedArchetype` and `expectedTraits`
pins. Identity must match the context object ID. Archetype must match supplied pins, ignoring trait
order. Callers establish scope. Components omit scope fields. Descriptors leave references
unresolved.

Failures carry `{code, path, message}`.

| Code | Path | Cause |
| --- | --- | --- |
| `invalid-state` | `state` or `state.<field>` | schema or data failure, bad frame or dimension, future `integratedAt` |
| `invalid-state` | `context.simulationTime` | invalid context time |
| `invalid-state` | `state.containerId` | a container that is its own parent |
| `identity-mismatch` | `state...` | object ID or expected pin differs |
| `scope-mismatch` | `state.pose` | undeclared frame ID or version |

Codec and schema parsing throw on failure. All descriptors declare `privacyClass: public_scene`.
`redact` returns a frozen copy if `allowedCategories` includes `public_scene`, otherwise `null`.
Each component supports one version without conversion.

## Containment and lifecycle

Containment's `containerId` is the immediate parent, independent of SpatialTransform's
`locationId`. A persona inventory is a container like any object, local to its partition. The
kernel checks cycles, space, capacity, referential integrity and lifecycle. An object without a
Lifecycle component counts as active. The world adapter requires Lifecycle status and Containment
parent to agree with the effective object's timeline state. Lifecycle stages, birth and death live
in `state.lifecycle` ([lifecycle](lifecycle.md)); `object.retire` is the kernel's retirement command.

## Portal component (RW-0104)

State is `status`, then `endpoints`: exactly two places. A place is `{kind: "anchor", anchorId}` or
`{kind: "region", regionId}`, each with optional `worldId` and `partitionId`. When present, those
must name the enclosing world and partition: a portal never crosses worlds or partitions.

```json
{"type":"clockgrove.portal","version":1,"state":{"status":"open","endpoints":[{"kind":"anchor","anchorId":"fence-gap"},{"kind":"region","regionId":"snack-house"}]}}
```

`validateState` (`portalScopeIssues`) returns `cross-world` at `state.endpoints[i].worldId`,
`cross-partition` at `state.endpoints[i].partitionId` (when the context names a partition) and
`self-link` at `state.endpoints[1]` for two equal places. `validateWorldState` runs
`validatePortals`, which checks places against the partition's anchors and regions. It throws a
`CompositionError` with code `unknown-endpoint`, `cross-world`, `cross-partition` or `self-link`
at a path under `state.entities[i].portal.endpoints[j]`. The adapter projects the component to
`entity.portal`. Open, close, use and the portal graph are in the kernel's
[spatial movement](../../kernel/docs/spatial-movement.md#portals-graph-3).

## Conversation mode component (RW-0501)

State `mode` uses the session's `VOICE_MODES` vocabulary from `@clockgrove/contracts`.
Optional `scriptedLines` holds 1–10,000 nonempty replies (Personality's collection bound), each
within Talk's 1024 UTF-8 octets. Matching input selects that line; otherwise the first.
Talk and simulator questions bypass model selection. Lines project to `WorldEntity.scriptedConversationLines`.

| Mode | Meaning |
| --- | --- |
| `cognitive` | the actor's own subjective communication |
| `interpreted` | a narrated interpretation of an object that is not sentient |
| `canonical` | an authorized explanation from world evidence |

```json
{"type":"clockgrove.conversation-mode","version":1,"state":{"mode":"interpreted"}}
```

The adapter projects it to `WorldEntity.conversationMode`. A child takes its gestating parent's
mode with its archetype. An entity is talkable only when it declares a mode, and a session with it
opens in that voice ([conversations](../../../docs/protocols/conversations.md)).

## Personality component (RW-0803)

When present, all four fields are required. Preferences and aversions identify places by ObjectId.
Text and collections follow the name and alias bounds above, including uniqueness and UTF-16
ordering for authored lists. Descriptors leave place existence to consumers. The shared
`public_scene` registration applies. The effective object retains the component.
