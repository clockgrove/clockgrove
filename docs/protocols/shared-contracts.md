# Shared identity, authority, and protocol contracts

**Status:** Wave 0 protocol baseline  
**Package:** `@clockgrove/contracts`  
**Current protocol version:** 1  
**Current command, event, and Queue schema version:** 2  
**Prior compatible command, event, and Queue schema version:** 1

## Purpose and boundary

`packages/contracts/` owns provider-neutral wire and domain vocabulary. It has no filesystem, network, database, queue-provider, Cloudflare, browser, model, authentication-provider, or other I/O authority. Provider SDK identifiers and types remain in adapters. An authentication-provider subject is data inside an external-identity reference; it is never a `PrincipalId`. Runtime placement, database keys, model call identifiers, and queue delivery identifiers likewise cannot substitute for branded Clockgrove domain IDs.

All Clockgrove IDs are opaque branded strings. Callers may compare or transport them but must not infer scope or provider placement from their bytes. Externally initiated IDs are UUIDv7 and are validated with `decodeExternallyInitiatedId`. IDs created within deterministic execution come from an injected `DeterministicIdSource` whose declared seed is the command ID, event index, and named random stream. The contracts package defines that seam and does not choose randomness, read a clock, or generate an ID itself. A rule firing ID has the form `rule-firing:` and a lowercase SHA-256 hex digest, derived by the kernel's `ruleFiringId`; `decodeRuleFiringId` checks that form, while the event-envelope decoders still accept any opaque `ruleFiringId`.

### The client entry

`@clockgrove/contracts/client` (`src/client.ts`) is the client-facing part of this vocabulary: the browser and owner HTTP API, the scene protocol and its interactions, surfaces, arrival and connection, conversations, channels, turn fibers, deliveries, offers, flashback, runs and the run walk, usage, world modes, IDs, spatial units and the decoding vocabulary (`ContractDecodeError` and the field decoders the root also exports). `@clockgrove/client` imports only this entry and its published package carries it compiled in, together with each module it imports, so nothing else in this package may be imported from it: the journal envelope and records, execution context, cognition, cognitive events, changesets, graph, ingestion and the trusted context stay private. `COMMAND_RECEIPT_STATUSES` and `CommandReceiptStatus` live in `browser-protocol.ts` for that reason; the journal records import them. Dependency-cruiser keeps the client on this entry, and `packages/client/release/verify.mjs` refuses a tarball that holds an engine contract.

## Spatial units

`SPATIAL_UNITS` (`packages/contracts/src/spatial-units.ts`) lists the units the engine knows with metres per unit: `metre`, `meter`, `centimetre`, `centimeter`, `millimetre`, `millimeter`. `metresPerUnit(name)` returns undefined for any other name. The browser frame decoder, domain frame validation and so pack decoding refuse an unknown unit name; the web adapter reads metres from this table.

## Contract inventory version

`scripts/contracts.generated.json` records one digest per `packages/contracts/src` file, taken from
its parsed syntax so formatting and comments never count. `pnpm check` refuses an inventory that
differs from the sources; `node scripts/contract-drift.mjs . --generate` rewrites it. The contract
version is the `sha256:` digest of that inventory: it is derived, never hand-assigned, so any change
to a contract's meaning is a new version and concurrent pull requests never race for a number. The
same file also holds the scene protocol specification's source and text digests
(`sceneSpecification`) and the successor scene vocabulary digest (`successorVocabulary`); it is the
only place a contract digest is written, and `.gitattributes` marks it `pendulum-generated`. CI
evidence manifests record it as `versions.contracts.version`. It is a build identity only; wire
compatibility is still decided by the protocol and schema versions above.

## Actor addresses and scope

Actor addresses use version 1 and the six canonical variants: `world`, `space`, `subject`, `process`, `session`, and `presence`. Their common scope is tenant, world, and timeline. Because IDs are deliberately opaque, decoding an address requires an `ActorTargetBinding` resolved by trusted application authority. The decoder compares all four relevant identities—the variant ID and tenant/world/timeline scope—and rejects any mismatch. A world actor's variant ID must also equal its world-scope ID. No provider routing identifier is accepted as scope evidence.

