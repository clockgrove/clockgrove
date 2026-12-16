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
| `clockgrove.physics` | 1 | `movable: boolean`, `mass: number` (grams), `material: string`, `shape: "box" \| "sphere" \| "capsule"`, `breakable: boolean` |

An object is a shelter only when its pack declares `clockgrove.shelter`. No component carries
presentation; a world's look belongs to the client that draws it
([world inputs](../../../docs/protocols/world-presentation.md)).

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
- Containment `capacity` is 1 to 9,007,199,254,740,991. Resource `quantity` is 0 to the same
  bound. Resource kinds are only `food` and `water`.
- Physics requires a positive safe integer mass in grams, including for immovable objects.
  Material is a nonempty name with no outer whitespace, limited to 512 UTF-16 code units like a
  display name. Shape identifies a collision primitive. Breakability describes the object and
  does not itself cause damage. Objects without this component have no physical defaults.
- Descriptors do not check cross-object references, containment, movement or shelter existence.
  The kernel does.

## Canonical codec

`CanonicalCodec<T>` has `encode(value: T): string` and `decode(canonical: string): T`. It emits
compact JSON with keys `type`, `version`, `state`, in that order. State keys follow the table order;
pose keys are `frameId`, `frameVersion`, `coordinates`; reference keys are `id`, `version`. Absent
optional fields are omitted. Bigints are decimal strings (`0`, or digits with no leading zero and an
optional minus). Quantities and versions are JSON integers. Decoding re-encodes and compares the
whole string, so any other spelling refuses.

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
pins. Identity must equal the context object ID. With expected pins, Archetype must match them
exactly (trait order does not matter). Components carry no scope fields; the caller establishes
scope. Descriptors never resolve references.

Failures are `{code, path, message}` issues:

| Code | Path | Cause |
| --- | --- | --- |
| `invalid-state` | `state` or `state.<field>` | schema or data failure, bad frame or dimension, future `integratedAt` |
| `invalid-state` | `context.simulationTime` | invalid context time |
| `invalid-state` | `state.containerId` | a container that is its own parent |
| `identity-mismatch` | `state...` | object ID or expected pin differs |
| `scope-mismatch` | `state.pose` | undeclared frame ID or version |

Codec and schema parse failures throw. Every descriptor declares `privacyClass: public_scene`.
`redact` returns a frozen copy when the access policy's `allowedCategories` includes `public_scene`,
otherwise `null`; there is no field-level redaction. Each component has exactly one version, with no conversion from
another.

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
