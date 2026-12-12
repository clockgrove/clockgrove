# Shared identity, authority, and protocol contracts

`@clockgrove/contracts` (`packages/contracts/`) owns the provider-neutral wire and domain
vocabulary.

| Version | Value |
| --- | --- |
| Protocol | 1 |
| Command schema | 1 (client world commands) and 2 (system commands), both current |
| Event schema | 2 |
| Queue schema | 2 |

## Purpose and boundary

The package has no filesystem, network, database, queue, Cloudflare, browser, model or
authentication-provider I/O. Provider SDK identifiers and types stay in adapters. An
authentication-provider subject is data inside an external-identity reference, never a
`PrincipalId`. Database keys, runtime placement, model call IDs and queue delivery IDs never stand
in for Clockgrove IDs.

All Clockgrove IDs are opaque branded strings: compare and transport them, never infer scope from
their bytes.

- Externally initiated IDs are UUIDv7, checked by `decodeExternallyInitiatedId`.
- IDs made inside deterministic execution come from an injected `DeterministicIdSource`, seeded by
  the command ID, event index and named random stream. The package itself reads no clock, draws no
  randomness and mints no ID.
- A rule firing ID is `rule-firing:` plus a lowercase SHA-256 hex digest (the kernel's
  `ruleFiringId`). `decodeRuleFiringId` checks that form; event-envelope decoders accept any opaque
  `ruleFiringId`.

### The client entry

`@clockgrove/contracts/client` (`src/client.ts`) is the client-facing vocabulary: the browser and
owner HTTP API, the scene protocol (interactions, surfaces, arrival, connection), conversations,
channels, turn fibers, deliveries, offers, flashback, runs and the run walk, usage, world modes,
IDs, spatial units and the decoding helpers (`ContractDecodeError` and the field decoders).

- `@clockgrove/client` imports only this entry, and its published package carries it compiled in
  with every module it imports.
- So nothing in that closure may import an engine-private module: the journal envelope and
  records, execution context, cognition, cognitive events, changesets, graph, ingestion and the
  trusted context. For this reason `COMMAND_RECEIPT_STATUSES` and `CommandReceiptStatus` live in
  `browser-protocol.ts`.
- Dependency-cruiser keeps the client on this entry. `packages/client/release/verify.mjs` refuses
  a tarball that holds an engine contract.

## Spatial units

`SPATIAL_UNITS` (`src/spatial-units.ts`) lists the known units with metres per unit: `metre`,
`meter`, `centimetre`, `centimeter`, `millimetre`, `millimeter`. `metresPerUnit(name)` returns
undefined for any other name, so frame decoding, domain frame validation and pack decoding refuse
it.

## Contract inventory version

`scripts/contracts.generated.json` holds one digest per `packages/contracts/src` file, taken from
its parsed syntax so formatting and comments never count.

- `pnpm check` refuses an inventory that differs from the sources.
- `node scripts/contract-drift.mjs . --generate` rewrites it.
- The contract version is the `sha256:` digest of the inventory. It is derived, never assigned, so
  concurrent pull requests never race for a number.
- The file also holds the scene protocol specification's digests (`sceneSpecification`) and the
  scene vocabulary digest (`successorVocabulary`). It is the only place a contract digest is
  written. `.gitattributes` marks it `pendulum-generated`.

The contract version is a build identity only. Wire compatibility is decided by the versions above.

## Actor addresses and scope

Actor addresses are version 1 with six variants: `world`, `space`, `subject`, `process`, `session`
and `presence`. Their common scope is tenant, world and timeline. Because IDs are opaque, decoding
an address needs an `ActorTargetBinding` resolved by trusted application code. The decoder compares
the variant ID and the tenant, world and timeline, and rejects any mismatch. A world actor's
variant ID must equal its world ID. No provider routing ID counts as scope evidence.

## Execution context trust boundary

`decodeExecutionContext` is a strict, untrusted decoder. It keeps every field, rejects unknown
fields, accepts only execution-context version 1 and protocol version 1, and enforces scope
dependencies: timeline fields need a world; space, session and subject fields need a timeline; a
persona needs a world membership.

`ExecutionContext` extends `Caller` (`caller.ts`), the engine's identity of whoever acts, never a
token. Besides principal, memberships, persona, roles, grants and privacy ceiling, it has three
required fields:

| Field | Value |
| --- | --- |
| `callerKind` | `person`, `service` or `system`. |
| `facts` | Verified engine facts `role`, `ageVerified` and `region`, mapped from a trusted issuer's claims at the edge. |
| `authentication` | `{ method: "issuer-token", issuer, authenticatedAt, expiresAt }` (epoch milliseconds), or `{ method: "system" }` for work the engine starts. |

An `AuthorityDecision`'s inputs may record the caller's kind and authentication, never its facts.