## Execution context trust boundary

`decodeExecutionContext` is an untrusted, strict decoder. It preserves every field from the source `ExecutionContext`, rejects unknown fields, supports only execution-context version 1 and protocol version 1, and enforces structural scope dependencies. In particular, timeline-local fields require a world and space/session/subject fields require a timeline; a persona requires a world membership.

`ExecutionContext` extends `Caller` (`caller.ts`): the engine-owned identity of whoever acts, never a token. Besides principal, memberships, persona, roles, grants and privacy ceiling it carries `callerKind` (`person`, `service` or `system`), `facts` (the verified engine facts `role`, `ageVerified` and `region`, mapped from a trusted issuer's claims at the edge) and `authentication` (`{ method: "issuer-token", issuer, authenticatedAt, expiresAt }` in milliseconds since the epoch, or `{ method: "system" }` for work the engine starts itself). All three are required. An `AuthorityDecision`'s inputs may record the caller's kind and authentication; they never record its facts.

Decoding never creates trusted authority. Trusted gateway/application composition imports the deliberately separate `@clockgrove/contracts/trusted` entrypoint to:

- construct a `TrustedExecutionContext` only after authentication and authorization;
- derive the small `ExecutionContextRef` carried by commands;
- narrow an existing trusted context.

Narrowing may remove roles, grants, world/timeline/actor/session scope, or privacy categories. It cannot add or change them. Tenant, principal, external identity, workspace membership, caller kind, facts, authentication, correlation/causation, request, code, and protocol identity remain immutable. The TypeScript trusted brand prevents ordinary decoded values from satisfying trusted APIs. The dependency-cruiser rule `pure-packages-cannot-mint-trusted-context` lets the domain, kernel, world-pack SDK and simulator (`src` and `cli`) import only the public `@clockgrove/contracts` entry. It refuses, type-only imports included, the trusted entrypoint and any deep `packages/contracts/src` module, such as `execution-context.ts`, which holds the trusted brand and its cast; `pnpm check` proves it rejects each package's negative fixture. `apps/runtime` is the trusted composition that imports the entrypoint today. `packages/application` is outside the rule, but the capability boundary in `scripts/capability-boundaries.mjs` limits its sources to the root `@clockgrove/*` entries, so it cannot import the trusted entrypoint either. Clients, models, tools, Queue messages, and MCP servers are untrusted inputs and cannot invoke that authority path.

## Approved privacy concretization

The version-1 privacy vocabulary is exactly:

- `public_scene`
- `private_cognition`
- `conversation`
- `credential`
- `operator_evidence`

An individual record has one `PrivacyClass` category. A `PrivacyCeiling` is represented as `{ version: 1, allowedCategories: PrivacyCategory[] }`; the container and field names are this package's concrete wire choice. There is no scalar ordering. Ceiling comparison is explicit set inclusion, and narrowing may only retain or remove categories. Unknown categories, duplicate categories, malformed containers, unknown versions, and attempted broadening fail deterministically.

Privacy category allowance grants no tenant, world, timeline, actor, or session authority. Those checks remain separate. Only `public_scene` is eligible for a shared-scene projection; all other categories are categorically ineligible. A per-audience scene projection may also carry `private_cognition` fields for an audience the server decided allows them ([realtime projection](realtime-projection.md#audience-and-privacy)); they never enter the shared view.

## Commands and attribution

Command schema versions 1 and 2 are the supported compatible window; version 2 is current. A mutating `CommandEnvelope` preserves command identity, logical target, expected stream/partition/routing values, optional simulation time, issuance time, trusted context reference, typed payload, and immutable `AttributionIntent`. Missing attribution is invalid.

Humans, actors, rules, schedulers, workflows, and tools share the same attribution pair. A principal may be absent for autonomous work. `effectiveActorId` and `causalRootActionId` may not be absent. The pure `sealAttribution` operation produces an `AttributionEnvelope` only by validating the intent and adding an `AuthorityDecisionId`; completed events require that sealed form. The optional `channel` records transport provenance. For first-party MCP commands, trusted composition derives it from the verified OAuth client or member-key identity; client initialization metadata and caller-supplied attribution cannot choose it. The initiating principal and world persona still come from ordinary application authorization, and the causal root is preserved.

The idempotency conformance helper models, but does not store, command receipts. No stored receipt means execute. The same command ID with byte-identical command bytes returns the stored result. Reusing an ID with different bytes raises `CommandIdempotencyInvariantError`, a security/invariant failure. Canonical persistence is deliberately outside this package.

## Events and ordering

Event schema version 2 is current. Event decoding preserves all event-envelope fields, including sealed attribution, optional causal and decision identities, policy versions, privacy, hash, and typed payload. The following orderings remain distinct:

- `streamSequence` orders one aggregate stream and cannot compare different streams;
- `partitionSequence` orders one physical consistency partition and cannot compare different partitions;
- `journalPosition` compares database ingestion order for search/dispatch and makes no global causal claim;
- `simulationTime` plus a deterministic tie-break key orders scheduled simulation work;
- cross-partition causality is expressed through explicit causal IDs and later transfer/saga state;
- a branch snapshot records a versioned vector of partition heads, not a global world sequence.

The helpers encode these distinctions instead of exposing a misleading universal sequence comparator.

## Queue envelope and delivery

Queue schema versions 1 and 2 are supported. The provider-neutral logical channels are exactly `world-reactions`, `cognitive-indexing`, and `external-effects`. The envelope preserves message, scope, source event, effect, correlation/causation, attempt hint, availability, and payload fields with their source optionality. A timeline requires a world.

Delivery attempts are not semantic actions. `queueSemanticDeduplicationKey` takes the separately authorized semantic `ActionId` and intentionally ignores `messageId` and `attemptHint`. A provider queue's receipt or retry ID never becomes domain identity.

## Versions, upcasting, and goldens

Unknown, non-integer, or malformed versions are rejected. Compatible additive command and Queue consumers accept the current version and one prior version. Event history uses a pure explicit upcast path: version 1's singular `policyVersion` becomes version 2's `policyVersions.default` without changing the event type, payload, identities, attribution, ordering, or privacy meaning. Version 2 is validated directly.

`upcastEventBytes` accepts supplied bytes, performs no I/O, reads no ambient state, and always produces the same validated value for identical bytes. Tests load the fixtures; the upcaster does not. Golden fixtures under `packages/contracts/test/fixtures/` cover both supported event schema versions and assert preservation of the historic `WeatherChanged` meaning. A semantic or required-field change requires a new schema version and golden/upcaster addition; optional additive fields may remain within a version only when older consumers preserve meaning.

## Authority decisions, command receipts, and the event type registry

`decodeAuthorityDecision(value, path?)` decodes a version-1 `AuthorityDecision`: `authorityDecisionId`, `outcome` (`allow` or `deny`), `tenantId`, `worldId`, `timelineId`, `commandId`, `actionId`, `attribution` (an `AttributionIntent`), `inputs`, `decidedAt`, and `reasonCode`. `inputs` is the trusted authorization result the decision used: optional `principalId`, `worldMembershipId` and `personaId`, unique `roles` and `grants`, and a `privacyCeiling`. `reasonCode` is required for `deny` and forbidden for `allow`. `actionId` must equal `attribution.causalRootActionId`. `decidedAt` is an ISO-8601 UTC timestamp. Unknown fields and unknown or malformed versions fail with `ContractDecodeError`. This package does not mint decision IDs; trusted application code does.

`decodeCommandReceipt(value, binding, path?)` decodes a version-1 `CommandReceipt`, decoding `target` with the supplied `ActorTargetBinding` and requiring `tenantId` to equal the target tenant. Fields: `provenance`, `tenantId`, `commandId`, `requestHash`, `status`, `target`, optional `attribution`, `actionId`, `correlationId`, optional `causationId`, `expected` (stream sequence, partition revision, routing epoch, each optional), optional `authorityDecisionId`, `committedEventIds`, optional `result`, `createdAt`, `committedAt`, and `failedAt`.

- An `attributed` receipt always has `attribution` and `actionId` (equal to `attribution.causalRootActionId`), and has `authorityDecisionId` exactly when its status is not `pending`.
- A `legacy-wave0` receipt represents a row committed before the attributed-receipt migration. It has no `attribution`, `actionId` or `authorityDecisionId` and otherwise follows the same status and timestamp rules.

Receipt status machine (`COMMAND_RECEIPT_TRANSITIONS`): `pending` moves to `committed`, `rejected` or `failed`; terminal statuses never change. The decoder validates a stored state, not a transition.

| status | `committedEventIds` | `result` | `committedAt` | `failedAt` |
| --- | --- | --- | --- | --- |
| `pending` | empty | absent | absent | absent |
| `committed` | any (unique) | present | present | absent |
| `rejected` | empty | present | present | absent |
| `failed` | empty | absent | absent | present |

`createdAt` is always present. `result` is a JSON value. Any other combination fails with `ContractDecodeError`.

`createEventTypeRegistry(entries)` builds an `EventTypeRegistry` only from explicitly supplied `{ type, schemaVersion }` entries (positive integer versions) and refuses duplicate entries. The package ships no event-type list but the four private cognitive types (`COGNITIVE_EVENT_TYPES`), frozen with their provenance and privacy class in [private cognitive events](cognitive-events.md). `resolveEventType(registry, type, schemaVersion)` returns the registered entry, or throws `EventTypeResolutionError` (a `ContractDecodeError` subclass) whose `reason` is `unknown-type` for an unregistered type and `unknown-version` for a registered type at an unregistered version.

Goldens for an allow decision, a deny decision, a committed receipt and a rejected receipt live under `packages/contracts/test/fixtures/journal-records/`.

## Verification

The package's strict TypeScript check and Vitest suite cover opaque type separation, UUIDv7 validation, every actor variant, cross-scope rejection, untrusted/trusted execution paths, authority narrowing, exact privacy vocabulary, attribution sealing, envelope fields and versions, ordering distinctions, partition-head vectors, semantic Queue deduplication, byte-level command idempotency, and deterministic golden upcasting. The repository boundary check cruises `packages/contracts/src` and fails any dependency outside that source boundary.

## Living-yard observation vocabulary

The separately versioned HTTP `ObservationRequest` and `LivingScene` vocabulary is defined in
[living-yard observation](living-yard-observation.md). It transports only explicitly enumerated
`public_scene` data, lossless decimal revision/time and renderer-neutral semantic identities,
frames, poses and placeholder bindings. Strict decoders reject additional fields at each nesting
level. The legacy diagnostic `DiagnosticSceneProjection`, `ProjectionMessage` and no-op wire semantics remain
unchanged; an observation request carries no command or authority decision identity.


## Successor realtime scene vocabulary

[Realtime projection](realtime-projection.md) freezes the successor scene envelopes, snapshots,
ordered patches, transient cues, arrival, compatibility, assets and observer navigation contracts.
The successor `SceneProjection` is distinct from diagnostic v1 and the separately versioned
`LivingScene` HTTP observation contract. Decoding a scene never grants viewing or operator authority.
The [scene protocol specification](scene-protocol.md) describes the same wire for a client in any engine and pins these contracts' digests.

## Asset ids

The engine refers to assets by id only. A world pack's `assets` entries are exactly
`{ "id": "<identity>" }`; `packages/contracts` holds no asset
manifest, style profile, model, audio or material contract. What an asset id looks like, its files,
style, licence and review belong to the client that draws it, not the engine
([SDK source](../../packages/world-pack-sdk/docs/source-and-compatibility.md)).
