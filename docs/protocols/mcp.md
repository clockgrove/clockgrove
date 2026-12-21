# First-party world MCP and remote installation

## First-party server readiness

`RUNTIME_ORIGIN/mcp` (503 `mcp_unavailable` without `RUNTIME_ORIGIN`) accepts
[trusted bearers](../runbooks/runtime.md#first-party-world-mcp-connection) or
[guest play](#guest-play) for private games. Clockgrove issues no MCP credentials
and provides neither OAuth authorization nor consent screens.

`apps/runtime/src/world-mcp-endpoint.ts` verifies credentials, reserves principal capacity
durably and dispatches to `RuntimeWorker`. Each request gets a fresh `agents/mcp/server`
`createMcpHandler` server (`world-mcp-server.ts`). Sessions, credentials, subscriptions
and actor memory never persist.

| Protocol | Behavior |
| --- | --- |
| `2026-07-28` (current stateless) | Finite JSON except Events push. |
| `2025-11-25` | The SDK's stateless legacy lane: same tools, grants and envelopes; one finite JSON message; no `mcp-session-id`; server-to-client requests and the GET stream are refused. |

| Tool | Use and authority |
| --- | --- |
| `world_directory` | Lists the member's observable world/timeline/space scopes; current membership and `runtime:world-observe`. |
| `world_status`, `entity_inspect` | Authorized observation and entity inspection, scoped to tenant/world/timeline/space. |
| `command_receipt` | Causal inspector; `runtime:world-inspect` and privacy ceiling. |
| `model_call_search` | [Audited Talk and background model call search](runs.md#inspector-api). |
| `run_receipt`, `run_search` | The [run inspector](runs.md#inspector-api), with participant-only payloads, audit and rate limits. |
| `world_journal` | Journal inspection; `runtime:world-inspect` and the `operator_evidence` ceiling, with audit and rate limits. |
| `event_why` | Recorded Why for an event, command or schedule; public decision evidence only. |
| `command_submit` | Typed [world commands](runtime-world-commands.md). Needs `runtime:world-command`, or the clock grant for clock controls. |
| `runtime_state` | Runtime inspector under `runtime:world-inspect` and the `operator_evidence` ceiling, with privacy redaction and RLS. |
| `runtime_action` | `repair-publication`, `replay-message` and `reconcile-publication`; needs scoped `runtime:world-operate`, with audit and operator limits. |
| `changeset_prepare`, `changeset_apply` | Placeholders; always answer `changesets_unavailable_until_wave_7` without mutation. |

Successful single-world reads include the same-origin owner-only `debugger` path
under `/worlds/{tenantId}/{worldId}/{timelineId}/{spaceId}`.

| Tool | Query |
| --- | --- |
| `world_status` | `?debugger` |
| `world_journal`, `command_receipt`, `event_why` | `?debugger=journal`, plus `&event=<eventId>` for an event |
| `entity_inspect` | `?debugger=actors&actor=<objectId>` |
| `run_search`, `run_receipt`, `model_call_search` | `?debugger=runs`, plus `&run=<runId>` |

`world_directory` and refusals carry no `debugger`.

Talk stays session-only. MCP adapters neither query SQL nor grant access. Each exchange
reauthenticates. Dispatch rechecks identity, membership, grants and privacy.
Tenant/world/timeline IDs specify untrusted scope.

### Owner events

Only authenticated current clients use SDK Events (`io.modelcontextprotocol/events`, SEP-3415).
`events/list` offers `world.journal` push via `events/stream`. Supply `tenantId`, `worldId`,
`timelineId`, `spaceId` and exact journal `kind`. Matches return only scope IDs,
`eventId` (`event_why`) and `commandId` (`command_receipt`).

Opening and 15-second checks incur audited, rate-limited `world_journal`
reads with the original credential until disconnect or revocation. Start at head
or resume the same filter and scope by cursor. Each check scans the next 100
partition positions in order.

### Command attribution and receipts

`command_submit` accepts the strict `/v1/runtime/commands` v1 envelope and returns the ordinary
receipt (committed, kernel-refused or denied). Boundary errors have fixed categories. Command
identity binds receipts to the submitting MCP client. Hosted `command_receipt` returns the
original `receipt.traceId` through the causal inspector.

Client identity combines the verifying issuer and token's `azp` (fallback `client_id`, 1–128
printable characters) as `<issuer>#<client>`. Commands require a world persona. The command owner
seals `channel: mcp:<clientIdentity>` and the member's persona as initiator and effective actor.
Neither headers nor MCP initialization metadata can override them. Why shows the recorded channel
beside the receipt.

### Input and principal limits

| Limit | Value |
| --- | --- |
| Tool arguments | 64 KiB UTF-8 JSON |
| Raw request | 128 KiB (`WORLD_MCP_MAX_REQUEST_BYTES`), checked before parsing |
| Exchanges per principal | 60 per UTC database minute |
| Input work per principal | 240 units per minute: 1 per exchange plus 1 per started 4 KiB of body |

`clockgrove.reserve_world_mcp_request` (`db/schema/12_mcp.sql`) charges every authenticated
exchange before body reads, including initialization, listing and refusals. Canonical
principals share budgets across credentials, worlds and connections. Oversized or
invalid bodies cost 32 body units. No refunds. Storage failures deny access. Only fixed
error categories escape. Tools never call models or billable actions.

## Guest play

A world serving private games ([hosted](private-games.md#hosted) or `pnpm dev:world`) answers a no-bearer `/mcp` POST with a stateless guest server on
both protocol versions, listing only the guest tools; no 401 or challenge. A no-bearer `tools/call`
of an owner tool, and any request with a bearer, take the token path. A no-bearer non-POST answers
405. The Origin rule and per-IP budget apply, charging a guest request once.

| Tool | Returns |
| --- | --- |
| `start_game` `{}` | A new guest's game (`POST /v1/private-games`): `{gameId, token, opening?, answer}`, `opening` if the policy gives one, `answer` the [private-game answer](private-games.md#play). |
| `look` `{gameId, token}` | `GET .../{gameId}/look`: `{answer, place, exits, things, people?, actions}`. `place` and `exits` are `{id, name, description}`, an exit `id` the `move` operand; `things` in reach, even in the dark, are `{id, name, description, carried}`, each `id` that thing alone, no name; a cave's `people` `{id, name}`; `actions` those accepted now, assists on or off. |
| `act` `{gameId, token, action}` | One typed action, a cave's `deposit`, `talk` and `give` included (not `say` or `referee`), naming things and people only by current `look` ids (else `unknown-id`); the next answer with the world's text or `refusal: {code, reason}`. |

The token is the guest's secret: it reaches only its own game (another's answers as unknown) and
expires with the game after 14 idle days. A failed call is a tool error `{ok: false, status,
error}`. On a `won` outcome, `look` and `act` add `You have won.`

In Claude: Settings → Connectors → Add custom connector; paste `RUNTIME_ORIGIN` + `/mcp` and leave
OAuth empty; the Claude phone app reaches it too. Claude calls `start_game`, `look` and `act` and
writes prose or passes on the world's text.

## Guest shared play

A world whose [visitor policy](../../packages/world-pack-sdk/docs/visitors.md) sets
`sharedGuests: true` (default off) lets a no-bearer `/mcp` caller play in its shared space beside
other visitors. Elsewhere, a world with no visitor policy included, every shared tool is a tool
error with `"reason": "This world does not let guests join its shared space."`.

| Tool | Returns |
| --- | --- |
| `shared_join` `{token?}` | A new guest, or `token`'s again: `{token, personaId, look}`. A refusal after admission carries `token`. |
| `shared_look` `{token}` | `{place, exits, things, people, actions, perceived}`: exits `{id, name, to}`, things and the other visitors here `{id, name}` (none in the dark), and `actions` accepted now (a `go` only through an exit a move would pass). |
| `shared_go` `{token, exit}` | `visitor.move`. |
| `shared_say` `{token, text}` | `visitor.say`, heard by everyone here. |
| `shared_whisper` `{token, personId, text}` | `visitor.whisper` to a person the look lists (else `unknown-id`). |
| `shared_wait` `{token}` | No command. |
| `shared_retry` `{token, retry}` | A `pending` command's exact bytes again. |

Acting tools return `{outcome, look, perceived}`. `outcome` is the receipt (`committed`,
`placeId`, `text`: the guest's own act in words) or `{status: "refused", code, reason}`. A 5xx is
retried with the same bytes; still unanswered, it is `pending` with a `retry` for `shared_retry`,
which never applies a command twice. `perceived` is the world's text of the guest's
[scene perceptions](scene-protocol.md) since its last call, characters' included:
`POST /v1/runtime/guests/perceptions` keeps the guest's place, from the head at joining.

The token is a [private-game guest token](private-games.md#hosted), which an opted-in world's
runtime trusts as verified by its store. `POST /v1/runtime/guests/join` admits it as principal
`guest:<sha256>` with persona `persona-guest-…`, a distinct visitor in the journal and Why. It
submits only visitor commands. Limits are a signed-in visitor's: grants, `public_scene` ceiling,
512-character speech, the [MCP budgets](#input-and-principal-limits) of the guest's own principal, the per-IP
budget, and 1,024 guests per world (`world-full`).

## Token authentication

`/mcp` reads `Authorization: Bearer <token>` and verifies issuer, audience, expiry and signature
through `apps/runtime/src/trusted-issuers.ts`, as `/v1/*` does. The verified (issuer, subject) must
map to an existing identity link; nothing here enrolls, links or grants. A refused token, or a
missing one outside [guest play](#guest-play), answers 401 with
`WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp"`.

Protected-resource metadata (RFC 9728) is served at `/.well-known/oauth-protected-resource/mcp` and
`/.well-known/oauth-protected-resource`. It names the resource (`RUNTIME_ORIGIN` + `/mcp`) and the
world's trusted OIDC issuers as `authorization_servers`. A shared-key or test issuer is not listed.
The engine checks no OAuth scope; it authorizes the mapped principal itself.

Tokens are never stored. To end access, the issuer stops issuing tokens, or the principal,
membership or identity link is revoked; the next exchange is refused.

A browser request is admitted only from the runtime's own origin or a `CLIENT_ORIGINS` entry. A
native client that sends no `Origin` is admitted on its token.

### Real path and attacks

| Proof | Covers |
| --- | --- |
| `apps/runtime/test/world-mcp-public.postgres.test.ts` | Production Worker, PostgreSQL and a real SDK client: Journal attribution, Why channel, private payload redaction, foreign-scope refusal, immediate grant and link revocation. |
| `apps/runtime/test/trusted-issuers.journey.test.ts` | Token check, challenge and metadata through the Worker. |
| `tests/database/authorization.sql` | RLS and privilege attacks, including the principal-budget table. |
| `apps/runtime/test/guest-mcp.journey.test.ts` | Hosted Worker and a real SDK client with no token on both protocol versions: guest tool list, a dark cave and a sealed cave (`deposit`) won by ids from `look`, isolated guests, owner tool refusal. |
| `apps/runtime/test/guest-shared-mcp.journey.postgres.test.ts` | Local world and a real SDK client with no token: three guests see and hear each other, a private whisper, a move, refused 513-character speech, unlisted ids and forged tokens, per-guest journal attribution; a world without the opt-in or a visitor policy refuses every shared tool; no `go` through a closed door; joining again resumes; another actor's command is refused. |

## Remote MCP installation

Operators install servers, review tools and bind them to actors. See [local composition](#local-runtime-composition)
and the [operator procedure](../runbooks/runtime.md#local-operator-lifecycle). Hosted MCP and research
require fixture staging bindings and the Workers
[`global_fetch_strictly_public`](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#global-fetch-strictly-public)
flag. Each fixture staging deploy publishes a separate MCP Worker. Wave 8 checks its live
serving location (`request.cf.colo`) against a unique actor query in the recorded result.
Other dictionary replies remain deterministic. Without the
flag the hosted adapter refuses to compose. The [egress receipt](../runbooks/runtime.md#remote-mcp-installation-readiness)
requires `X-Clockgrove-MCP-Strictly-Public: true` from the runtime and a successful public lookup through
that adapter in a completed research turn. A local run cannot attest to Workers routing.

## Transport and untrusted discovery

`SafeMcpHttpClient` (`packages/application/src/mcp-network.ts`) requires `McpNetworkPort` adapters
to verify the original HTTPS hostname and pin connections to admitted addresses.

Only fixture staging's deployment-owned `apps/runtime/src/hosted-mcp.ts` may omit pinning for
`https://mcp-staging.clockgrove.dev`. Workers cannot pin fetch or open TCP sockets to Cloudflare
fixture addresses. Strict public fetch blocks private, loopback and link-local connections without
own-zone overrides or custom Host headers. DNS checks cannot identify the connected IP.

- Only HTTPS URLs without user info, fragment or query are accepted.
- Private, loopback, link-local, metadata and special-purpose addresses are refused, literal or
  resolved, with fixed codes.
- DNS is checked before and after each hop on every adapter. A changed address set is refused.
- Redirects must keep origin and method (307/308). Credentials never cross origins.
- A URL that contains the bearer, raw or decoded, is refused before any request
  (`credential_url_refused`).
- Remote error text never becomes an error message.

`MCP_HTTP_LIMITS`: 3 redirects, 15 seconds and 1 MiB per request.

`RemoteHttpMcpDiscovery` (`packages/application/src/mcp-http.ts`) pins MCP protocol **2025-11-25**
([transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports),
[lifecycle](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)). It
initializes, accepts JSON or finite SSE, and lists tools, resources (with templates) and prompts
with pagination. A persistent SSE stream hits the deadline and fails. Server identity, capabilities
and instructions are untrusted metadata. Discovery has no
`tools/call` or `resources/read`.

| Discovery limit | Value |
| --- | --- |
| Candidates | 256 |
| Pages per listing | 16 |
| Nesting depth | 16 |
| Nodes per value | 16,384 |
| Characters per string | 16,384 |

Four listings plus initialization cap a discovery at 66 requests. A server that exceeds a limit
needs a code change, never a server-supplied override.

Every candidate starts `enabled: false` with `effectClass: external-write`, whatever the server
hints. Tool schemas must use a bounded subset; remote references and executable or regex keywords
fail the whole discovery. Hashes are SHA-256 over JSON with sorted keys. Tool hashes cover input and
output schemas.

## Credential boundary

`packages/application/src/mcp-credentials.ts` owns the credential provider (`McpCredentialVault`).
A credential belongs to the installing operator and the full tenant/world/timeline/installation
scope. Canonical records hold only its opaque reference. Tokens and OAuth state are AES-GCM envelope
encrypted with scope-bound authenticated data, under a keyring separate from artifact keys.

- OAuth supports registered **public clients** only: no dynamic registration, no client secret.
- Scopes come from operator configuration, never server hints.
- The authorization endpoint must share the registered issuer's origin. Discovered endpoints pass
  DNS admission before the connect URL is returned.
- The flow is authorization code with S256 PKCE, issuer binding and single-use state. State expires
  after ten minutes.
- Static tokens are also supported.
- Revocation sets an irreversible storage fence. A later compare-and-swap cannot reactivate it.
- Errors never include provider bodies, caller inputs or causes.

The storage port needs linearizable reads, atomic durable compare-and-swap and the irreversible
fence. An adapter must never delete a tombstone or let a reference become active again. Keep older
key versions until rows using them are retired or re-encrypted. Never compose a memory store in
production. Never put plaintext in events, run evidence, logs, traces, prompts, R2 keys or Durable
Object names.

## PostgreSQL secret provider

`packages/persistence/src/postgres-mcp-secrets.ts` implements the storage port in its own schema.
Only `clockgrove_mcp_secrets` can reach it. This role permits login only on fixture staging. Forced RLS
binds each operation to tenant, world, timeline, installation and installing owner. SQL guards block
clearing a fence, changing scope, deleting tombstones and reusing a revision. The adapter sees only
sealed envelopes and opaque references and writes nothing to the Journal.

The provider holds one pinned session and an exclusive scope lock. Opening it fences every existing
reference in that scope, so operators reconnect credentials after any restart. Never open one per
request. A competing provider fails while the lock is held. A connection error makes it unusable. Role
provisioning is in the [database runbook](../runbooks/database.md#mcp-secret-provider-prerequisite).

## Canonical installation governance

`PostgreSqlMcpInstallations` (`packages/persistence/src/postgres-mcp-installations.ts`, schema in
`db/schema/12_mcp.sql`) records an admitted discovery snapshot with scope, installing operator,
endpoint, server identity, protocol and schema hashes. It accepts no credential and makes no remote
call.

Only `runtime:mcp-install` may install, review, enable, bind, refresh or revoke; world owners hold it
by default. Actors, models and `runtime:world-operate` alone cannot. Authority is checked from
canonical membership inside the database transaction.

An operator reviews an exact tool schema hash and assigns one effect class: `read`, `world-write`,
`external-write`, `destructive`, `network` or `cost`. Resources and prompts stay disabled. Refresh
compares the new snapshot with the pins:

- unchanged tools keep their reviews;
- changed or removed tools lose enablement and are listed in `drifted` until re-reviewed;
- a protocol change requires review of every tool.

Revocation is terminal. Each change writes an attributed Journal event in the same transaction. The
payload stores `operationJson` text so arbitrary schema numbers survive the Journal's integer-only
encoding.

## Authorized discovery composition

`McpInstallationService` (`packages/application/src/mcp-installation-service.ts`) checks
`runtime:mcp-install` before any DNS or HTTP, then runs discovery through `SafeMcpHttpClient`. The
caller supplies an installation ID and endpoint, never a snapshot. Authority is checked again in the
Journal transaction, so a grant revoked during discovery cannot commit. No transaction spans a
remote request.

Refresh reads endpoint and space from canonical storage and refuses inactive installations. If
discovery fails or the commit is rejected, refresh disables the whole installation and clears its
reviews, under its own command ID. If that disable is uncertain, it returns
`installation_change_failed`; treat the installation as unavailable. A disabled installation is
never reactivated: reconnect means a new installation. Network policy refusals stay readable codes;
other failures are fixed codes.

## Scoped binding policy and registry admission

`McpBinding` and `PostgreSqlMcpBindings` store binding policy. A change needs `runtime:mcp-install`
and writes a `McpBindingChanged` Journal event with its row. The database rechecks membership,
refuses actor identities and direct writes, and increments the installation revision.

A binding names an exact tool/protocol/schema pin, one tenant/world/timeline/actor/session scope,
and an enabled allow or deny. Policy fields:

| Field | Meaning |
| --- | --- |
| Input fields | Top-level argument allowlist; empty allows none. |
| Destinations | Exact allowlist; empty allows none. |
| Calls | Limit; zero grants no use. |
| Effect classes | Allowed classes. |
| Budget | Microdollars. |
| Expiry | UTC; rechecked at authorization. |
| `idempotency` | `none` (default), `application` or `provider`; see [governed writes](#governed-writes-and-human-controls). |

`resolveMcpCapabilityRegistry` adds remote tools to the existing `CapabilityRegistry`. A remote name
includes installation ID, tool ID, protocol version and schema hash. A tool is granted only if the
installation is active, a current review enables the exact pin, the tool is not drifted, and a
matching binding allows it. Server descriptions never become instructions. Unsupported schema
keywords fail closed.

Resolution order:

1. Any enabled matching deny blocks, including an ancestor deny or one on an older pin. Denies never
   expire.
2. Otherwise the most specific allow wins; equally specific allows intersect.
3. A trusted session approval can only narrow.

Missing destination or cost metadata refuses use.

## Owned credential-backed discovery

`McpCredentialInstallation` owns one installation attempt and one credential provider. It checks
installation authority before opening the provider and fixes operator and scope first. The provider
stays open across OAuth begin/callback, refresh and discovery. The bearer reaches discovery only
inside `McpCredentialVault.use`. OAuth metadata endpoints never receive it. Raw and decoded
credential echoes are refused.

- Installation commits only after credential connection and safe discovery.
- A failed install, or a failed OAuth or discovery refresh, disables the installation and closes the
  provider.
- Revocation commits canonically before calling the remote OAuth revocation endpoint.
- Cleanup accepts an installation already disabled or revoked.
- Known network-policy refusal codes (private target, unsafe redirect, DNS change) pass through.
  Other failures become a generic credential-unavailable error with no remote text.

## Local runtime composition

`McpRuntimeOperator` keeps provider ownership across authenticated operator requests: OAuth
begin/callback, refresh and revoke. It checks installation authority before outbound work and
Journal commits. The browser sees fixed refusal codes, discovery data and policy state, never a
credential reference.

`pnpm dev:world` composes it in `apps/runtime/local/world-entry.ts` with a per-run keyring, the
`clockgrove_mcp_secrets` connection and a network port that answers only the in-process fixture
server (`apps/runtime/local/mcp-fixture.ts`, a reserved `.test` origin). The same entry composes
governed research (`researchConfiguration`), so local actors call bound tools through the
external-effects queue ([local world scenarios](../runbooks/runtime.md#local-world-scenarios)).

`composeMcpOperator` needs a direct secret database connection, a dedicated keyring and network/OAuth
configuration. Workers forward operator requests over `MCP_OPERATOR_DO` to `McpOperatorDO`, one
Durable Object that holds the sockets so callbacks and refreshes work across requests. Its name holds
no credential, endpoint or installation data, and it writes no Durable Object storage. Closing the
provider disables credential installations; a lost owner is never recreated from a pool.
`RuntimeComposition.mcpConfiguration` wires owner lifetime and actor revision notification.

`actor_mcp_admission` reads the live participant and membership and returns a scoped registry
snapshot without endpoint, owner or secret data. Admission spans spaces in the tenant/world/timeline
scope; the participant still needs membership in the session's space. Actor owners reload admission
before claim, model context and proposal, so revocation stops new use even after a missed
notification.

## Effect ledger

`effect_intents` and `effect_attempts` (`db/schema/11_effects.sql`) record every remote call. The
base runtime role has read-only ledger access with scoped MCP installation authority and the
`operator_evidence` ceiling. Fixture staging adds scoped operator recovery grants. Installation
and binding authority alone never authorize a call.

- Intent identity and its idempotency key last for the world's lifetime.
- Each intent allows one attempt. An interrupted call is never resent under that identity.
- Attempts end in an explicit disposition, including uncertain; uncertainty is never guessed.
- Success requires an encrypted result. Arguments and results live in encrypted artifacts.
- Unknown cost stays distinct from zero.
- Non-live timelines cannot enqueue external calls
  ([preview effect policy](../runbooks/database.md#preview-effect-policy)).

### Attempt persistence

`PostgreSqlEffects` (`packages/persistence/src/postgres-effects.ts`) runs the attempt lifecycle. Its
client needs ledger-write authority. Claiming locks the full effect identity. Only the transaction
that moves an intent from pending to started gets the attempt; duplicates read state. A started
attempt stays started until an outcome is written. Completion records the attempt and settles the
intent together. Recovery settles a started intent from its terminal attempt. Accounting counts
known cost and unknown-cost attempts separately.

An operator retry of an uncertain effect opens a new session in the voice of the effect's session
(`clockgrove.conversation-mode`). An effect with no session for its actor retries in the `cognitive`
voice.

### Read-execution transport

`RemoteHttpMcpReadAdapter` (`packages/application/src/mcp-execution.ts`) initializes, acknowledges
and sends one `tools/call`, with no retry. It refuses every redirect on `tools/call` and records
uncertainty. It gets the credential through the vault callback; callers pass only the opaque
reference. It returns `McpReadEvidence` with `trust: untrusted_evidence`, a success or tool-error
status, text and unknown cost. `McpReadFailure` codes are `not_sent`, `uncertain` and
`result_refused`; none means a resend is safe.

| Limit (`MCP_READ_LIMITS`) | Value |
| --- | --- |
| Normalized arguments | 64 KiB |
| Output text | 64 KiB (configurable lower) |
| Text blocks | 32 |
| Nesting depth | 16 |
| JSON nodes | 16,384 |

Only bounded text crosses the boundary: control and bidirectional override characters are replaced,
and metadata and annotations are dropped. Unsupported, malformed or oversized
results are refused before the model sees them. Echo screening uses the exact Authorization token
sent. Results are untrusted evidence and never reach policy, catalog or grants.

### Intent and outbox persistence

`PostgreSqlEffects.reserve` writes an admitted intent and its `external-effects` outbox row
atomically. An executable intent needs a conversation event in the exact scope; the dispatch
partition comes from that event. The outbox allows one dispatch per event, so each call has its own
event. Blocked, simulated and refused intents record a reason and no outbox row.

An identical retry returns the recorded effect. A changed argument hash, identity, attribution,
reservation or dispatch fails closed. A missing or inconsistent dispatch is never repaired, since
that could enqueue old work again.

### Queue execution boundary

`apps/runtime/src/external-effects.ts` consumes `external-effects` with `TypedQueueConsumer`. The
payload carries identity only; the consumer checks it against canonical event and intent metadata.
Scope, source event, correlation, partition and privacy must agree. The argument hash is
rechecked: lowercase SHA-256 of UTF-8 JSON with recursively sorted keys. Non-JSON values are refused.

The consumer claims the attempt before calling the adapter; only the winner executes. A terminal
duplicate reconciles without a call. A duplicate of a started attempt fails visibly. Results are
saved as encrypted artifacts before success is recorded. Failures record fixed codes. A storage
failure retries recovery, never the remote call. Dead-letter and exhausted-publication diagnostics
settle unsent effects and resume waiting turns.

### Canonical read admission

`PostgreSqlMcpReadAdmission` (`packages/persistence/src/postgres-mcp-read-admission.ts`) reloads the
installation and exact reviewed read pin, resolves bindings through the capability registry, and
normalizes arguments through the pin's schema. A member turn also needs the exact versioned MCP
capability in its current membership grants; a binding cannot supply it. A proactive turn uses the
installing owner's current authority.

Capacity belongs to the turn across retries and run segments. One transaction records the call,
time, output and cost reservations with the intent and outbox. Identical retries reserve nothing
more. A conflicting retry writes an immutable refusal receipt (`arguments_changed` or
`retry_conflict`) without the presented arguments. Reservations are kept even when actual cost is
unknown. Reserved money is not a price observation.

`MCP_READ_TURN_DEFAULTS` (`packages/persistence/src/postgres-mcp-admission.ts`):

| Bound | Default |
| --- | --- |
| Tool calls | 3 |
| Model steps | 4 |
| Cost | 250,000 microusd |
| Time | 135 s (45 s a call: three 15-second requests) |
| Output | 192 KiB (64 KiB a call) |

Less remaining capacity refuses a new call. Global, world and installation kill switches are checked
at reservation and again before execution. A revocation or switch refuses the next admission; it
never cancels a call already sent. Switches need a privileged operator connection; there is no actor
capability or HTTP endpoint for them.

## Governed research

`apps/runtime/src/research.ts` composes admission, the effect ledger, encrypted artifacts and the
queue consumer. Order for each call:

1. Resolve installation, reviewed pin, binding and member grant (or the installing owner for a
   proactive turn).
2. Normalize arguments and run network preflight.
3. Reserve capacity and write the effect with its encrypted argument artifact. The outbox publishes
   only an effect reference on `external-effects`.
4. Before execution, recheck revocation and kill switches.
5. The adapter resolves credentials through the installation owner.

Only one attempt sends. Queue redelivery reads the stored result without contacting the server. The
executor writes a heartbeat every 15 seconds. An attempt whose last heartbeat (or start) is over 60
seconds old is lost; reconciliation uses a sealed result or records uncertainty. That write rechecks
the lease under the intent lock, so a concurrent heartbeat keeps the attempt started. A late
completion cannot overwrite a terminal disposition. A completed call wakes the same turn through
`tool_completed`.

A labelled, bounded
excerpt enters model context; the full sanitized result stays protected. `[tool:<callId>]` citations
and run steps link message, turn, run, call, grant, effect and result. See
[turn recovery](conversation-fibers.md#governed-research-turns),
[run evidence](runs.md#research-evidence) and the
[operator procedure](../runbooks/runtime.md#external-effects-recovery). CI and local proofs
use scripted models only.

## Approval ledger

`PostgreSqlEffectApprovals` stores one `effect_approvals` row per scoped approval ID. The immutable
binding holds the proposed effect ID, space, requesting and designated principals, argument and
effect hashes, an optional encrypted argument-artifact reference, lifetime and database expiry.
Arguments never go in approval metadata. The default lifetime is 600 seconds. Repeating a request
keeps its expiry; a changed binding conflicts. Expiry uses the database clock after locking the row.

- Only the designated principal may decide or revoke. Approve and deny are final; pending or
  approved requests may be revoked.
- Consumption needs an approved, unexpired, exact binding on a live timeline, and succeeds once.
  `consumeInTransaction` joins it to intent creation.
- Replaying a live approval into a preview write admission returns `preview_credential_denied`
  and records an installation credential audit and preview denial receipt, without consuming the
  approval or invoking the provider. Ordinary preview writes remain blocked.
- Denied, expired, revoked and consumed rows never become approved.
- The base runtime role has read-only access under operator RLS.

A stored approval is not a grant; the trusted caller must authenticate the person. Proofs: `apps/runtime/test/effect-approvals.postgres.test.ts`
and `tests/database/effect-approvals.sql`.

## Atomic approved-effect reservation

`PostgreSqlApprovedEffects` consumes the exact approval and reserves the effect and outbox in one
transaction; a failure rolls back both. A versioned effect hash binds all intent and dispatch
metadata. The argument digest is recomputed from the normalized arguments. Scope, principal,
artifact and expiry must match. `approvedEffectIdempotencyKey` hashes the approval address and is the
ledger key.

An identical retry returns the existing outcome; it never consumes another approval, resets an
outcome or adds a dispatch. Callers
of the in-transaction entry point must propagate every error and roll back; `reserve` does this
itself. Proof: `apps/runtime/test/approved-effects.postgres.test.ts`.

## Protected-write admission

Protected-write admission (`packages/persistence/src/postgres-mcp-write-admission.ts`) reloads the
installation, reviewed schema and effect pin, binding and session member grant. It validates
normalized arguments and the encrypted argument reference. Then, in one transaction, it consumes the
approval, reserves capacity and creates the effect and outbox. Writes share the read kill switches,
turn budgets and live-timeline fence.

Every call needs its own approval:

| Proposal | Approver |
| --- | --- |
| Session turn | The session person, within their grants |
| Operator retry of their own uncertain call | That operator |
| Proactive (actor-initiated) | `WORLD_APPROVER` ([runtime runbook](../runbooks/runtime.md)); refused `approver_unconfigured` when unset |

Recovery returns the recorded outcome without consuming approval, capacity or outbox again. The
read adapter cannot execute a write admission. Proof:
`apps/runtime/test/mcp-write-admission.postgres.test.ts`.

## Uncertainty resolution

`PostgreSqlEffectResolutions` stores one immutable operator finding (`done` or `failed`) per settled
uncertain intent for the world's lifetime. Authenticate and authorize the operator after provider
verification. Bind the full address, space, terminal uncertain attempt and resolver. PostgreSQL timestamps
it. Exclude responses, arguments, free text and credentials.

Identical submissions return the record. Changes conflict. Intent and attempt remain uncertain with
unknown cost. Nothing is enqueued or retried. Proofs:
`apps/runtime/test/effect-resolutions.postgres.test.ts` and `tests/database/effect-resolutions.sql`.

## Governed writes and human controls

| Effect class | Approval |
| --- | --- |
| `read` | None |
| `network` | Per the binding's approval policy |
| `external-write`, `destructive`, `cost` | Always |

Approval never creates a missing grant, and there are no standing approvals. Changed arguments need
a new approval. Membership, pin, binding, kill switch, budget and live timeline are rechecked at
reservation and dispatch. Repeated clicks cannot authorize another attempt.

With the trusted host hook installed, the actor checkpoints a call in `approval_waiting`, keeping the
encrypted proposal and call/effect identity. Recovery reads approval state; no model authorizes the
call. Denied, expired and revoked approvals become recorded tool refusals. A missing approval
dependency fails closed.

`apps/runtime/src/effect-controls.ts` rechecks scoped authority. Encrypted argument previews must match
the argument hash. POST full scope and command identity to `/v1/runtime/effects/` with a verified
human bearer. No cross-origin browser or model access. See `@clockgrove/client` decoders in
`packages/contracts/src/owner-controls.ts`.

Fixture staging exposes only `uncertain` without `sessionId`, `resolve` and `retry` through `clockgrove_runtime`, all
requiring `runtime:world-operate`. Only scoped operator controls can append resolutions. The executor
cannot access resolutions or update `decided_by`. Local controls follow this table.

| Action | Who |
| --- | --- |
| `approvals`, `approval` | The designated approver; `approval` returns the exact argument preview |
| `decide` (approved or denied), `revoke` | The designated approver |
| `uncertain` with `sessionId` | A current session participant with conversation privacy; that session's proposals only |
| `uncertain` without `sessionId`, `resolve`, `retry` | `runtime:world-operate` and conversation privacy |

`RemoteHttpMcpWriteAdapter` shares the read adapter's credential handling and HTTP bounds and sends
one `tools/call` with no retry. A failure before sending is `failed`. A missing, malformed, rejected
or unpersisted reply after a possible send is `uncertain`. Queue redelivery, preview and replay never
resend. Credential canaries are screened before a result is stored or shown to a model.

Retry of an uncertain write is a new call with fresh approval and admission; the old record stays.
The binding's `idempotency` decides whether retry is allowed:

| Value | Meaning |
| --- | --- |
| `none` (default) | Never retry an uncertain write. |
| `application` | The same normalized arguments are safe to repeat. |
| `provider` | The provider honors a stable `Idempotency-Key` header on `tools/call` (a provider contract, not MCP). |

Models and tool results cannot set this or decide approval or resolution. The conversation shows
pending approvals with their preview and the session's unresolved uncertainty, even if the model
fails. The operator view shows routed approvals and unresolved uncertainty. The actor's reply cites
its tool call, including an uncertain outcome.