Decoding never creates trusted authority. Trusted composition imports the separate
`@clockgrove/contracts/trusted` entry to:

- construct a `TrustedExecutionContext` after authentication and authorization;
- derive the `ExecutionContextRef` that commands carry;
- narrow an existing trusted context.

Narrowing may remove roles, grants, world, timeline, actor or session scope, and privacy
categories. It cannot add or change them. Tenant, principal, external identity, workspace
membership, caller kind, facts, authentication, correlation, causation, request, code and protocol
identity are immutable. A TypeScript brand stops decoded values from satisfying trusted APIs.

The dependency-cruiser rule `pure-packages-cannot-mint-trusted-context` lets the domain, kernel,
world-pack SDK and simulator (`src` and `cli`) import only the public `@clockgrove/contracts` entry.
It refuses, type-only imports included, the trusted entry and any deep `packages/contracts/src`
module such as `execution-context.ts`. `pnpm check` proves it rejects each package's negative
fixture. `apps/runtime` is the trusted composition that imports the entry. `packages/application`
is outside the rule, but `scripts/capability-boundaries.mjs` limits it to the root
`@clockgrove/*` entries. Clients, models, tools, queue messages and MCP servers are untrusted
inputs and cannot reach that path.

## Approved privacy concretization

The version-1 privacy categories are exactly `public_scene`, `private_cognition`, `conversation`,
`credential` and `operator_evidence`.

- A record has one `PrivacyClass` category.
- A `PrivacyCeiling` is `{ version: 1, allowedCategories: PrivacyCategory[] }`. Comparison is set
  inclusion; there is no scalar order. Narrowing only keeps or removes categories.
- Unknown or duplicate categories, malformed containers, unknown versions and broadening fail.
- A category grants no tenant, world, timeline, actor or session authority; those checks stay
  separate.
