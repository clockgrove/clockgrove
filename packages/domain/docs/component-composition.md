# Versioned components and pinned composition

Pure domain code: no I/O, no ambient clock, no mutation of a physical world. Entry points are
`src/components/registry/index.ts` and `src/archetypes/index.ts`. They export
`createComponentRegistry`, `createCanonicalCodec`, `createDefinitionRegistry`,
`resolveEffectiveObject` and `serializeEffectiveObject`.

[word-budget]: # (34)

## Registration

- `ComponentSnapshot<T>` is readonly `{ type, version, state }`. `ComponentMap` is a record keyed by
  component type; each key equals its snapshot's type.
- Versions are positive safe integers. Type names and definition IDs are nonempty, with no outer
  whitespace. A registry admits one version of each component type. Every lookup names type and
  version; any other version is unknown, and there is no "latest".
- `ComponentRegistration<T>` is `type`, `version`, `schema: ZodType<T>`,
  `canonicalCodec: CanonicalCodec<T>`, `validateState(value, context): DomainIssue[]`,
  and `redact(value, access): unknown`. Callbacks must be pure.
- Schemas validate without coercion, defaults, stripping or transforms.
  `createCanonicalCodec(type, version, schema)` builds a strict, lossless codec.

```ts
const schema = z.strictObject({ amount: z.bigint().nonnegative() });
const registry = createComponentRegistry();
registry.register({
  type: "example.quantity",
  version: 1,
  schema,
  canonicalCodec: createCanonicalCodec("example.quantity", 1, schema),
  validateState: () => [],
  redact: (value, access) =>
    access.allowedCategories.includes("public_scene") ? value : null,
});
```

The validation context carries tenant, world, timeline, object, simulation time, spatial frames, the
expected archetype pin and every transitive expected trait pin. [Simulation time](../../../docs/world-and-play.md#time) is a nonnegative
signed 64-bit bigint of milliseconds; timeline revision is a nonnegative bigint. `AccessPolicy` is
`PrivacyCeiling`.

The registry's methods are `register`, `lookup`, `validate`, `encode`, `decode` and
`redact`. Callbacks receive owned immutable copies. Encoding checks an exact round trip; decoding
refuses any other representation. Errors are `CompositionError` (a `DomainValidationError`) with
`code`, `path` and `message`. Schema failures use `INVALID_STATE`; invariant failures keep the
`DomainIssue.code` with the component-state path prefixed. Of several issues, the first by UTF-16
path, code and message is reported.

`register` refuses a second registration of a type with `DUPLICATE_REGISTRATION`. No component state
is converted from one version to another.

[word-budget]: # (266)

## Canonical representation and ownership

The envelope is `{ "version": 1, "value": <tagged node> }`:

| Value | Node |
| --- | --- |
| string, boolean | `["string", text]`, `["boolean", b]` |
| number (safe integer, not `-0`) | `["number", n]` |
| bigint | `["bigint", "0" or signed decimal without leading zeros]` |
| null | `["null"]` |
| array | `["array", nodes]` |
| record | `["object", [[key, node], ...]]`, keys in UTF-16 order |

`createCanonicalCodec` encodes a `{ type, version, state }` snapshot in this envelope. It refuses
whitespace variants, other decimal forms, duplicate keys, wrong type or version pins, cycles,
accessors (never invoked), symbol keys, `undefined`, non-enumerable properties and exotic objects.

`serializeEffectiveObject` encodes `{ type: "clockgrove.effective-object", version: 1, object }` the
same way. The object holds tenant, simulation time, the normalized definition, every resolved trait
pin and the timeline state with its final component map. Output is copied, sorted and frozen;
inputs are never modified. Definition registration copies its input, so later edits to a source
definition cannot change an existing pin.

[word-budget]: # (178)

## Composition and conflict resolution

Definitions use pinned `{ id, version }` identities. Archetypes hold `traits` and default
`components`; traits hold pinned `traits` and their own component writes. Register them with
`registerArchetype` and `registerTrait`, or pass `createDefinitionRegistry({ archetypes, traits })`.
Archetypes and traits have separate namespaces. A duplicate ID and version within one refuses.
Forward references may be registered, but every reachable pin must exist at resolution. Cycles
refuse. A trait reached twice contributes once.

Call `resolveEffectiveObject({ components, definitions, definition, state, context })`.

- `WorldObjectDefinition`: `id`, `worldId`, `archetype`, `traits`, `overrides`, optional `owner`,
  `capabilities` (`{ id, capabilityId, version }`, declared only).
- `TimelineObjectState`: `worldId`, `timelineId`, `objectId`, `spaceId`, optional `containerId`,
  `components`, `lifecycleStatus`, `revision`.

Precedence, lowest first:

1. Pinned archetype component defaults.
2. Recursively composed trait writes, from archetype and object traits.
3. Instance whole-component replacements (`TypedComponentPatch` snapshots).
4. Timeline component state.

Two traits writing one component conflict unless version and canonical value are identical;
traversal order never picks a winner. Archetypes and object definitions may declare
`conflictResolutions: { [componentType]: { id, version } }`, naming a participating trait that
writes that component at that pin. An object resolution cannot contradict its archetype's. Later
replacements cannot hide an unresolved conflict. Replacements are complete states, never partial
patches; duplicates refuse; one may add a registered component. Omitted timeline components inherit
the composed value.

Pins, overrides, capability bindings and component maps are normalized in UTF-16 order, then
version. Expected trait pins are the transitive closure, once each. Registering newer archetype or trait versions never
changes an older pinned result.

Refusal codes: `DUPLICATE_REGISTRATION`, `UNKNOWN_COMPONENT_TYPE`, `UNKNOWN_COMPONENT_VERSION`,
`INVALID_STATE`, `DUPLICATE_DEFINITION`, `MISSING_DEFINITION`,
`DEFINITION_CYCLE`, `TRAIT_CONFLICT`, `INVALID_OVERRIDE` (also for invalid replacements, with the
state path) and `IDENTITY_SCOPE_MISMATCH`. Paths name pinned traits and quoted component keys.

[word-budget]: # (283)

## Tests

Pack conformance composes every object of the committed packs. `test/archetypes/` and
`test/canonical-codecs.test.ts` cover what no pack reaches: hostile override data, trait conflicts
and cycles, prototype-named keys, UTF-16 ordering, and codec bytes and refusals. Containment,
capacity and conservation are the kernel's [containment](../../kernel/docs/containment.md) checks.

[word-budget]: # (149)
