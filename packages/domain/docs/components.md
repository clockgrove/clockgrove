# Components and the physical world adapter

The package root exports `createComponentRegistry`, `createDefinitionRegistry`,
`resolveEffectiveObject`, `serializeEffectiveObject`, `createInitialComponentCatalog`, the catalog
schemas and state types, and the registry and definition types. Field and codec contracts are in
[component composition](component-composition.md) and the [component catalog](component-catalog.md).

[word-budget]: # (40)

## Initial registry

`createInitialComponentRegistry()` registers all thirteen catalog descriptors at version 1. It keeps
their schemas and codecs, and maps the catalog's `{ privacyCeiling }` argument to the registry's
`AccessPolicy` (`PrivacyCeiling`). Redaction checks `public_scene`; canonical serialization is not a
redacted observation. Schemas validate without changing state, so supply aliases and trait pins
already in UTF-16 order.

Composition takes explicit `{ id, version }` pins and applies, in order: archetype defaults,
recursively pinned traits, whole-component instance replacements, then timeline component state.
Two traits writing one component must write identical versioned values, or a declared resolution
must name the writer. No reference floats to a latest version; there is no JSON Patch and no
implicit migration. Bigints cross codecs as canonical decimal text.

[word-budget]: # (121)

## World adapter

`projectEffectiveObjectsToWorldState(base, objects, components?)` projects a complete
effective-object collection into a `WorldState`. `base` is the world envelope without entities;
`components` defaults to the initial registry. Projection never mutates its inputs.

The adapter checks tenant, world, timeline and object identity, simulation time, expected pins,
component keys and versions, space, frame and ownership. Its refusals are `CompositionError`s with
code `WORLD_ADAPTER_REFUSAL`; `createWorldState` then validates the whole world, including duplicate
identities and shelter references, with `DomainValidationError` diagnostics.

| Component | Projects to |
| --- | --- |
| Identity (required) | `objectId` |
| Archetype (required) | the `id@version` archetype identifier |
| SpatialTransform (required) | space, pose and location |
| Needs | needs |
| Shelter (`clockgrove.shelter`) | a declared shelter with its rain protection and cover |
| WeatherExposure (`clockgrove.weather-exposure`) | the object's own `weatherProtection` (a coat); never makes it a shelter |
| Containment | optional `containment`; its `containerId` must equal the timeline's |
| Lifecycle | optional `lifecycle`; its status must equal the timeline's `lifecycleStatus` (absent means active) |
| Resource | optional `resource` (food or water, safe-integer quantity) |
| Portal | optional `entity.portal` ([portal component](component-catalog.md#portal-component-rw-0104)) |
| ConversationMode | optional `conversationMode` |
| Personality | optional `personality`, validated with the catalog schema |
| Physics | optional `physics`, validated with the catalog schema |

Absent optional components add no field and materialize no default. Definition, traits, ownership,
capabilities, lifecycle and revision stay in the effective object even where the projection has no
field for them. The kernel enforces cross-object containment, capacity, lifecycle and conservation.

Pack build and migrations belong to the world-pack SDK
([source and compatibility](../../world-pack-sdk/docs/source-and-compatibility.md)), genesis to the
simulator ([genesis](../../simulator/docs/genesis.md)). Movement and lifecycle are kernel systems
([spatial movement](../../kernel/docs/spatial-movement.md), [lifecycle](../../kernel/docs/lifecycle.md)).

[word-budget]: # (309)