- Only `public_scene` enters a shared scene projection. A per-audience projection may also carry
  `private_cognition` fields for an audience the server allowed them
  ([audience and privacy](realtime-projection.md#audience-and-privacy)).

## Commands and attribution

A mutating `CommandEnvelope` keeps command identity, logical target, expected stream, partition
and routing values, optional simulation time, issuance time, trusted context reference, typed
payload and an immutable `AttributionIntent`. Missing attribution is invalid.

Humans, actors, rules, schedulers, workflows and tools share one attribution shape. A principal
may be absent for autonomous work; `effectiveActorId` and `causalRootActionId` may not.
`sealAttribution` validates the intent and adds an `AuthorityDecisionId`, producing an
`AttributionEnvelope`; completed events need that sealed form. The optional `channel` records
transport provenance. For first-party MCP commands, trusted composition derives it from the
verified OAuth client or member-key identity; caller metadata cannot choose it.

The idempotency conformance helper models command receipts without storing them. No stored receipt
means execute. The same command ID with identical bytes returns the stored result. The same ID with
different bytes raises `CommandIdempotencyInvariantError`.

## Events and ordering

Event decoding keeps every envelope field: sealed attribution, optional causal and decision IDs,
policy versions, privacy, hash and typed payload. These orders stay distinct; no universal
comparator exists:

- `streamSequence` orders one aggregate stream only;
- `partitionSequence` orders one consistency partition only;
- Ordered readers return the database-wide `journalPosition` alongside immutable bytes for replay, search and dispatch;
- `simulationTime` plus a deterministic tie-break key orders scheduled simulation work;
- cross-partition causality uses explicit causal IDs;
- a branch snapshot records a versioned vector of partition heads, not a global sequence.

## Queue envelope and delivery

The logical queue channels are exactly `world-reactions`, `cognitive-indexing` and
`external-effects`. The envelope keeps message, scope, source event, effect, correlation,
causation, attempt hint, availability and payload fields. A timeline needs a world.

Delivery attempts are not actions. `queueSemanticDeduplicationKey` returns the authorized semantic
`ActionId` and ignores `messageId` and `attemptHint`. A provider receipt or retry ID never becomes
domain identity.

## Versions and goldens

New physical events carry `envelopeVersion: 3`. Their `schemaVersion` still identifies the registered event payload. Stream and partition sequences and the recorded timestamp remain in the immutable event. PostgreSQL stores the ingestion cursor separately so an unrelated preview cannot alter another command's event or result bytes at the same recorded time.

New journal results carry `receiptVersion: 2`, including refusals. Exact retries return the stored result in its original format. Historical untagged results and event envelopes retain their original fields, including the embedded event cursor. Whole-timeline replay reads the SQL cursor alongside each event and verifies strict ordering across partitions. Versioned event and receipt readers reject unknown formats.


## Authority decisions, command receipts, and the event type registry

`decodeAuthorityDecision(value, path?)` decodes a version-1 `AuthorityDecision`:
`authorityDecisionId`, `outcome` (`allow` or `deny`), `tenantId`, `worldId`, `timelineId`,
`commandId`, `actionId`, `attribution`, `inputs`, `decidedAt` and `reasonCode`.

- `inputs` is the trusted authorization result: optional `principalId`, `worldMembershipId` and
  `personaId`, unique `roles` and `grants`, and a `privacyCeiling`.
- `reasonCode` is required for `deny` and forbidden for `allow`.
- `actionId` equals `attribution.causalRootActionId`. `decidedAt` is an ISO-8601 UTC timestamp.
- Trusted application code mints decision IDs; this package does not.

`decodeCommandReceipt(value, binding, path?)` decodes a version-1 `CommandReceipt`. It decodes
`target` with the supplied `ActorTargetBinding` and requires `tenantId` to equal the target's
tenant. Fields: `provenance`, `tenantId`, `commandId`, `requestHash`, `status`, `target`, optional
`attribution`, `actionId`, `correlationId`, optional `causationId`, `expected` (optional stream
sequence, partition revision and routing epoch), optional `authorityDecisionId`,
`committedEventIds`, optional `result`, `createdAt`, `committedAt` and `failedAt`.

- An `attributed` receipt has `attribution` and `actionId` (equal to
  `attribution.causalRootActionId`), and has `authorityDecisionId` exactly when not `pending`.
- A `legacy-wave0` receipt has no `attribution`, `actionId` or `authorityDecisionId`; status and
  timestamp rules are the same.

`COMMAND_RECEIPT_TRANSITIONS`: `pending` moves to `committed`, `rejected` or `failed`; terminal
statuses never change. The decoder checks a stored state, not a transition.

| status | `committedEventIds` | `result` | `committedAt` | `failedAt` |
| --- | --- | --- | --- | --- |
| `pending` | empty | absent | absent | absent |
| `committed` | any (unique) | present | present | absent |
| `rejected` | empty | present | present | absent |
| `failed` | empty | absent | absent | present |

`createdAt` is always present and `result` is a JSON value. Any other combination fails with
`ContractDecodeError`.

`createEventTypeRegistry(entries)` builds an `EventTypeRegistry` from explicit
`{ type, schemaVersion }` entries (positive integer versions) and refuses duplicates. The package
ships only the four private cognitive types (`COGNITIVE_EVENT_TYPES`,
[private cognitive events](cognitive-events.md)). `resolveEventType(registry, type, schemaVersion)`
returns the entry or throws `EventTypeResolutionError` with `reason` `unknown-type` or
`unknown-version`.

Goldens for an allow decision, a deny decision, a committed receipt and a rejected receipt are in
`packages/contracts/test/fixtures/journal-records/`.

## Living-yard observation vocabulary

The HTTP `ObservationRequest` and `LivingScene` vocabulary, versioned separately, is in
[living-yard observation](living-yard-observation.md). It carries only enumerated `public_scene`
data. An observation request carries no command or authority decision ID.

Every away-summary item has at least one source citation, and its scoped citations match its
`sourceEventIds` in order. An empty interval may return no items.

Recorded Why and flashback preserve journal command and event identifiers verbatim. Journal
contracts declare no identifier byte ceiling; derived event identifiers can exceed their source
command's length (for example, the `:event:0` suffix). Traversal decoders and inspector audit rows
therefore impose no additional command or event ID ceiling on public Why and flashback. Their scope
uses the same opaque ID validation as observation and away-summary, including world IDs longer than
1024 UTF-8 bytes. Non-journal identifiers retain their own validation bounds.

Decision: public `POST /v1/runtime/why` and `/flashback` requests have a 64 KiB raw UTF-8 JSON body
budget, reusing the runtime's audited preview-comparison transport budget. This bounds caller-supplied
identifiers stored by unsuccessful inspections without imposing a ceiling on canonical journal IDs
returned or followed during successful traversals. Oversized bodies return 413 `invalid_inspection_request`
before decoding, inspection admission or audit insertion. The operator `/causal-chain` decoder retains
its separate 1024 UTF-8 byte limit for scope, command and event IDs; rejected inputs write no audit row.

## Successor realtime scene vocabulary

The scene vocabulary (`scene-*.ts`) is specified for clients in the
[scene protocol specification](scene-protocol.md), and its server design is in
[realtime projection](realtime-projection.md). `SceneProjection` is distinct from the diagnostic
projection and from `LivingScene`. Decoding a scene never grants viewing or operator authority.

## Asset ids

The engine refers to assets by id only. A world pack's `assets` entries are exactly
`{ "id": "<identity>" }`, and the engine never reads an asset's files. `packages/contracts` holds
no asset manifest, style profile, model, audio or material contract. What an asset looks like, its
files, style, licence and review belong to the client that draws it
([SDK source](../../packages/world-pack-sdk/docs/source-and-compatibility.md)).
