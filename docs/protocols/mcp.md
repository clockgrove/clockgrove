# First-party world MCP and remote installation

## First-party server readiness

`RUNTIME_ORIGIN/mcp` accepts [trusted bearers](../runbooks/runtime.md#first-party-world-mcp-connection)
or [guests](#guest-play). Missing `RUNTIME_ORIGIN` yields 503 `mcp_unavailable`.
No MCP credentials, OAuth authorization or consent screens.

`apps/runtime/src/world-mcp-endpoint.ts` verifies credentials, durably reserves principal
capacity and dispatches to `RuntimeWorker`. Per-request `createMcpHandler` servers
(`world-mcp-server.ts`) persist no sessions, credentials, subscriptions or actor memory.

Stateless versions share tools, grants, envelopes. `2026-07-28` returns finite JSON
except [owner](#owner-events), [visitor](#visitor-events) and [game](#guest-play) push streams.
`2025-11-25` returns one JSON message without `mcp-session-id`, refusing server-to-client requests and GET streaming.

- `world_directory` lists members’ observable world/timeline/space scopes (`runtime:world-observe`).
- `world_status`, `entity_inspect` inspect authorized tenant/world/timeline/space scopes.
- `command_receipt` requires `runtime:world-inspect` and causal inspector privacy.
- `model_call_search` audits [Talk/background searches](runs.md#inspector-api).
- `run_receipt`, `run_search` provide audited, rate-limited [run inspection](runs.md#inspector-api) with participant-only payloads.
- `world_journal` (audited, rate-limited), `runtime_state` (redacted, RLS) require `runtime:world-inspect` and `operator_evidence`.
- `event_why` explains events/commands/schedules via public decision evidence.
- `command_submit` accepts typed [world commands](runtime-world-commands.md) with `runtime:world-command` or clock grants (clock controls).
- `runtime_action` requires scoped `runtime:world-operate` for `repair-publication`, `replay-message`, `reconcile-publication`. Audit and operator limits apply.
- `changeset_prepare`, `changeset_apply` return `changesets_unavailable_until_wave_7` without mutation.

Only successful single-world reads include owner-only same-origin `debugger` paths under
`/worlds/{tenantId}/{worldId}/{timelineId}/{spaceId}`.

- `world_status` `?debugger`.
- `world_journal`, `command_receipt`, `event_why` `?debugger=journal` plus `&event=<eventId>` for events.
- `entity_inspect` `?debugger=actors&actor=<objectId>`.
- `run_search`, `run_receipt`, `model_call_search` `?debugger=runs` plus `&run=<runId>`.

Talk stays session-only. Adapters cannot query SQL or grant access. Exchanges reauthenticate.
Dispatch rechecks identity/membership/grants/privacy for untrusted scopes.

### Owner events

Authenticated `2026-07-28` SDK Events (`io.modelcontextprotocol/events`, SEP-3415)
support `events/list`, `events/stream` (push), `events/poll`. Start live or resume
with identical inputs and cursor. Polls, stream checks, subscriptions, renewals and
deliveries repeat audited reads (`runtime:world-inspect`, `operator_evidence`).
Streams/webhooks check every 15s (recommended poll interval).

Webhooks require `MCP_OPERATOR_DO` and `MCP_EVENT_WEBHOOK_URL` (approved HTTPS receiver). No credentials/query/fragment, redirects or retries.
The SDK verifies destinations and signs POSTs. Renew via `events/subscribe` before
`refreshBefore` (≤1h). Cancel via `events/unsubscribe`.
Per-principal objects retain timers/leases/secrets in memory.
Renewal replaces that lease's credential. Resubscribe after expiry/restart.

[Private](private-games.md) `game.started`, `game.won` (empty inputs) and `game.idle`
(positive integer `idleSeconds` while playing) return `gameId` (`game_client_calls`)
and entry scope `{tenantId,worldId,timelineId,spaceId}` (`runtime_state`).
Checks spend principal quota scanning 100 retained-game transitions.

Other events enforce scope/tool limits.

- `world.journal` scans 100 consecutive `world_journal` positions/check for exact
  `kind`, returning only scope, `eventId` (`event_why`), `commandId` (`command_receipt`).
- `runtime.intervention` tracks `runtime_state`’s 20 oldest unresolved reactions
  (`public_scene`). After opening, new/returning interventions or changed actions,
  attempts, overdue deadlines or dead-letter times emit scope, `messageId`, `action`.
  Failed publications suggest `repair-publication`, dead-lettered deliveries
  `replay-message`, pending/leased publications ≥5min past due/lease expiry
  `reconcile-publication`. Recheck `runtime_state` before `runtime_action`
  (requires `runtime:world-operate`).
- `model.failed` reports failures/refusals once per invocation, even when fallback succeeds.
- `spend.crossed` reports the first call bringing visible post-subscription spend
  to ≥`capMicrousd` (positive safe integer) × `fraction` (`0<fraction≤1`).
  Reservations substitute for unknown costs.

Model events read one `model_call_search` page/check in settlement order via `eventAfter`
(`head` or previous decimal `deliveryPosition`). Payloads include scope, `callId`, `traceId`
(trace search), nullable `runId` (`run_receipt`), nullable `commandId` (`command_receipt`).

### Command attribution and receipts

`command_submit` requires strict `/v1/runtime/commands` v1, returning a client-bound
receipt (committed, kernel-refused or denied) or fixed boundary error (e.g. [`sensitive-text`](sensitive-text.md)).
Hosted `command_receipt` includes `receipt.traceId`.

The command owner seals `channel: mcp:<clientIdentity>` (verifying `<issuer>#<client>`,
token `azp` or fallback `client_id`, 1–128 printable characters) and required world persona
(initiator/effective actor). Headers/initialization cannot override either. Why shows channel.

### Input and principal limits

Arguments allow 64 KiB UTF-8 JSON, requests 128 KiB before parsing (`WORLD_MCP_MAX_REQUEST_BYTES`).
`clockgrove.reserve_world_mcp_request` (`db/schema/12_mcp.sql`) charges authenticated
principals across credentials/worlds/connections before reading bodies, including refusals.
Each UTC database minute allows 60 exchanges and 240 units (1/exchange plus 1/started
4 KiB, 32 for invalid/oversized bodies). No refunds. Storage failures deny.
Errors have fixed categories. Tools trigger no models or billable actions.

## Guest play

A **storyteller** is the AI between a player and a world.

[Hosted](private-games.md#hosted) and `pnpm dev:world` support both stateless versions.
Bearerless `POST /mcp` skips challenges (otherwise 405 without credentials). Verify bearer/owner requests and origin. Charge one IP-budget unit/request.

Later tools take `{gameId,token}`. Reads preserve turn/journal. Hide app-only twins
(`_meta.ui.visibility=["app"]`) from models.

- `start_game {name?}` gives `{gameId,token,narrator,opening?,goal?,answer,howTo,suggestions}`
  ([answer](private-games.md#play), policy-dependent opening/goal).
- `resume_game {gameId}`: [programs](private-games.md#programs-that-play-for-guests) only.
- `join_game {invitation,name?}`. [Leaders](private-games.md#leaving-and-removal) `invite`,
  `withdraw_invitation`, `remove_visitor`; anyone `leave_game`.
- `make_pass {token,gameId?}`, then [elsewhere](private-games.md#carry-on-in-another-app)
  `use_pass {pass,endOld?}`, like `join_game` or `shared_join`.
- `game_media`/`game_media_page`/`game_media_bring`/`game_media_delete`:
  [media](private-games.md#bring-a-photo-or-recording); then `act` `bring {item}`/`play {objectId}`.
- `news {on?,kinds?,timeZone?,quietHours?,limit?,handle?}` sets the player's
  [news agreement](private-games.md#news-while-away).
- `wait_for_perceptions {after,waitMs?}` resumes the [feed](private-games.md#characters) from `after`
  (default 0). `waitMs`: 0–30000. Timeout: `{perceptions:[]}`.
- `view_perceptions`: app-only `wait_for_perceptions`.
- `look` extends `GET .../{gameId}/look` with `{answer,place,exits,things,people,actions}`.
  Place/exits have `{id,name,description}` (move by exit id), other people `{id,name,kind}`
  (visitor/inhabitant). Reachable things retain unique ids and `carried` in darkness. Actions ignore assists.
- `view_state`: app-only `look`.
- `act {action,key?}` returns world text or `refusal:{code,reason}`. Unlisted thing ids
  (including hints, excluding gifts) trigger pre-dispatch `unknown-id`.
  Actions: `deposit`, `talk {characterId,topic?}`/`shove`/`hush`, `say {text}`, `give {characterId,objectId}`,
  `wait` and [fastening](private-games.md) acts. Engine refusals cover talk/gifts (`unknown-character`, `not-held`).
  Send unlisted actions verbatim via `{kind:"attempt",text,toolId?,targetId?}`. No direct `referee`.
  Repeating `key?` replays its answer; another action: 409 `key-reused`.
- `view_act {action}`: app-only, forwards only `view_state` actions (else `unlisted-action`).
- `why {event?,topic?,eventIds?,day?}` accepts one-based `event` (perceived `chain`, selected first) or
  `topic` (default `refusal`, latest only, or `score` with causes).
- `recap` returns `{place,carried,score,maximumScore?,goal,answers}` (answers with positions).
  `goal` is the stated goal or plain scoring words.
- `hint {level?}` previews `{hint:{level,text}}` or `{refusal}`. After committed hints, escalate `level`:
  `nudge` (default), `pointer`, `answer`. Previews ignore assists, respect disabled hints.
- `gazette {day}`: finished day's [paper](gazette.md); `why`/`shared_open` [take](gazette.md#citations)
  `eventIds`+`day`.

`game.perception {gameId,token}` delivers authenticated `{position,cause,perception}` (push-only, one-second checks).
Null cursors start live. Decimal positions resume.
`speech` quotes `{speaker:{id,name,kind},text}` stay apart from descriptions, without authority.

First replies relay `howTo`/`suggestions` matching `look` actions.
Turn-free puzzle reads add only `observation` from unchanged answers.
Even in darkness, `status`/`inventory` target `you` (`characterId=answer.guestId`) in `people`.
`examine` answers any id `look` names.

Secret tokens; games expire after 14 idle days.
Errors return `{ok:false,status,error,reason?}` ([`sensitive-text`](sensitive-text.md) adds `category`). Winning `look`/`act` append `You have won.`

Add connector `RUNTIME_ORIGIN/mcp` (no OAuth) in Claude (also mobile) Settings → Connectors.
Start/join return the pack's [narrator](../../packages/world-pack-sdk/docs/visitors.md#narrator)
or `null`. Follow instructed default voice. Quote speech exactly, adding no facts.
Never invent/paraphrase player speech or mock terse input. Only player input supplies fields.
Answers use text and `structuredContent`. All rulings disclose AI
(`ruling`, shared `outcome.ruling`).

## Guest shared play

Bearerless [visitor play](../../packages/world-pack-sdk/docs/visitors.md) requires `sharedGuests:true`.
Otherwise `guests-not-shared`.

- `shared_join {token?}` joins/resumes with `{token,personaId,narrator,look,perceived,speech,items,howTo,suggestions}`.
  Pass `token` thereafter. Suggestions include `placeId`.
- `shared_look {placeId?}` lists place, exits, things, people, actions by id.
- `shared_go {exit,key?}`.
- `shared_attempt {text,key?}` (referee, verbatim input).
- `shared_say`/`shared_emote {text,key?}` (aloud/attributed).
- `shared_whisper {personId,text,key?}` (confirms listener name).
- `shared_wait {placeId?}`.
- `shared_commons {kind,...}` [builds/makes/votes/farms/trades](../../packages/kernel/docs/commons.md#on-a-live-world).
- `shared_bring {item,key?}`/`shared_play {target,key?}` [bring/play media](media-desk.md#bringing-it-into-the-world).
- `shared_media`/`shared_media_page`/`shared_media_bring`: [desk](media-desk.md#the-upload-page) notice, tickets, link, file. [`shared_media_delete {thingId?,item?}`](media-desk.md#deleting-it).
- `shared_plot {plotId?,since?}` reads [your plot](../../packages/kernel/docs/commons.md#visitor-plots) or open plots.
- `shared_retry {retry}` accepts that guest’s exact command within five minutes (else `invalid-retry`).
- `shared_open {eventIds,day?}` returns perceived `events` as
  `{eventId,category,text|speech,why:{reasonCode,modality,causes}}` without consuming perceptions.
  Causes carry `{eventId,category,text|speech}`. Skips unknown/unperceived ids.

`shared_go`–`shared_play` return `{outcome,look,perceived,speech,items}`. Outcomes include
`committed` (journaled text), `refused` (code/reason; [`sensitive-text`](sensitive-text.md) adds `category`) and `pending` (signed retry after three 5xxs).

People match private play. Calls deliver unread [descriptions](scene-protocol.md) (`perceived`)
and `speech` (`kind`: `say`, `emote`, `whisper`). Pending/refused consume neither.
`items` preserves engine order (`{category,text|speech,eventIds}`; joins/moves add
`personId`,`placeId`; text names). Rejoining storytellers cite eventIds, prioritizing player interests; no engine ranking/model calls.

[Guest tokens](private-games.md#hosted) identify distinct journal/Why principals
(`guest:<sha256>`) and personas (`persona-guest-…`) via `clockgrove_guest_admission` only,
never identity-linked. Visitor commands and grants only, `public_scene` ceiling,
512-character speech, 64 KiB arguments, [MCP budgets](#input-and-principal-limits),
per-subject request budget, 1,024 guests/world (`world-full`).

## Visitor Events

`2026-07-28` exposes `io.modelcontextprotocol/events` (SEP-3415 schemas via `events/list`).
Supply `shared_join`’s `{token}`, `start_game`’s `{token,gameId}` or bearer plus
`{tenantId,worldId,timelineId,spaceId}`. Payloads use look ids.

- `visitor.speech` — `{speakerId,kind,text}` for audible `say`, visible `emote` or recipient-only `whisper`.
- `visitor.arrived`/`visitor.left` — `{personId}` entering/leaving view.
- `visitor.place` — `{placeId}`. Changed conditions/exits.
- `visitor.outcome` — private `{outcome}`, `won` or `ended` (turn limit).

Private events require player credentials.
One-second `poll` (`events/poll`) or `push` (SSE `events/stream`) checks reauthorize
within [budgets](#input-and-principal-limits) until game/visitor end without refreshing inactivity.
Start live or resume independently of `perceived`. Signed shared cursors cover 128 scene positions.
Snapshots coalesce. Look after gaps.

Signed visitors alone get `webhook` to verified HTTPS `CLIENT_ORIGINS`
(five-second timeout, no redirects/retries). Renew (`events/subscribe`) within
25 seconds or cancel (`events/unsubscribe`). Resubscribe after isolate eviction.

Fallbacks: `shared_wait`, private `act {kind:"wait"}`, `wait_for_perceptions`.

## Token authentication

`/mcp` and `/v1/*` verify `Authorization: Bearer <token>` issuer, audience, expiry and signature
through `apps/runtime/src/trusted-issuers.ts`. Issuer and subject require an existing identity
link to a principal. MCP never enrolls, links or grants. Invalid or missing credentials outside
[guest play](#guest-play) return 401 with
`WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp"`.

RFC 9728 metadata at `/.well-known/oauth-protected-resource/mcp` and
`/.well-known/oauth-protected-resource` names `RUNTIME_ORIGIN/mcp` and trusted OIDC
`authorization_servers`, excluding shared-key and test issuers. Authorization uses
the mapped principal without OAuth scopes.

Tokens never persist. Issuers can halt issuance. Exchanges check issuer availability,
principal, membership and link revocation. Browsers require runtime origin or
`CLIENT_ORIGINS` membership. Native clients without `Origin` authenticate by token.

### Real path and attacks

Worker tests (`apps/runtime/test/`)

- `world-mcp-public.postgres.test.ts` — attribution, Why channel, private redaction, scope, immediate grant/link revocation.
- `trusted-issuers.journey.test.ts` — token verification, challenge, metadata.
- `guest-mcp.journey.test.ts` — hosted bearerless isolation, both versions, cave wins, owner refusals.
- `guest-mcp-surface.journey.test.ts` (golden),
  `guest-shared-{join,speech,attempt,go,open,refusals}`, `guest-private-{attempt,events}`
  `.journey.postgres.test.ts` — local guests and signed visitors,
  poll/stream delivery, citations, limits, impersonation and opt-in refusals.

`tests/database/authorization.sql` covers RLS and privilege attacks including principal budgets.

## Remote MCP installation

Operators install servers, review tools and bind actors ([composition](#local-runtime-composition),
[procedure](../runbooks/runtime.md#local-operator-lifecycle)). Hosted MCP and research require
fixture staging bindings and Workers
[`global_fetch_strictly_public`](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#global-fetch-strictly-public)
for adapter composition. Each fixture staging deploy publishes a separate MCP Worker.
Wave 8 verifies serving location (`request.cf.colo`) against a unique actor query.
Other dictionary replies stay deterministic.
The [egress receipt](../runbooks/runtime.md#remote-mcp-installation-readiness) requires
`X-Clockgrove-MCP-Strictly-Public: true` and a public adapter lookup during a completed
research turn. Local runs cannot attest Workers routing.

## Transport and untrusted discovery

`SafeMcpHttpClient` (`packages/application/src/mcp-network.ts`) requires `McpNetworkPort` adapters
to verify the original HTTPS hostname and pin connections to admitted addresses.

Only fixture staging's `apps/runtime/src/hosted-mcp.ts` may omit pinning, for
`https://mcp-staging.clockgrove.dev`: Workers cannot pin fetch or open TCP sockets to Cloudflare
fixture addresses. Strict public fetch blocks private, loopback and link-local connections without
own-zone overrides or custom Host headers; DNS checks cannot identify the connected IP.

- Require HTTPS without user info, fragments or queries.
- Reject literal or resolved private, loopback, link-local, metadata and special-purpose addresses
  with fixed codes.
- Every adapter checks DNS before and after each hop, rejecting changed address sets.
- Redirects preserve origin and method (307/308). Credentials never cross origins.
- Reject URLs containing raw or decoded bearers before dispatch (`credential_url_refused`).
- Errors omit remote error text.

`MCP_HTTP_LIMITS`: 3 redirects, 15 seconds and 1 MiB per request.

`RemoteHttpMcpDiscovery` (`packages/application/src/mcp-http.ts`) pins MCP protocol **2025-11-25**
([transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports),
[lifecycle](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)). It
initializes, accepts JSON or finite SSE, and lists tools, resources (with templates) and prompts
with pagination; a persistent SSE stream fails at the deadline. Server identity, capabilities and
instructions are untrusted. Discovery has no `tools/call` or `resources/read`.

Discovery limits are 256 candidates, 16 pages per listing, depth 16,
16,384 nodes per value and 16,384 characters per string. Initialization and four listings
allow 66 requests total. Raising limits requires code changes.

Candidates start `enabled: false` with `effectClass: external-write` regardless of server hints.
Tool schemas must fit a bounded subset. Remote references, executable keywords or regex keywords
fail discovery. SHA-256 hashes cover key-sorted JSON, including tool input and output schemas.

## Credential boundary

`packages/application/src/mcp-credentials.ts` owns the credential provider (`McpCredentialVault`).
A credential belongs to the installing operator and the tenant/world/timeline/installation
scope. Canonical records hold only its opaque reference. Tokens and OAuth state are AES-GCM envelope
encrypted with scope-bound authenticated data, under a keyring separate from artifact keys.

- OAuth supports registered **public clients** only: no dynamic registration, no client secret.
- Scopes come from operator configuration, never server hints.
- The authorization endpoint must share the registered issuer's origin. Discovered endpoints pass
  DNS admission before returning the connect URL.
- The flow is authorization code with S256 PKCE, issuer binding and single-use state. State expires
  after ten minutes.
- Static tokens work too.
- Revocation sets an irreversible storage fence. A later compare-and-swap cannot reactivate it.
- Errors never include provider bodies, caller inputs or causes.

The storage port needs linearizable reads, atomic durable compare-and-swap and the irreversible
fence; an adapter never deletes a tombstone or reactivates a reference. Keep older key versions
until their rows are retired or re-encrypted. Never compose a memory store in production, or put
plaintext in events, run evidence, logs, traces, prompts, R2 keys or Durable Object names.

## PostgreSQL secret provider

`packages/persistence/src/postgres-mcp-secrets.ts` implements the storage port in its own schema.
Only `clockgrove_mcp_secrets` can reach it. This role permits login only on fixture staging. Forced RLS
binds each operation to tenant, world, timeline, installation and installing owner. SQL guards block
clearing a fence, changing scope, deleting tombstones and reusing a revision. The adapter sees only
sealed envelopes and opaque references and writes nothing to the Journal.

The provider holds one pinned session and an exclusive scope lock; opening it fences every
reference in that scope, so operators reconnect credentials after a restart. Never open one per
request. A competing provider fails while the lock is held; a connection error makes it unusable. Role
provisioning is in the [database runbook](../runbooks/database.md#mcp-secret-provider-prerequisite).

## Canonical installation governance

`PostgreSqlMcpInstallations` (`packages/persistence/src/postgres-mcp-installations.ts`, schema in
`db/schema/12_mcp.sql`) records an admitted discovery snapshot with scope, installing operator,
endpoint, server identity, protocol and schema hashes. It accepts no credential and makes no remote
call.

Only `runtime:mcp-install` (world owners' by default) may install, review, enable, bind, refresh or
revoke; actors, models and `runtime:world-operate` cannot. Authority is checked from canonical
membership inside the transaction.

An operator reviews an exact tool schema hash and assigns one effect class: `read`, `world-write`,
`external-write`, `destructive`, `network` or `cost`. Resources and prompts stay disabled. Refresh
compares the new snapshot with the pins:

- unchanged tools keep their reviews;
- changed or removed tools lose enablement and are listed in `drifted` until re-reviewed;
- a protocol change requires review of every tool.

Revocation is terminal. Each change writes an attributed Journal event in its transaction, storing
`operationJson` text so schema numbers survive the Journal's integer-only encoding.

## Authorized discovery composition

`McpInstallationService` (`packages/application/src/mcp-installation-service.ts`) checks
`runtime:mcp-install` before any DNS or HTTP, then runs discovery through `SafeMcpHttpClient`. The
caller supplies an installation ID and endpoint, never a snapshot. Authority is checked again in the
Journal transaction, so a grant revoked during discovery cannot commit. No transaction spans a
remote request.

Refresh reads endpoint and space from canonical storage and refuses inactive installations. A failed
discovery or rejected commit disables the whole installation and clears its reviews, under its own
command ID. If that disable is uncertain, it returns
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

`McpCredentialInstallation` owns one attempt and provider. It verifies installation authority
and fixes operator and scope before opening the provider for OAuth begin/callback, refresh
and discovery. Only `McpCredentialVault.use` supplies discovery’s bearer. OAuth metadata
endpoints never receive it. Raw and decoded credential echoes are refused.

- Installation requires credential connection and safe discovery before commit.
- Installation, OAuth refresh or discovery refresh failure disables installation and closes the provider.
- Canonical revocation precedes remote OAuth revocation.
- Cleanup accepts disabled or revoked installations.
- Known network-policy refusals (private target, unsafe redirect, DNS change) retain their codes.
  Other failures return generic credential-unavailable errors without remote text.

## Local runtime composition

`McpRuntimeOperator` retains provider ownership across authenticated OAuth begin/callback, refresh
and revoke requests. It checks installation authority before outbound work and Journal commits.
Browsers receive fixed refusal codes, discovery data and policy state, never credential references.

`pnpm dev:world` (`apps/runtime/local/world-entry.ts`) uses a per-run keyring, `clockgrove_mcp_secrets`
and a fixture-only network port (`apps/runtime/local/mcp-fixture.ts`, in-process reserved `.test`
origin). Its `researchConfiguration` routes actors' bound tools through the external-effects queue
([local world scenarios](../runbooks/runtime.md#local-world-scenarios)).

`composeMcpOperator` requires direct secret database access, a dedicated keyring and network/OAuth
configuration. Workers route operator requests via `MCP_OPERATOR_DO` to one `McpOperatorDO` holding
sockets across callbacks and refreshes. It writes no Durable Object storage. Its name excludes credentials, endpoints and
installations. Provider closure disables credential installations. Pools never recreate lost owners.
`RuntimeComposition.mcpConfiguration` wires owner lifetime and actor revision notification.

`actor_mcp_admission` checks live participation and session-space membership, returning a
tenant/world/timeline registry across spaces without endpoints, owners or secrets. Actor owners
reload admission before claim, model context and proposal so revocation survives missed notifications.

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

`PostgreSqlEffects` (`packages/persistence/src/postgres-effects.ts`, ledger-write authority) runs
the attempt lifecycle. Claiming locks the full effect identity; only the transaction moving an intent
from pending to started gets the attempt, and duplicates read state. An attempt stays started until
an outcome settles it and its intent together; recovery settles a started intent from its terminal
attempt. Known and unknown cost are counted apart.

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

`PostgreSqlEffects.reserve` atomically writes admitted intents and `external-effects` outbox rows.
Each executable call needs its own conversation event in scope, supplying the partition
(one dispatch per event). Blocked, simulated and refused intents record a reason without dispatch.

Identical retries return recorded effects. Changed hashes, identities, attribution, reservations
or dispatches fail closed. Missing or inconsistent dispatches stay unrepaired to avoid requeuing old work.

### Queue execution boundary

`apps/runtime/src/external-effects.ts` consumes `external-effects` with `TypedQueueConsumer`. The
payload carries identity only; the consumer checks it against canonical event and intent metadata.
Scope, source event, correlation, partition and privacy must agree. The argument hash is
rechecked: lowercase SHA-256 of UTF-8 JSON with recursively sorted keys. Non-JSON values are refused.

The consumer claims the attempt before calling the adapter; only the winner executes. A terminal
duplicate reconciles without a call; a started one fails visibly. Results are encrypted artifacts
before success is recorded; failures record fixed codes. A storage failure retries recovery, never
the call. Dead-letter and exhausted-publication diagnostics settle unsent effects and resume turns.

### Canonical read admission

`PostgreSqlMcpReadAdmission` (`packages/persistence/src/postgres-mcp-read-admission.ts`) reloads the
installation and exact reviewed read pin, resolves bindings through the capability registry, and
normalizes arguments through the pin's schema. A member turn also needs the exact versioned MCP
capability in its current membership grants; a binding cannot supply it. A proactive turn uses the
installing owner's current authority.

Capacity belongs to the turn across retries and run segments. One transaction reserves call, time,
output and cost with the intent and outbox; identical retries reserve nothing more. A conflicting
retry writes an immutable refusal receipt (`arguments_changed` or `retry_conflict`) without its
arguments. Reservations stay when actual cost is unknown, and are not price observations.

`MCP_READ_TURN_DEFAULTS` (`packages/persistence/src/postgres-mcp-admission.ts`):

| Bound | Default |
| --- | --- |
| Tool calls | 3 |
| Model steps | 4 |
| Cost | 250,000 microusd |
| Time | 135 s (45 s a call: three 15-second requests) |
| Output | 192 KiB (64 KiB a call) |

Less remaining capacity refuses a new call. Global, world and installation kill switches are checked
at reservation and before execution; a revocation or switch refuses the next admission, never a
call already sent. Switches need a privileged operator connection, with no actor capability or
HTTP endpoint.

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

Only one attempt sends; redelivery reads the stored result. The executor heartbeats every 15
seconds. An attempt whose last heartbeat (or start) is over 60 seconds old is lost: reconciliation
uses a sealed result or records uncertainty, rechecking the lease under the intent lock so a
concurrent heartbeat keeps it started. A late completion cannot overwrite a terminal disposition. A
completed call wakes the same turn through `tool_completed`.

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

Identical submissions return the record; changes conflict. Intent and attempt stay uncertain with
unknown cost; nothing is enqueued or retried. Proofs:
`apps/runtime/test/effect-resolutions.postgres.test.ts` and `tests/database/effect-resolutions.sql`.

## Governed writes and human controls

| Effect class | Approval |
| --- | --- |
| `read` | None |
| `network` | Per the binding's approval policy |
| `external-write`, `destructive`, `cost` | Always |

Approval never creates a missing grant; there are no standing approvals, and changed arguments need
a new one. Membership, pin, binding, kill switch, budget and live timeline are rechecked at
reservation and dispatch; repeated clicks authorize nothing more.

With the trusted host hook, the actor checkpoints a call in `approval_waiting` with its encrypted
proposal and identity. Recovery reads approval state; no model authorizes the call. Denied, expired
and revoked approvals become recorded tool refusals; a missing approval dependency fails closed.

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

`RemoteHttpMcpWriteAdapter` shares the read adapter's credential handling and bounds and sends one
`tools/call`, never retried. A failure before sending is `failed`; a missing, malformed, rejected or
unpersisted reply after a possible send is `uncertain`. Redelivery, preview and replay never resend.
Credential canaries are screened before a result is stored or shown to a model.

Retry of an uncertain write is a new call with fresh approval and admission; the old record stays.
The binding's `idempotency` decides whether retry is allowed:

| Value | Meaning |
| --- | --- |
| `none` (default) | Never retry an uncertain write. |
| `application` | The same normalized arguments are safe to repeat. |
| `provider` | The provider honors a stable `Idempotency-Key` header on `tools/call` (a provider contract, not MCP). |

Models and tool results cannot set this or decide approval or resolution. The conversation shows
pending approvals with their preview and the session's unresolved uncertainty, even if the model
fails; the operator view shows routed approvals and uncertainty. The actor's reply cites its tool
call, uncertain or not.

[word-budget]: # (4785)
