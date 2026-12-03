# Local runtime composition

`apps/runtime` is the Wave 0 local runtime composition surface. It exercises a Worker-style request,
the `WorldDO`, `SpaceDO`, and `ActorAgentDO` ownership shells, and the accepted PostgreSQL journal.
Tests include portable local/emulated bindings and a genuine pinned Workers journey through
the production default Worker/authentication composition and native Durable Object adapters over
an isolated PostgreSQL 18.6 database. This is not a cloud deployment or qualification on the validation deployment.

## First-party MCP client readiness

There is currently no deployed first-party MCP endpoint to configure in a client.
Issue 167 parts 1–4 supply an internal read adapter and stateless transport over
the authenticated runtime APIs. The transport declares `world_directory`,
`world_status`, `entity_inspect`, `command_receipt`, `run_receipt`, `run_search`, `world_journal` and `event_why`;
it does not issue credentials or add a public runtime route. Each protocol request
supplies a bearer credential and authenticates through the ordinary directory use case;
tool reads apply their existing application authorization. Request bodies are bounded
at 128 KiB and tool arguments at 64 KiB. Responses are finite JSON under the current
SDK stateless protocol (`2026-07-28`); a 2025-era (`2025-11-25`) handshake is served
statelessly through the SDK's legacy lane, with the same authentication, grants and tool
envelopes and no session id.

The internal catalog also includes `runtime_state` (`runtime:world-inspect` with the existing privacy-ceiling
redaction and RLS) and `runtime_action` (`runtime:world-operate` under the existing
operator rules). These use the ordinary runtime-state and actions APIs, including
their scoped audit and limits. `runtime_action` accepts `repair-publication` or
`replay-message` with a dispatch message ID. `changeset_prepare` and `changeset_apply`
accept only the strict versioned scope and always refuse with
`changesets_unavailable_until_wave_7`, without dispatching a mutation.

The internal admitted entry point (`apps/runtime/src/world-mcp-admission.ts`) adds
fresh principal authentication and a durable PostgreSQL reservation before transport
dispatch. Its engineering policy permits 60 exchanges and 240 work units per principal
per fixed UTC minute: one unit plus one per started 4 KiB of request body. All credentials,
worlds and connections for that principal share counters. Refused or failed exchanges
keep their reservation, and storage failure refuses execution. The count and initial unit
reserve before reading the body; body units reserve before parsing/dispatch, with maximum
body cost charged on oversized or invalid reads. Each phase uses its current database
minute, so a body crossing a window boundary charges the later window. This bounds request and
input work; it does not measure currency or reserve model spend. No current tool invokes
a model. Future public composition must select this admitted entry point and add monetary
admission for any billable operation; the original internal handler remains compatible.

The native proof uses a real MCP SDK client with an in-process Streamable HTTP fetch
bridge, the fixture runtime and PostgreSQL. Run it from the repository root with:

```bash
pnpm exec vitest run --config apps/runtime/vitest.runtime.config.ts apps/runtime/test/world-mcp-server.postgres.test.ts apps/runtime/test/world-mcp-operations.postgres.test.ts apps/runtime/test/world-mcp-admission.postgres.test.ts
```

This is an internal integration proof, not a client connection setup procedure. The
[first-party readiness contract](../protocols/mcp.md#first-party-server-readiness)
tracks the remaining OAuth and web-issued/revocable member-token setup, principal-wide
monetary-cost limits for billable operations, authenticated public composition and attack proof, full discovery,
attributed ordinary command submission and final discovery/authorization coverage. Both credential modes remain
required; a working client connection procedure accompanies that delivery. Talk remains
on the channel-neutral session path. Remote MCP installation described elsewhere in
this runbook connects Clockgrove to another server and is a separate path.

## Trusted token issuers

The engine authenticates; it does not sign anyone up or in (issue 669). A game's own app (a wrapper page, a website, a launcher) signs players in with whatever provider it chooses and hands the client a short-lived token. The client passes the token on; the runtime checks it, maps (issuer, subject) to its principal and applies its own authorization.

**Configure issuers.** A world's deployment settings name every issuer it trusts in `TRUSTED_ISSUERS`, a JSON list; hosted environments declare it as `authentication.trustedIssuers` in `infra/environments/<environment>.json`, which deploy writes to the Worker:

```json
[
  { "kind": "oidc", "issuer": "https://login.example-game.com", "audience": "my-world" },
  { "kind": "shared-key", "issuer": "https://api.example-game.com", "audience": "my-world" }
]
```

- `oidc`: an OpenID Connect issuer (https). The runtime reads `jwks_uri` from `<issuer>/.well-known/openid-configuration` and verifies RS256, PS256, ES256 or EdDSA signatures with the published keys. A token signed with a key the runtime has not seen refetches the key set (at most once per 30 s), so key rotation needs no redeploy. Discovery and the key set are fetched once per Worker isolate, each fetch is aborted after 5 s, a discovery document above 64 KiB is refused, and a failed discovery is retried at most once per 30 s. While the issuer cannot be reached its tokens are refused as `issuer-unavailable`, which a client retries rather than minting a new token.
- `shared-key`: a game's own backend minting short-lived HS256 world tokens. The key is in the optional secret `TRUSTED_ISSUER_KEYS`, a JSON object mapping the issuer to its base64url key of at least 32 bytes. A deploy stops when a `shared-key` issuer in the environment's `authentication.trustedIssuers` has no key there.
- `test`: the built-in test issuer, with its public keys inline. Honoured only when `PROVIDER_ENVIRONMENT` is `local` or `ci`.

With no issuer configured, or any entry invalid, the world trusts nobody and refuses every request.

**What a token must carry.** `iss` naming a configured issuer, `aud` equal to its `audience`, `sub`, and `exp` in the future (no clock tolerance). The token must be signed; `alg: none` is refused. At most 8 KiB.

**Who the token is.** The pair (issuer, subject) is looked up in Management's identity links (`clockgrove_management.identity_links`). An unlinked pair is refused; a linked one resolves to the principal, whose world membership, persona, roles and grants come from the engine's own records, never from the token.

**Link a further identity.** A game that changes or adds a provider keeps its people by linking the new (issuer, subject) to the existing principal: `POST /v1/identity-links` with `Authorization: Bearer <a token of the identity already linked>` and the body `{ "tenantId", "worldId", "timelineId", "spaceId", "token": "<a token of the new identity>" }`. Linking is the game's authority, not every player's: the bearer's membership of the named world must hold the `runtime:identity-link` grant, which no role (owners included) holds by default, so a game gives it only to the memberships that may link, and the new identity always joins the bearer's own principal (no body field names another, and a game's service credential is not a way to link a player); without it the route answers 403 `{ "error": "authorization_refused" }`, and a banned membership 401 `membership-banned`. Both tokens must come from trusted issuers and pass every check above; the second needs no link yet. The runtime links the second token's (issuer, subject) to the first's principal, records who linked it (the bearer's issuer and subject, `linked_by_issuer` and `linked_by_subject`) and when (`linked_at`), and answers 201 `{ "linked": true }`; a pair already linked, to anyone and even if revoked, answers 409 `{ "error": "identity_already_linked" }`, and a refused second token 401 `{ "error": "link_token_refused", "reason": ... }`. Nothing re-points an existing link; revoking one sets its `revoked_at`, as for any identity link.

**Service callers.** A game's backend calls the engine with its own service credential, never a player's token. It is a token from an issuer the world's settings mark `"callerKind": "service"` (default `"person"`), so the kind is the deployment's decision and no token claim can change it:

```json
{ "kind": "shared-key", "issuer": "https://backend.example-game.com", "audience": "my-world", "callerKind": "service" }
```

Every token that issuer vouches for authenticates a Caller of kind `service`, and a person issuer's token is never a service. A game that mints both its players' tokens and its own with its backend names two issuers, each with its own key. A service is identified like a person: its (issuer, subject) is linked to its own principal, and its world membership's grants say what it may do; its authority decisions record `callerKind: "service"`. Safety rules read the same engine facts for a service as for a person. A service cannot link identities: `POST /v1/identity-links` answers 403 `{ "error": "authorization_refused" }` to a service bearer, and 403 `{ "error": "identity_link_service_token" }` when the token to link comes from a service issuer.

**Tokens are never kept.** The runtime stores, journals and logs no token and no connection ticket: the journal, the authority decisions and identity links hold ids, issuers, subjects and times only, and request logs hold ids and outcomes. `apps/runtime/test/token-secrecy.postgres.test.ts` searches every table of the database and every console line of a run for its tokens and ticket.

**Roles.** A Caller is a world's `owner` when its membership holds `owner` (the world's owner list) or when its token's `role` fact, mapped from the issuer's `claims.role`, is `owner`; it is a `player` when that fact is `player`. The owner list wins over a `player` claim, an actor membership takes no role from a claim, and any other value is ignored. A claim names a role only: grants stay the membership's, and a feature the database also guards on a stored `owner` role (purchases, usage webhooks, MCP installations) still needs `owner` in the membership.

**Bans.** A ban is world state: a membership whose `banned_at` is set (a ban is also a revocation, enforced by the `world_memberships_ban_revokes` CHECK). The world reader still returns a banned row, but as a ban alone, with no roles, grants, persona or ceiling, so every caller that resolves world authority (requests, the ticket exchange, the join, each scene delivery, tool completions and research resumes) must rule the ban out before it can read a grant. A banned membership is refused whatever token arrives, from any linked identity and whatever its claims, with 401 `{ "error": "authentication_refused", "reason": "membership-banned" }` on every request and ticket exchange; a scene stream opened before the ban is closed with `disconnect/unauthorized` at its next delivery. The SDK treats `membership-banned` as final. Tokens are short-lived and the engine holds no session, so a ban or a sign-out takes effect without one.

**The Caller.** Past the edge nothing sees the token. Authorization, commands and the attribution envelope receive an engine-owned Caller (`Caller` in `@clockgrove/contracts`, which `ExecutionContext` extends): the principal, external identity, workspace and world membership, persona, roles, grants and privacy ceiling; the verified engine facts; how and when it was authenticated (`{ "method": "issuer-token", "issuer", "authenticatedAt", "expiresAt" }`, or `{ "method": "system" }` for work the engine starts itself); and its kind, `person`, `service` or `system`. Each authority decision made for a Caller records its kind and authentication, never its facts or its token: the persistence authority built from a request's context carries them (world commands, owner no-ops, MCP installations and bindings, ingestion, timeline forks). Work the engine starts itself records kind `system` with `{ "method": "system" }` (a world's reaction sweep), and a decision made where no Caller is reachable (provisioning, a research resume) records neither. A scene connection carries the joining Caller's kind and authentication, signed into the join and kept with the socket, so its reads act for that Caller, not as engine work; a tool completion arriving from the queue after the request ended acts as `system` for the same principal.

**Claim mapping.** A trusted issuer's entry may map provider claims to engine facts with `claims`, from the engine fact to the claim's name in that issuer's tokens:

```json
{
  "kind": "oidc",
  "issuer": "https://login.example-game.com",
  "audience": "my-world",
  "claims": { "ageVerified": "age_verified", "region": "country", "role": "game_role" }
}
```

The engine facts are `ageVerified` (a boolean claim), `region` and `role` (non-empty string claims). A fact is verified only when the mapped claim is present with that type; otherwise the Caller lacks it. Safety rules and every other engine rule read only these facts, never a provider's claim names, so changing provider changes only the mapping.

**Safety rules require claims.** A world enables safety rules in `SAFETY_RULES`, a JSON list of rule names; hosted environments declare it as `authentication.safetyRules`, which deploy writes to the Worker, and `pnpm dev:world` takes `--safety-rule <name>`, once per rule. A request a rule covers is refused unless its Caller carries every fact the rule needs, with 403 `{ "error": "safety_claim_missing", "rule": <rule>, "claim": <fact> }`. An unknown or repeated rule name, or a setting that is not a JSON list, refuses every request a rule could cover with 503 `{ "error": "safety_rules_invalid" }`, since the world asked for a rule it cannot apply. The rules and the claims each needs:

| Rule | Covers | Needs |
| --- | --- | --- |
| `adults-only-free-text-chat` | free text a player sends: Say (`/v1/runtime/say`), Talk (`/v1/runtime/talk`) and opening a chat (`/v1/runtime/conversations/create`). A player without the claim keeps their own sessions: list, read, title, archive, delete, turn status and cancel, and offers send no free text and stay open. The interaction card's Talk is disabled (`conversation_not_permitted`) for that player. | `ageVerified` true |

Later safety work (#268, #269, #272) adds its rules to this table with the facts they need; a rule never reads a provider claim directly.

**Pass a token.** HTTP requests send `Authorization: Bearer <token>`. Browsers cannot set headers on a WebSocket, so for the scene stream (`GET /v1/projection`) a client first sends its token to `POST /v1/connection-tickets` with the scope (`tenantId`, `worldId`, `timelineId`, `spaceId`) as the body. Under `runtime:world-observe` in that scope it answers 200 `{ "ticket", "expiresAt", "expiresInMs", "authenticationExpiresInMs" }` (`cache-control: no-store`): a ticket for that scope alone, lasting 30 s and never past the token's expiry, and how long the token's authentication had left. The client opens the stream with the subprotocols `clockgrove.scene.v1` and `clockgrove.ticket.<ticket>`. Native clients use the same path. Tickets are signed, not stored. An open stream lives no longer than the token it was opened with: once that token has expired, the stream's next delivery is replaced by `disconnect/authentication_expired` (close 1008). The SDK reconnects with a fresh token 5 s before then, and at once on that disconnect.

**Client origins.** A browser client may be served from any origin the deployment names in `CLIENT_ORIGINS`, a JSON list of exact origins (`https://play.game.example`); hosted environments declare it as `authentication.clientOrigins` (each an https origin, or http on localhost), which deploy writes to the Worker; a local world started by `pnpm dev:world` takes them as `--client-origin <origin>`, once per origin. The runtime answers those origins' CORS preflights (methods `GET, POST, OPTIONS`; headers `authorization, content-type, x-correlation-id` and MCP's `mcp-protocol-version`, `mcp-session-id` and `last-event-id`; cached 600 s) and lets their pages read its answers. It never allows credentials: tokens travel in headers, and no route a configured origin may call reads a cookie. A request with no Origin (a native client such as a Godot game) or from another origin is answered on its token alone, without CORS headers. The world MCP endpoint admits a browser only from its own origin or a configured one, as MCP's Origin check requires.

**Refusals.** A refused token answers 401 `{ "error": "authentication_refused", "reason": ... }` with one of `malformed-token`, `unsigned-token`, `unknown-issuer`, `invalid-signature`, `wrong-audience`, `token-expired`, `token-not-yet-valid`, `unmapped-identity`, `issuer-unavailable` or `membership-banned`; the scene stream refuses a missing, foreign-scope or invalid ticket as `invalid-ticket`, a lapsed one as `ticket-expired`, and one whose identity link was revoked after it was issued as `unmapped-identity`. The token and the ticket are never logged, stored or echoed.

**Local worlds and tests.** `pnpm dev:world` and the engine's tests use the built-in test issuer (`apps/runtime/local/test-issuer.ts`); the ready line's owner and player credentials are tokens it minted, lasting the session.

## Placement and authority

### Authenticated world commands

`POST /v1/runtime/commands` accepts a strict version-1 envelope containing the four `RuntimeScope`
IDs, decimal-string routing and authority epochs, and `command: encodeCanonicalNode(CommandEnvelope)`.
The canonical-node `WorldCommandResult` uses 200 for committed results, 409 for kernel refusals,
403 for authorization refusals and 401 for authentication refusals. Boundary failures use the stable
codes in the protocol; `durable_state_corrupt` means stored state failed verification, while
`world_command_failed` and `owner_unavailable` are server or configuration failures. See the
[cross-package protocol](../protocols/runtime-world-commands.md) for the complete boundary.

Committed world participation and `runtime:world-command` authorize physical execution. Clock
controls (`PauseWorld`, `ResumeWorld`, `SetClockPolicy`) require `runtime:world-clock` instead;
`runtime:world-command` alone cannot pause or re-speed a world. Grant `runtime:world-clock` in the
member's `clockgrove.world_memberships.grants` to allow clock control. A surface repair
(`surface.repair`) likewise requires `runtime:world-repair`, the world owner's right to clean or
repair a zone. Forking the live timeline into a branch ([timelines](../protocols/timelines.md))
requires `runtime:world-author` and a `private_cognition` ceiling; it is an explicit grant, never an
owner default, and an operator adds it to `clockgrove.world_memberships.grants` the same way. Workspace
administration, `runtime:no-op` and caller authority fields cannot substitute. Authenticated tenant
members receive `409 world_not_ready` before readiness without projection or execution. Unauthenticated
callers and principals outside the tenant cannot discover readiness or world data through this endpoint.

WorldDO resolves canonical placement to the single partition SpaceDO; opaque owner route names
survive runtime replacement. A successful response follows PostgreSQL commit of the receipt,
authority decision, events, partition state and schedules. Each persistence invocation owns one
runtime connection for its reads and journal work, with unconditional transaction/connection cleanup.
Both supplied epochs fence undecided commands transactionally against the shared durable epoch.
Exact decided retries retain stored-outcome semantics after epoch changes. Preserve accepted
bytes and authenticated metadata; changing bytes under an existing command ID refuses.

`complete: false` preserves the existing bounded application continuation semantics. Only trusted
owner work resumes the stored continuation through the same physical owner; public commands cannot
choose trusted chunk IDs. Restart or native local-storage loss hydrates state, schedules and named
random state from PostgreSQL, which supersedes local projection disagreement. Corrupt durable state
fails closed as a server integrity failure.

The finite native world-owner tests provide local safety evidence using the production Worker,
native adapters, immutable installed behavior and real disposable PostgreSQL. Their reusable harness
supports authenticated submission, trusted continuation, runtime replacement and durable comparison.
Hosted qualification and the remaining Wave 3 exit evidence stay pending.

### Physical owner mailbox

SpaceDO admits all its partition work (client commands, continuation resume, inspection, alarms,
alarm reconciliation and catch-up steps) through one FIFO mailbox (`apps/runtime/src/mailbox.ts`,
Wave 3 plan §8). Route and authorization checks run before enqueue, so a refused request never
occupies it. Every entry carries its kind, enqueue order, enqueue time, deadline and start time.
What else it carries depends on its kind:

- a client command: its scope, command ID, request ID and correlation ID (the trusted trace
  context) and route epoch;
- continuation resume and inspection: their scope, request ID and correlation ID. They carry no
  command, and the owner holds no route epoch for them without another read;
- a catch-up step: its Workflow's `applicationRunId` as the request ID;
- an alarm or alarm reconciliation: its kind only. One runs at a time and reads its scope inside
  the entry.

Mailbox order is admission order only; PostgreSQL assigns canonical order at commit.

- **Depth:** a client request that would exceed `maxDepth` entries (active included) is refused
  before enqueue with 503 `owner_mailbox_full`.
- **Deadline:** a client request must start and answer within `requestDeadlineMs` of enqueue. One
  still waiting then is dropped with 503 `owner_mailbox_expired`: no kernel call, no journal write.
  One already running is answered 503 `owner_mailbox_timeout` but keeps its place and runs on, so it
  may commit and later entries still wait for it; the exact retry returns the stored receipt. If it
  then fails, no caller sees the failure, so the owner logs it as `world_owner_failed` with the
  entry's IDs.
- **Cancellation:** in Wave 3 cancellation means the deadline drop of a waiting entry. A started
  entry always runs to its journal outcome, and a caller that disconnects does not stop its entry.
  A dropped, failed or timed-out entry releases the lane to the next entry; none strands its
  successors.
- **Clock work** (alarm, alarm reconciliation, catch-up) is admitted at any depth and has no
  deadline: one native alarm and one Workflow step at a time bound it, each with its provider's
  retry, and refusing it would stall the clock. It counts toward depth.
- **Retry hint:** every mailbox answer carries `Retry-After` and `retryAfterSeconds`.
- **Runtime state:** the owner keeps depth, oldest-entry age, the active entry and admission state
  (`open` or `full`) in memory (`mailboxState()`), for tests and the runtime inspector. It is never
  persisted and never canonical (plan §7.2); a replaced owner starts empty. Each settled entry's
  wait and service time are the `mailbox_wait_ms` and `mailbox_service_ms` [metrics](#metrics).

The bounds are `SPACE_MAILBOX_BOUNDS`. Each default is a decision; the
[load curves](#runtime-budgets-and-load-curves) measure where each trips, and the defaults stand on
that evidence.

| Bound | Default | Source |
| --- | --- | --- |
| `requestDeadlineMs` | 30000 | Decision: the same 30 s as one kernel call's idle bound (`WORLD_COMMAND_TIMEOUTS.idleInTransactionTimeoutMs`, the Workers default CPU limit of one invocation). That bound covers one kernel call, not a whole entry: queue wait, statements (10 s each), lock waits (3 s each) and inline overdue steps add to it, so a slow but healthy command can outlast 30 s. It is then answered `owner_mailbox_timeout` and runs on, and its caller loses only a retry. Measured: not reached; a full mailbox's oldest entry waited 1.4 to 1.7 s |
| `maxDepth` | 32 | Decision: a client command runs at most 8 overdue steps inline (`OVERDUE_DEADLINE_LIMIT`, 280 to 419 ms measured), and its catch-up ends within the 1,000 ms latency budget (`CATCH_UP_BUDGET_MS`) plus one step, since the first step always runs and a step may be slower than those before it. Steps commit, so later entries find less overdue work, but where one step takes 1 s, 32 entries can spend 32 s and the later ones are answered `owner_mailbox_timeout` while their steps still advance the world. Measured: a burst of 32 concurrent clients fills it unrefused; 48, the next level, is the first refused |
| `retryAfterSeconds` | 1 | Decision: the hint `world_catching_up` already gives. Measured: a full mailbox frees about 24 entries a second (41 to 43 ms per command, p50) |

### Causal-chain inspector

`POST /v1/runtime/causal-chain` takes `{ schemaVersion: 1, tenantId, worldId, timelineId, spaceId }`
plus exactly one entry and returns the application inspector's view of that entry as a canonical node
(see the [journal runbook](journal-replay.md#causal-inspector)):

- `commandId` returns `CausalCommandView` (`inspectCommand`).
- `eventId` returns `CausalEventView` (`inspectEvent`, issue 819): the event, its command, the parent and
  child events, and the affected projection.
- `scheduleId` with `idempotencyKey` returns `CausalScheduleView` (`inspectSchedule`, issue 819): the
  trigger and deadline, then the command that consumed the row, with its events.

Each view labels its parts with evidence classes. It needs committed world
participation in that exact scope and its own grant, `runtime:world-inspect`; `runtime:world-command`
and `runtime:world-clock` do not imply it. `runtime:world-observe` does not authorize this operator
view or the runtime-state inspector below; decoded authenticated denials retain the same audit rules.
The view also needs an `operator_evidence` privacy ceiling, and the caller's ceiling redacts it as
in the application call. `PostgreSqlCausalInspector` checks the grant and ceiling itself, whatever
its caller checked, and audits a refusal before throwing it: an inspect-grant caller without
`operator_evidence` receives 403 `authorization_refused` and a `deny`/`authority-mismatch` row.
Projection replay
(`verifyProjection`) is not offered over HTTP.

Public `/v1/runtime/scene`, `/v1/runtime/entity`, `/v1/runtime/why`, `/v1/runtime/flashback`, `/v1/runtime/flashback/marks`, `/v1/runtime/viewed-space` reads and the `/v1/projection`
scene connection require the independent scoped `runtime:world-observe` grant, current membership
and a `public_scene` privacy allowance. These reads do not change canonical world state.
`runtime:world-inspect` does not imply observation (2026-10-30): inspect-only callers
receive 403 `authorization_refused` from those public reads and scene admission. Operators need
both grants to observe and inspect. Public Why retains its closed vocabulary, linked-command
authorization, audit, rate-limit and failure semantics without exposing `CausalCommandView` or
inspector audit internals. See [living-yard observation](../protocols/living-yard-observation.md).
`/v1/runtime/viewed-space` answers a `ChangeViewedSpace` with a follow disposition and never
commits a command; see [viewed spaces](../protocols/realtime-projection.md#viewed-spaces-and-follow-decisions).
`/v1/runtime/influence` submits an interaction card's typed Influence intent as a server-built
`resource.offer` world command under `runtime:world-command`. The closed-world kernel refuses
that unbacked creation; callers must use a finite donor transfer to add inventory. `/v1/runtime/conversations/*` and
`/v1/runtime/talk` serve private conversation sessions under observation, the `conversation`
category and a resolved persona, and they need the `ARTIFACT_KEYRING` secret, without which they
answer `503 conversation_unavailable`. A Talk turn's actor may propose only the world commands its world's pack declares in a `clockgrove.actor-command-policy`, one a turn (the declaration's `callsPerTurn` must be 1, since a turn carries one command), with a payload of one to four identifier fields and one unit, and none when the pack declares none ([capabilities](../protocols/capabilities.md#grants-budgets-and-revocation)). Changing the declaration is a pack change under a new pack version, installed with the pack; a world keeps the artifact it was born with, so a world born on `clockgrove.fixture-hall@1.3.0` holds no declaration and its actors propose nothing, while one born on `1.4.0` may propose `resource.offer`. `/v1/runtime/say` is public scripted speech that stores
nothing. Talk turns, `/v1/runtime/turns/status` and `/v1/runtime/turns/cancel` run in the session
actor's `ActorAgentDO`; see [recoverable turn fibers](../protocols/conversation-fibers.md),
[private conversations](../protocols/conversations.md) and
[interaction cards](../protocols/realtime-projection.md#interaction-cards).
`/v1/runtime/runs/inspect` and `/v1/runtime/runs/search` walk and search the run and step evidence
of those attempts under `runtime:world-inspect` and an `operator_evidence` ceiling, audited with
subject `agent-runs`. Payload text needs the `conversation` category too. See
[run and step evidence](../protocols/runs.md).
`/v1/runtime/context/inspect` answers a turn's context manifest under the same grant and ceiling,
audited with subject `context-manifest`. `/v1/runtime/actor-documents/read` (under
`runtime:world-inspect` and `private_cognition`) and `/v1/runtime/actor-documents/change` (under
`runtime:actor-govern` and `private_cognition`) read and govern an actor's documents, audited with
subject `actor-documents`. `/v1/runtime/decision-cognition` (under `runtime:world-inspect`; its
content only under `private_cognition`, else a `withheld` answer) follows one routine decision back
through the belief revisions it read to their episodes, perceptions and world events, audited with
subject `decision-cognition`; see
[cognitive events](../protocols/cognitive-events.md#following-a-decision-back-issue-499).
`/v1/runtime/actor-mute` (under the same governing grant and ceiling)
mutes or unmutes an actor or one conversation of it. Each change is recorded in
`actor_mute_changes` with its principal, under its own budget of 300 an hour rather than the
inspector's; a refusal is audited with subject `actor-mute`. See
[context assembly](../protocols/context-assembly.md). A caller refused
`POST /v1/runtime/ingestion/requests` or `POST /v1/runtime/ingestion/deletions` (no live
`runtime:world-ingest` membership in the requested scope) is audited with subject `ingestion`; see
[context ingestion](../protocols/context-ingestion.md).

- **Scope:** only a command of the requested world, timeline and space is found. The space is the
  one the command's events were committed in, so a command without events the caller may read
  (a rejected command, or a ceiling without `public_scene`) answers 404. The check runs in the first
  read transaction, before any event is read.
- **Codes:** 200 view, 400 `invalid_inspection_request` (also a malformed `x-correlation-id`),
  401 `authentication_refused`, 403 `authorization_refused`, 404 `command_not_found` (an unknown
  ID and another tenant's, world's, timeline's or space's command are one answer), 500
  `inspection_failed`, 503 `inspector_unavailable`. An unknown or foreign event answers 404
  `event_not_found`; a schedule row answers 404 `schedule_not_found`. A schedule entry under a
ceiling without `public_scene`, the class of schedule rows, is refused 403 `authorization_refused`
and audited `deny`, not answered as unknown. No exception names. `inspector_unavailable`
  also answers while the canonical database is unreachable (failure class `database_unavailable`):
  no view is returned and no audit row can be written, so the access is refused, not served, and
  may be retried.
- **Audit:** every authenticated, decodable request writes one immutable row to
  `clockgrove.inspector_accesses` before it answers: tenant, principal, world, timeline, space,
  command ID, time, `allow` (`served`, `not-found`, `failed`) or `deny` (the authorization reason, or
  `authority-mismatch`). An event or schedule entry is recorded with `subject` `event` or
  `scheduled-action` and its `entry_id` (migration `0033`), not a command ID. The linked reads
  inside one causal-chain traversal (an event's parent and child commands, a schedule row's trigger
  and completion) are part of that one access: one row and one rate-limit admission, whatever the
  number of links. Public Why instead reads its entry's one command under the entry's access and
  each linked command as its own access, so a Why from an event or schedule row writes as many
  rows as a Why from its command: one for the entry and one per linked command. A schedule entry whose JSON `entry_id` exceeds the
  column's 2100 octets is refused as undecodable, without a row. A denial is recorded under the requested tenant even for a non-member, if
  that tenant exists; a denial naming no stored tenant gets the same 403 and writes no row. If the
  row cannot be written, the request fails. Authentication refusals and undecodable requests,
  including a malformed `x-correlation-id` and IDs over 1024 octets, are refused without a row. The runtime role writes only through
  `clockgrove.record_inspector_access` and cannot read the table; operators read it with an
  administrative role.
- **Retention:** rows are kept for 90 days per tenant, matching the three-month retention of the
  Analytics Engine metrics. Each access retires up to 100 of its tenant's older rows in the same
  transaction (migration `0023`), so a tenant's expired rows go on its next access. Rows are never
  updated, and nothing but that function can delete them: no role holds DELETE on the table.

### World graph traversal

`POST /v1/runtime/graph/traverse` (issue 543) walks a world's graph under the same grant, rate limit
and audit (subject `world-graph`), reading under the caller's own ceiling. Its bounds are typed
refusals: 422 `graph_depth_exceeded`, `graph_node_cap_exceeded` and `graph_edge_type_unknown`, 503
`graph_deadline_exceeded`, and 404 `graph_node_not_found`. See the
[world graph protocol](../protocols/world-graph.md).

### Runtime-state inspector

`POST /v1/runtime/runtime-state` takes `{ schemaVersion: 1, tenantId, worldId, timelineId, spaceId }`
and returns, as a canonical node, what one scope's runtime is doing (Wave 3 plan §14, the fields that
exist in Wave 3; `RuntimeStateView` in `apps/runtime/src/inspector.ts`). It reuses the causal-chain
inspector above unchanged: the grant `runtime:world-inspect` in that exact scope, the per-principal
rate limit, the codes (400 `invalid_inspection_request`, 401, 403 `authorization_refused`, 429
`inspection_rate_limited`, 500 `inspection_failed`, 503 `inspector_unavailable`) and one
`clockgrove.inspector_accesses` row per authenticated, decodable request, with `subject =
'runtime-state'` and no command ID (migration `0031`). A scope with no partition answers 404
`space_not_found` (`allow`/`not-found`). The read writes nothing else.

Every value carries its evidence class from the closed set `canonical`, `derived`, `transient`,
`operational` (`INSPECTOR_EVIDENCE_CLASSES`, `packages/contracts/src/browser-protocol.ts`, re-exported by
`@clockgrove/application`; issue 819 labels the causal chain, Why, selection and client-view views with the
same set). `canonical` values are one REPEATABLE READ read of
PostgreSQL under the caller's own authority. `operational` values carry `observedAt` (epoch ms) and
`mayBeStale: true`: the owner and provider state they show can change the moment after. `authority:
"journal"` says what wins: nothing here supersedes journal inspection (the causal chain).

| Field | Class | What it shows |
| --- | --- | --- |
| `placement` | canonical | partition and space, routing epoch, the journal head, and the partition-state projection's revision and the head it covers |
| `clock` | canonical | policy version, running, speed, simulation time, admitted horizon, the clock owner generation, the next simulation deadline (earliest pending schedule) and whether a continuation is open |
| `catchUp` | canonical | the open catch-up operation: application run, step (its cursor), target wall time, owner generation and policy version; null when none |
| `worldReactions` | canonical | the scope's unconsumed `world-reactions` messages: counts by publication status and the oldest 20 (`UNCONSUMED_PAGE`, a page an operator reads at once), each with its message ID, status, attempts, `last_error_class`, times and, where the consumer recorded it, the DLQ reason (`deadLetter`: failure class and time) |
| `runtime` | operational | the serving release's `codeVersion`, the runtime local-storage schema it reads and writes (`localSchemaVersion`), `ROUTE_VERSION` and the route-name prefix (the Durable Object name version; no name, key or ID tuple) |
| `owner` | operational | the space owner incarnation's own state: its instance ID and start, how it found its local storage (`rehydrated`, `reconciled` or `unchanged`: the last restart, rehydration or reconcile cause), its hydration revision (`hydration`: the partition revision its last committed world command, resume, alarm or catch-up step returned, and when; compare it with `placement.projectionRevision`; null before its first commit), the alarm generation its storage claimed, the native alarm time and the wall time it was mapped to with why (`planned`, `recovery`), and its mailbox depth, oldest age, active entry and admission state |
| `catchUpWorkflow` | operational | the native catch-up Workflow instance of the open operation and the status the provider answered, `unavailable` if it did not; null when no operation is open |

- **Scene connections.** The owner's `connections` list exposes exactly `principalId`,
  `acknowledgedRevision` (null before any applied acknowledgement) and `connectionVersion` for
  each live native hibernatable socket. It excludes audience, scope, provider identity, session
  credentials, assertions and trusted contexts. This is operational metadata under the same
  runtime-state authorization, audit and rate limit; listing connections never enters the mailbox.
  The scene upgrade itself requires `runtime:world-observe` and `public_scene`, verifies the
  provider session on every upgrade, and shares the physical mailbox admission bound. See the
  [scene transport contract](../protocols/realtime-projection.md#authorized-scene-connection-transport).
- **Owner state without the mailbox.** The owner's part is read by `SpaceDO.runtimeState`, which reads
  only memory and local storage, claims nothing and touches no partition, so it is not a mailbox
  entry: a full or stuck mailbox stays inspectable, and the reading does not count itself.
- **Hydration revision.** Each world command hydrates its partition from PostgreSQL inside its own
  transaction, so the owner holds no cached state to fall behind. A `hydration.revision` below the
  canonical `projectionRevision` means the partition has advanced since that commit, not that a cache
  is stale. It is kept in memory only and starts null in each incarnation.
- **Redaction.** World-reactions dispatches are `public_scene`. Under a ceiling without it,
  `worldReactions` is `redacted: true` with `unconsumed: null` and no rows, so a hidden backlog never
  reads as an empty one; row-level security hides them anyway.
- **Cost.** The unconsumed list reads through the partial index `event_dispatches_unconsumed_world_reactions`,
  which holds only rows not yet consumed, so the read does not grow with the world's history.
  Each dispatch insert adds one entry to it in the command transaction, and its consumption removes it.

### Runtime operator actions

`POST /v1/runtime/actions` takes `{ schemaVersion: 1, tenantId, worldId, timelineId, spaceId,
action, messageId }`, where `action` is `repair-publication` or `replay-message` and `messageId` is a
world-reactions message's semantic ID, its dispatch ID (`<commandId>:dispatch:world-reactions`, as the
runtime-state view and the publication alert show it). Both run under their own grant,
`runtime:world-operate` (`OPERATE_GRANT`, `apps/runtime/src/inspector.ts`; 2026-10-27, issue 852).
`runtime:world-inspect` stays read-only: a caller holding only it or `runtime:world-observe` is refused both
actions with 403 `authorization_refused`. The observer/operator split reuses this grant and
defines no other operator grant.

- **Repair** (`repair-publication`) returns a `failed` publication of the scope to `pending`, due now,
  under its unchanged message ID (`repair_world_reaction_publication`, 0031). It changes only the
  dispatch row's status and lease fields (`status`, `lease_owner`, `next_attempt_at`, `settled_at`);
  `attempts` keeps counting, so the attempt fence stays monotonic and the next sweep makes one more
  publication attempt, publishing it once. A row that is not `failed`, or whose batch was already
  consumed (`consumed_at` wins), answers 409 `publication_not_failed`; correct the cause first, or a
  repaired publication fails again.
- **Replay** (`replay-message`) sends a published message through its source Queue again, under its
  original message ID. What it sends is the canonical envelope the publisher sent, rebuilt from the
  dispatch row and its source event, never caller bytes: the body the physical DLQ holds, without the
  operator fetching it. The consumer verifies it as any delivery; if the message was already
  consumed, the duplicate leaves the successful disposition unchanged. It changes no row; a message
  not yet published answers 409 `message_not_published` (repair or the sweep publishes it). Correct
  the consumer's failure first, or the replay dead-letters again.
- **Codes.** 200 `{ action, messageId, outcome }` with `repaired` or `replayed`, 400
  `invalid_runtime_action`, 401, 403 `authorization_refused`, 404 `message_not_found` (unknown, another
  scope's or tenant's, or hidden by the ceiling), 409 as above, 429 `runtime_action_rate_limited`, 500
  `runtime_action_failed`, 503 `runtime_action_unavailable` (also while PostgreSQL is unreachable).
- **Audit.** Every authenticated, decodable action writes one immutable row to
  `clockgrove.runtime_operator_actions`: tenant, principal, world, timeline, space, action,
  message ID, time, and `allow` with the outcome (`repaired`, `replayed`, `not-found`, `not-failed`,
  `not-published`, or `failed` for a server failure) or `deny` with the authorization reason. The row
  commits in the same transaction as the repair, and before the replay's send, which a failed send
  rolls back with it (then recorded as `failed`), so no action changes anything without its row.
  Denials follow the inspector audit's rules: recorded under an existing requested tenant, none for an
  invented one. The runtime role writes only through `record_runtime_operator_action` and cannot read
  the table. This audit lives in that dedicated table in the canonical database, outside the world
  journal: an action writes no event, command receipt or authority decision, so it never enters
  command history or replay, and its rows are retired after 90 days (below), unlike journal records.
- **Limits and retention.** 300 actions per principal per tenant in any trailing hour, and 90 days of
  rows per tenant, each action retiring up to 100 expired ones: the inspector audit's numbers and
  reasons (migration `0031` records the decision).

`apps/runtime/test/operator-inspector.postgres.test.ts` (`test:runtime`) proves the inspector and both
actions in the native workerd/PostgreSQL harness: it injects a failed publication (a payload over the
Queue's 128 KB message limit, so it fails permanently on its first attempt) and a poison message (a
consumption that fails as an internal defect on every delivery, so the native Queue dead-letters it
after its 31st attempt), diagnoses both through
the endpoint, repairs the publication and replays the message, and asserts the alert records, the
refusals, the redaction and every audit row.

### Timeline clock operation

Submit `PauseWorld` and `ResumeWorld` with `{ schemaVersion: 1 }`, or `SetClockPolicy` with
`{ schemaVersion: 1, simulationMillisecondsPerWallMillisecond, catchUpCapMs }`, with an optional
`forkPauseBoundMs` (an integer from 1 through 2000), through the existing
`POST /v1/runtime/commands` canonical-node `CommandEnvelope`. Speed is an integer from 1 through
1000000; the cap is a positive signed-64-bit bigint in simulation milliseconds. Successful results
return the committed `clockPolicy` in `WorldCommandResult.value`. Preserve the complete accepted
bytes for retries, including the cap's canonical bigint encoding.

Ready worlds initially remain paused, using their installed `GenesisClockPolicy` speed and an
activation cap of 86400000 simulation milliseconds. First resume anchors the current canonical
simulation time to trusted server wall time, excluding time since the pack's `wallEpoch`. Running
wall time earns simulation time at the committed speed. Pause excludes paused wall time and retains
pending work and earned backlog; already admitted physical work finishes first. Resume preserves
that backlog. A speed change first retains time earned at the old speed and anchors the new mapping
without a jump or rewind. The cap bounds newly admitted earned simulation horizon per activation;
it does not bound committed physical simulationTime delta. Unused admitted progress and unadmitted
backlog remain durable independently of physical state and revision.
Viewer presence does not change speed.

Client commands run at earned time (issue 740, Wave 3 section 10.1: canonical time moves through Journal
commands). Before a client command on a running clock the owner runs overdue due work as the alarm
would, one deadline per transaction, then runs the command at earned time in its own transaction as
a time-only move: no per-actor integration events, needs stay lazy. Environment boundaries up to
earned time are committed first as one trusted lazy advance (they are not in the alarm plan), so the
command always runs at earned time. The fast path is the owner's one clock read. A paused
clock runs the command at its current time. More than 8 steps (deadlines, chunks, boundary advances;
`OVERDUE_DEADLINE_LIMIT`), or a next step that would pass the 1,000 ms latency budget (`CATCH_UP_BUDGET_MS`:
time spent plus the slowest step so far; the first step always runs), see [Runtime budgets and load curves](#runtime-budgets-and-load-curves))
refuse with a retryable 503 `world_catching_up` (`Retry-After: 1`); the alarm and catch-up workflow
drain the backlog. No revision is rebased: state changed by catch-up gives the client the normal 409.
Inspection returns
the stored state plus a non-canonical `earned` view of the continuous values at earned time.
Headless, alarm, sleep, catch-up and restart modes share this owner path, and `autonomous-parity`
checks them against a pure reference that applies the same rule.

The application exports `TimelineClockPolicy` for runtime owners. PostgreSQL commits clock policy,
monotonic version, receipt, authority decision and `ClockPolicyChanged` together; local runtime state
is recoverable. Clock changes preserve physical state, kernel revision, schedules and named random
state. Trusted autonomous commits check the committed policy version at commit authority, so work
using a superseded policy cannot commit after the change. Trusted execution uses the ready scoped
world policy without a browser session or retained session credential, attributed to the world's
system principal `system:world:<worldId>` (`db/schema/01_tenancy.sql`), not to a
tenant member. Corrupt durable policy
fails as server integrity failure rather than malformed client input.

`ResumeWorld` is a clock control. Continuation resume runs the next bounded chunk of a previously
accepted physical command and does not enable the clock. Resume reconciles one native SpaceDO
alarm without requiring further client traffic. WorldDO routes commands to the world's single
partition SpaceDO, which alone advances physical state.

Each activation starts at most four command attempts, with no new attempt starting after 250 ms
(`OWNER_ACTIVATION_BUDGET`). Trusted advances retain `DUE_WORK_ADVANCE_BUDGET` (16 inputs, 4096
events). [Runtime budgets and load curves](#runtime-budgets-and-load-curves) gives the sources and
where each trips. New commands target
durable schedule deadlines, so cap and delivery lateness do not introduce physical boundaries.

The earliest non-null declared world-process cursor is also a durable deadline. PostgreSQL stores
`next_process_due_at` as a derived column maintained from the canonical state document by a database
trigger, so birth, committed advances and other state updates keep it current without a separate write.
Full-row inserts may include the hint; the trigger overwrites it from the document. Due-work,
clock-owner and runtime-operation reads choose the earlier process or indexed actor-schedule deadline;
actorless worlds can therefore wake, and a process can wake before the next actor decision. The
ordinary autonomous clock authority admits the advance, while the native kernel attributes each
process transfer or refusal to its declared principal. No process schedule row or new execution grant
is added; process cursors remain canonical and the deadline is rebuildable metadata.

Accepted continuations run first with their original target, attribution, random state and cursor;
completion can exceed the cap even after a reduction to 1 ms. Every chunk still checks current
policy authority and obeys activation and kernel budgets.

PostgreSQL stores admitted horizon and idempotent activation receipts. Admission cannot exceed
elapsed earned time; pause excludes paused wall time and preserves both kinds of backlog. Policy
versions and durable owner generations fence admission and physical commands. A native incarnation
claims one generation on the partition row, carrying the generation it observed before its first
attempt. A lost-response retry recovers its own claim; once a replacement claims, the superseded
incarnation is refused at any retry delay and never claims again, so it cannot overwrite the newer
owner's alarm. The claim keeps no history, and a native owner's new admission deletes every other
receipt, so both stay at one row per partition.
Native serialization and storage transactions prevent stale completion or cleanup from replacing
newer alarm intent. A recovery alarm precedes canonical
work, covering failures and interruption between commit and alarm reconciliation. Its 1 s delay is
a decision, not a platform limit: it outlasts the 250 ms alarm work budget, so a healthy call
replaces it first, and it bounds a lost reconciliation to about 1 s of stalled clock. On recovery,
rehydrate committed policy, admission, schedules and open continuation before attempting more work.
Duplicate delivery and response loss reuse committed admission and journal identities.

When work remains runnable, retain one continuation alarm; otherwise map the earliest durable
simulation deadline. Paused and exhausted owners do not poll. Ordinary `test:runtime` covers a
representative safety matrix; `test:long-run` compares every SCENARIOS variant across headless
application execution, frequent alarms, sleep, Workflow catch-up, redelivery, restart and compatible runtime
replacement, using real disposable PostgreSQL and owned process cleanup. Every mode must match the
headless run on the full state hash plus random state and schedule queue. Every mode, headless
included, must also match the independent pure-kernel due-work reference on those hashes without
revision. Reports identify each pack/scenario/run/mode and print both pairs of hashes; an
intentional mismatch must fail. Scenario command responses compare semantic outcomes and events with
the headless run, excluding incidental journal `recordedAt` timestamps. Generated revision guards
retain their live/stale meaning. The explicit command-path golden comparison stays separate.
These local compatible-redeployment checks do not establish hosted alarm delivery or limits,
hosted deployment acceptance or full Wave 3 qualification. See the [clock command
protocol](../protocols/runtime-world-commands.md#timeline-clock-controls) for payloads and retry rules.

The runtime reads wall-clock time only through `apps/runtime/src/clock.ts` (`now()`, `nowDate()`),
and passes it to the PostgreSQL activation and delivery stores it composes. Every native alarm and
Agents SDK schedule is set at `toPlatform(at)` and read back through `fromPlatform`, while the stored
alarm marks stay in runtime time. In a deployed world the clock is the platform's and both
conversions are the identity; `pnpm check` (`scripts/check-runtime-clock.mjs`) refuses a direct
`Date.now` or `new Date()` anywhere else under `apps/runtime/src`.
In the native test owner (`apps/runtime/test/world-owner/native.worker.ts`), a `setTimeout` of a
second or more follows the test's clock as well: it is due on that clock and checked every 100 ms of
real time, so `owner.clock.advance` passes a deadline such as the 30 s perception pass deadline
without a real wait, and with no advance it fires when it always did.

### Durable sleeping-world catch-up

When earned due work remains after an ordinary bounded alarm activation, SpaceDO registers a
catch-up operation and launches `WORLD_CATCH_UP_WORKFLOW` (`WorldCatchUpWorkflow`). Further client
traffic is unnecessary. The accepted operation fixes the trusted wall-time target; it drains that
accepted backlog instead of continually extending its own target as wall time passes. New earned
work remains subject to normal clock admission and alarm reconciliation.

The strict version-1 `CatchUpWorkflowEnvelope` contains only `{ version: 1, tenantId, worldId,
timelineId, spaceId, applicationRunId }`, using the existing opaque IDs. PostgreSQL binds the
application run to its accepted partition scope, clock-policy version and owner generation.
`stableWorkflowInstanceId` derives native execution identity from the application run. Compatible
replacement preserves that reference and derivation. The envelope contains neither physical state
nor caller authority or continuation state; native Workflow status cannot authorize physical work.
Each step routes to the partition's SpaceDO and rehydrates committed progress. The existing
`PostgreSqlCommandOwner`, `advanceDueWork` and `continueWorldCommand` paths remain the only physical
execution path, using the world's system principal and scoped trusted clock authority.

Each owner activation retains the ordinary four-command-attempt and 250 ms start bounds
(`OWNER_ACTIVATION_BUDGET`), and each kernel call retains `DUE_WORK_ADVANCE_BUDGET` (16 inputs, 4096
events). The cap limits newly admitted
earned horizon. It never discards backlog, truncates an accepted continuation or inserts physical
integration boundaries. Catch-up reuses the provisioning/readiness native step retry policy: five
retries with an initial 10000 ms exponential delay and ten-minute timeout per attempt. Native
redelivery, interruption after canonical commit and loss of local storage resume PostgreSQL
admission and journal identities without duplicating receipts, events or schedules.

Pause or clock-policy replacement supersedes obsolete catch-up work while retaining earned backlog.
Owner-generation fencing prevents replaced owners from admitting or committing; local intent checks
also fence late results, failures and alarm cleanup. A replacement rehydrates canonical policy,
schedules, admission and continuation before reconciling its own alarm intent.

The scheduled handler reconciles eligible accepted catch-up operations after infrastructure returns,
even after native retries exhaust. It recreates missing native execution or restarts failed or
terminated execution for the accepted application run, using canonical progress independently of
provider history. Reconciliation also compares the accepted operation's owner generation with the
current physical owner. A replacement restarts even a native execution still marked running;
claiming the new owner alone does not acknowledge a restarted step, so a lost restart response
remains recoverable. Only an actual catch-up activation rebinds the operation to the new owner.
Candidate processing isolates failures and bounds each sweep so a failing candidate
does not strand others or prevent provisioning/readiness recovery. Recovery requires no browser
request or manual Workflow restart.

Operational linkage occupies at most one row per partition, updated in place with tenant-scoped
access. Completed or superseded operations retire in place; a later accepted operation replaces the
link rather than appending per-retry history. Canonical admission, journal receipts and world state
remain the progress authority; Workflow history and Durable Object storage remain recoverable.

Representative `test:runtime` journeys use real native Workflows and disposable PostgreSQL with
bounded process cleanup. The complete autonomous `test:long-run` matrix includes
`workflow-catch-up`, preserving the independent pure-kernel comparisons, journal-revision checks,
semantic-event comparisons and deliberate mismatch detection. Native-local evidence establishes
local behavior only. Hosted delivery, deployed compatibility and full Wave 3 qualification require
separate hosted evidence.

### Native-owner scenario parity

Wave 1 scenarios run through the native owner and must end on the golden's final state hash (or the
pure run's, for a long run). Commands go to `POST /v1/runtime/commands`, continuation chunks to the
trusted owner RPC, and restart steps replace the runtime with its local storage lost. Each run starts
from a fresh copy of the provisioned database. Each run prints its coverage identity
(`pack/scenario:run`), its command, chunk, retry and restart counts, and the actual and expected
hashes.

- **Per PR:** `test:db` runs `native-parity.postgres.test.ts`. It runs one native process per pack,
  the two in parallel: `fixture/rule-chain` (the rule path, a restart step and its uninterrupted
  variant) and, in `fixture/reference`, `food-decay-and-conservation` (an exact retry) and
  `learned-snack-dish` (learned beliefs), plus a mismatched-hash control, in about 30 s.
- **Exhaustive:** `test:long-run` runs `native-parity.long-run.test.ts`. It runs every committed
  scenario and variant of both packs, plus each pack's 30-day run (the fixture pack's run is the one
  that chains continuation chunks). It takes about 75 s, with one native process per pack, in
  parallel.
- **Budget:** whoever merges checks Quality's wall time against the roughly two-minute budget. The
  tests don't measure it.

This is native-local evidence (workerd through Miniflare). Hosted qualification is a separate,
deferred step.

From [docs/clockgrove-cloudflare-implementation-plan.md](../clockgrove-cloudflare-implementation-plan.md), heading **4.3 Logical placement table**:

Logical world identity is never a synonym for a live server process. Placement is explicit:

```ts
interface RuntimePlacement {
  worldId: WorldId;
  timelineId: TimelineId;
  spaceId: SpaceId;
  runtimeCellId: RuntimeCellId;
  runtimeInstanceId: RuntimeInstanceId;
  routingEpoch: bigint;
  authorityEpoch: bigint;
  fidelity: "hot" | "warm" | "dormant";
}
```

`runtimeCellId` is an opaque, movable logical execution placement. It never embeds a quadtree/octree code in a public domain identifier. `runtimeInstanceId` identifies one disposable process/DO incarnation. `routingEpoch` invalidates stale routes, while `authorityEpoch` fences stale writers. PostgreSQL stores the canonical placement and epochs; replacement, migration, eviction, repartition, or spatial-index migration must not change durable world, timeline, space, actor, presence, or object identity.

The initial Wave 0 PostgreSQL schema stores the ready-world state, logical partition placement,
routing epoch, and authoritative stream/partition revisions. By design, the authority epoch is that
routing epoch (2026-10-27). The single durable `routing_epoch` of the partition
fences both routes and writers: the owner and the journal transaction check each supplied epoch
against it. Stale runtime incarnations are fenced by owner generation ([Timeline clock
operation](#timeline-clock-operation)). No separate authority epoch or migration is planned.
Runtime instance identity and local hydration metadata remain disposable. Initialization performs
only canonical reads. A missing ready route fails closed and never creates a world, timeline,
partition, stream, or other canonical state.

Durable Object names use a versioned, length-framed SHA-256 digest over opaque canonical IDs. Public
requests carry explicit routing and authority epochs. The Worker authenticates through the trusted
composition boundary; decoded request or Queue data never becomes trusted merely by decoding.

### Perceptions

A world whose pack installs a perception policy has each committed command's perceptions recorded by a post-commit pass, with the episodes the salient ones form (`clockgrove-salience@1`, [cognitive-events.md](../protocols/cognitive-events.md)); the pass validates each episode in its transaction, and an episode of an experience already remembered links to the first. The kernel step computes the drafts with the command; after the commit the space owner schedules the pass with `waitUntil`, never awaited by the command, and passes run one after another per owner on their own connection as the world's system principal. The pass records the drafts only when the partition's perception cursor stands just before the command's first event, and advances the cursor in the same transaction. A failed pass logs one `perception_pass_failed` record (opaque tenant, world and timeline IDs and `failureClass`, never payload text) and leaves the cursor where it was; the next pass finds the gap, replays one page of the partition from the cursor, and records what was missed; a pass that leaves the cursor short of its command's events runs again at once, page by page, until it catches up or moves nothing. A pass that has not settled in 30 s (the `waitUntil` budget the hint passes use) is abandoned and logged as failed, so it never holds back later passes. A lost pass therefore costs latency only.

### Route-name version policy

`stableRuntimeRouteName` (`apps/runtime/src/routing.ts`) names a `world`, `space` or `actor-agent`
Durable Object `v1-<kind>-<SHA-256 hex>`. The digest covers `ROUTE_VERSION`
(`clockgrove-route-v1`), the kind and the opaque IDs, each framed as `<UTF-8 byte length>:<value>`
and joined by `|`, so two different ID tuples never share a digest input. `ROUTE_VERSION` versions
the derivation: what enters the digest and how it is framed. The `v1-` prefix versions the visible
name format. Both are at version 1. Each kind's ID tuple is part of the derivation too:
`[tenantId, worldId, timelineId]` for `world`, plus `spaceId` for `space`, plus the subject ID for
`actor-agent`. The tuples are written once, in `runtimeRouteName` (same file), which maps a kind,
a `RuntimeScope` and, for `actor-agent`, a subject ID to the name. Every route call site uses it
(`owners.ts`, `worker.ts`, `cloudflare-adapters.ts` and `cloudflare-entry.ts`).

- **A change renames Durable Objects.** Changing `ROUTE_VERSION`, the `v1-` prefix or the framing
  gives every world, space and actor-agent a new name, and so a new, empty instance; changing a
  kind's tuple does so for every object of that kind. New instances rehydrate from PostgreSQL, as
  after runtime-local loss. Storage left under the old names is only rebuildable runtime state
  ([Wave 3 plan
  §7.2](../waves/clockgrove-wave-3-actor-fabric-implementation-plan.md#72-allowed-local-sqlite-state)).
  It is never canonical and is never migrated. A rename leaves the routing epoch unchanged, so the
  epoch does not fence old names.
- **Under the new code, an old-name instance refuses before it claims.** Every owner entry point
  that can claim or commit recomputes the object's own name under the deployed derivation and
  throws `RuntimeRouteKeyMismatchError` on a mismatch: SpaceDO and WorldDO commands, inspection,
  alarm reconciliation, the native alarm and catch-up, and owner initialization (which no-op
  commands use). So an old-name instance does no work, even when a native alarm it left behind
  fires.
- **Overlapping code is serialized by owner generation, not stopped.** If old and new Worker code
  run at once (a gradual deployment or a rollback), each passes its own route check, so an
  old-name and a new-name SpaceDO can both reach one partition. Each SpaceDO incarnation claims the
  partition's next owner generation before its first command, alarm or catch-up step, and every
  admission and physical commit checks it in its PostgreSQL transaction. So at most one
  incarnation of either name commits at a time. An old-name incarnation that claims later
  legitimately supersedes the new-name one and commits; only retiring the old code stops that.
  Deploy a version bump as one non-gradual deployment, and treat rolling it back as a second
  rename.
- **A running clock waits for its new-name SpaceDO.** The scheduled Worker never visits running
  partitions: it publishes world reactions and reconciles open provisioning and open catch-up. So
  after a rename a running world's clock advances again only when its new-name SpaceDO is next
  reached, by a world command through WorldDO or by an already-open catch-up. A no-op command does
  not wake the clock. The version-bump change therefore either wakes every ready partition's
  new-name SpaceDO (for example a reviewed one-off sweep that calls `reconcileAlarm` for each), or
  its PR records the maintainer's acceptance of the stall until each world's next command.
- **A version bump is a reviewed change.** It updates the literal golden route vectors in the local
  composition journey (`apps/runtime/test/runtime.postgres.test.ts`) in the same change, computed
  independently of `stableRuntimeRouteName`, and its PR states which Durable Objects are renamed.
  The vectors call `runtimeRouteName` with literal inputs for `world`, `space` and `actor-agent`,
  and `stableRuntimeRouteName` for the framing cases, against literal names. So they pin every
  kind's tuple as well as `ROUTE_VERSION`, the prefix, the framing and the digest, and a tuple
  change fails them like any other rename.

## Scheduled snapshots and verification replay

Every `infra/wrangler/*.json` declares two Cron Triggers, both every 5 minutes
(`runtimeBindingManifest.crons` in `apps/runtime/src/cloudflare-entry.ts`; `pnpm check` refuses a
manifest that differs). `*/5 * * * *` runs the world-reactions sweep and the provisioning and catch-up
reconcilers; each settles on its own, so one failing does not stop the others.
`2,7,12,17,22,27,32,37,42,47,52,57 * * * *` runs only `sweepPartitionSnapshots`, which keeps
every partition's snapshots fresh and verifies its live state by replay. It is a separate invocation
with its own limits, so a replay cut off at the CPU limit takes no recovery with it.

- **What is due.** `clockgrove.snapshot_due_partitions` lists partitions of ready
  worlds with no open continuation that have no compatible snapshot (a new world, or a world whose snapshots were written under another kernel
  registry or pack) or whose committed head is at least 2,000 events past their latest compatible
  snapshot. The head must also be past every snapshot the partition has, because a snapshot's ID and
  index slot derive from its head. 2,000 is the replay page (`REPLAY_PAGE`), so replay from the latest
  snapshot reads about one page of suffix.
- **Order and fairness.** Least recently attempted first, then most behind. The listing stamps each
  partition it returns (`partition_states.snapshot_attempted_at`) before any work starts. A partition
  that keeps failing, or whose run was cut off, therefore goes behind every due partition attempted
  less recently, so failing partitions take turns with the rest instead of every slot.
- **Bounds.** At most 4 partitions per run, one after another on one PostgreSQL connection, and none
  starts once the run is 20 s old (two thirds of the 30 s CPU limit of a Cron Trigger with an interval
  under an hour). The ones it did not start are counted `deferred` and rejoin the rotation. Each
  partition costs an exact replay of its whole journal from birth and one snapshot write, so a
  partition's verification work over its life grows with the square of its journal (about N²/4,000
  event applications for N events). A partition whose single replay exceeds the CPU limit is cut off
  on every attempt: Workers Logs shows that run's outcome as `exceededCpu` and the partition never
  regains a snapshot until the replay cost is reduced. Nothing runs inside a journal transaction, and
  nothing writes canonical state: the job appends only `snapshots` rows and snapshot artifacts, and
  updates the attempt stamp. The interval, limit and start deadline are reviewed constants beside the
  sweep, changed by a code deploy like the other cron bounds.
- **Authority.** Each partition is processed as its world's system principal
  (`system:world:<worldId>`) with a `public_scene` ceiling, the class of snapshots and
  of the events they copy. RLS governs every read and write.
- **Per partition** (`maintainPartitionSnapshot`, `packages/application/src/snapshot-maintenance.ts`):
  the committed partition is read once. An open continuation is counted `notQuiescent` before any
  replay. Otherwise `verifyPartitionReplay` in `exact` mode compares full replay from the stored
  birth, and the latest compatible snapshot below the head plus its suffix, with that read's state
  hash. Only a verified read is snapshotted, at exactly the head it verified
  (`createPartitionSnapshot`, idempotent per head); commands committed meanwhile wait for a later
  snapshot. A verified head that still embeds private cognition is
  counted `legacyHeads` and not snapshotted: a snapshot of its physical part could not replay to its
  whole-state hash, so it waits for the partition's next command. A snapshot under another
  compatibility set is passed over, never loaded or reported.
- **Verification cadence.** Verification runs before each snapshot, so once per partition per 2,000
  events, on the first run after a partition has no compatible snapshot, and again on its turns while
  it keeps failing. A partition whose head does not move and that has a snapshot at its head is not
  re-verified.
- **Result.** The snapshot trigger's handler returns `snapshots: { written, notQuiescent,
  legacyHeads, verificationFailures, partitionFailures, deferred }`.

How an operator sees a verification failure: a hash mismatch, or a typed integrity error from the
birth, an event, a snapshot or its artifact, writes one `partition_replay_verification_failed` record
(level `error`) per finding, with `tenantId`, `worldId`, `timelineId`, `partitionId`,
`failureClass: integrity`, `integrityCheck` (`full-vs-live`, `snapshot-vs-live`, `replay`,
`snapshot`, `artifact` or `journal`), `disposition: reported-not-repaired` and, for a typed error,
its class name and redacted message. Nothing is repaired and no snapshot is written; the partition
stays due and is reported again on each of its turns until an operator acts, while the other
partitions keep their turns. Filter Workers Logs on that event. Any other failure of one partition (a
database error, a missing artifact) writes `partition_snapshot_failed` (level `warn`) with the same
IDs, its failure class and `disposition: retried-by-cron`; the other partitions still run unless the
connection itself is gone.

`apps/runtime/test/runtime-snapshots.postgres.test.ts` (`test:runtime`) proves it in the native
workerd/PostgreSQL harness, firing the snapshot Cron Trigger:

- after world commands a run writes a snapshot at the live head, and a second run at that head
  writes nothing;
- a later sweep replays that snapshot plus its suffix to the live hash (`replay_events_per_second`
  points labelled `birth` and `snapshot`, counting the kernel events read from PostgreSQL);
- an index emptied as 0029 does regains a snapshot;
- a snapshot rewritten to another kernel registry hash is passed over (only a `birth` replay runs)
  and replaced once the head moves, with no failure;
- an open continuation is not listed and runs no replay;
- four partitions that fail on every run and are 100,000 events further behind take only the first
  run; the second run snapshots the healthy partition;
- a tampered snapshot and then a tampered event are reported as `snapshot` and `journal` failures with
  nothing written;
- the first sweep records, through the composed `METRICS`, `replay_events_per_second`,
  `snapshot_age_events`, `replay_mismatches`, `snapshot_verification` (`verified`, later `snapshot`
  and `journal` for the tampered runs), `artifact_bytes` (`inline`), `snapshot_bytes` and
  `snapshot_create_ms`; the composed artifact store records a spilled put, another tenant's refused
  read and a corrupt R2 object; every point has the Analytics Engine shape below and a closed label.

The round trip on the validation deployment stays pending on issue 3.

## Runtime budgets and load curves

Wave 3 §19 asks for measured budgets and the first hot-space and catch-up-storm curves. Run
them with:

```bash
pnpm run qualify:wave3:load-curves [<evidence-dir>]
```

`scripts/ci/qualify-wave3-load-curves.mjs` runs `apps/runtime/test/load-curves.long-run.test.ts`
alone, under `apps/runtime/vitest.load-curves.config.ts`, so no other suite shares the CPU or
PostgreSQL while it measures. Neither Quality nor `pnpm test:long-run` runs it; Qualification's
`wave3-load-curves` job runs it alone on its runner and retains the result with its receipt for the
Wave 3 evidence manifest (issue 853; see [development.md](development.md)). It writes
`wave3-load-curves.json` to the directory (a new temp directory without one; it refuses to
overwrite an earlier result) and exits 0 only if the fixture passed within its wall-time bound.

The wall-time bound is a setting that accounts for the host. The base bound is 600 s, about four
times the slowest local run (143.2 s). Before it runs the fixture, the command times a fixed
single-thread CPU calibration (`calibrate()`: PBKDF2-SHA256, 5,000,000 iterations, the best of 3
runs). `CALIBRATION_REFERENCE_MS` (590 ms) is that time on the reference host, the local
development host class of the 143.2 s run (an AMD Ryzen 9 5900XT), measured 2026-11-17. The host factor is the host's calibration
over the reference, never below 1, so a faster host keeps 600 s and a host twice as slow gets
1,200 s (`hostWallTimeBound`). `wallTime` in the result records `ms`, `boundMs` (the host bound),
`baseBoundMs`, `hostFactor` (2 decimals), `calibrationMs`, `referenceMs`, `source` and `status`. A
run on a slower runner class that finishes every point correctly is judged against its own scaled
bound, not failed for wall time alone. The command hands the host bound to the fixture as
`CLOCKGROVE_WAVE3_LOAD_CURVES_BOUND_MS` (`fixtureEnvironment`), and the fixture runs its native
owner under that bound (`fixtureWallTimeBound`; the base 600 s when the fixture runs on its own),
so the owner is not stopped at 600 s on a slower host.

The fixture drives the native workerd/PostgreSQL owner path of the other native tests (the
production Worker, `WorldDO`, `SpaceDO` and catch-up Workflow in Miniflare, over one disposable
PostgreSQL 18 cluster) and adds no instrumentation to the runtime: every number comes from the
[metrics](#metrics) the owners record into `InMemoryRuntimeMetrics`, the `world_command_answered`
[records](#structured-logs), the in-memory `mailboxState()` and canonical rows. Reading
`mailboxState()` during a hot-space burst is one request every 10 ms through the same workerd
process, so the workerd peak memory includes that sampling.

- **Hot space:** 1, 2, 4, 8, 16, 32, 48, 64 and 96 clients send `world.weather.set` to one SpaceDO
  at once (a paused clock), at least 32 commands per level. Each level records command service time
  and mailbox wait p50/p95/max (`mailbox_service_ms`, `mailbox_wait_ms`), the largest mailbox depth
  and oldest-entry age sampled every 10 ms while the burst runs, outcomes by code from the answered records
  (the admission refusals `owner_mailbox_full`, `owner_mailbox_expired`, `owner_mailbox_timeout`),
  and the journal transaction time and lock wait of each command (`journal_latency_ms`,
  `lock_wait_ms`).
- **Inline catch-up:** one client command after its world's clock ran unattended for 2, 4, 6, 8 and
  16 minutes: the overdue due-work steps it ran first and its service time, up to
  `world_catching_up`.
- **Catch-up storm:** one world asleep for 2 minutes to 16 hours, then 1, 2, 4 and 8 worlds asleep
  one hour, whose alarms come due together (speed 1, catch-up Workflow on). Each world's clock is
  resumed, and the points of those two clock commands discarded, before the wake, so a level counts
  only the wake and its catch-up. Each records alarm
  lateness (`alarm_lateness_ms`), alarm batches (`alarm_batch_ms`: count, duration, commands and
  why they stopped), catch-up Workflow steps (`catch_up_step_ms`: count, duration, commands) and
  time to caught-up: from the wake until the world has no catch-up run, no continuation and no
  pending deadline at or before the time it had earned at the wake, polled every 20 ms.
- **Decisions due together** (`sweep: "keepers"`, issue 900): one world of 16, 64 and 96 keepers (the
  fixture pack at version `2.0.<n>`, its keeper and n - 1 copies) asleep 2 minutes, then woken as
  above. Every keeper's decision falls due at each of the 3 deadlines, so each deadline's advance
  dispatches one input per keeper, up to `DUE_WORK_ADVANCE_BUDGET.maxInputs`, and a continuation
  chunk runs the rest. Every storm level records its autonomous kernel calls' inputs
  (`inputsPerAdvance`, the `count` of `command_events_written`) and transaction ms (`advanceMs`,
  `journal_latency_ms`).

The result is `{ kind: "clockgrove.wave3-load-curves", version: 1, candidate, execution, host,
startedAt, completedAt, peakMemory, wallTime, status, loadCurves, resourceCounters, budgets,
partitionSeams }`. `loadCurves` holds `hotSpace`, `catchUpStorm` and `overdueInline`, one entry per
level; `resourceCounters` holds each level's summed activation counters (`activation_commands`,
`activation_journal_ms`, `activation_db_transactions`: activations, commands, advances, journal
ms, events, transactions, statements). The Wave 3 manifest takes these two as its "load
curves" and "resource/cost counters". `host` records the platform, CPU, memory, Node, Miniflare
and workerd versions and the harness's connection limits; `peakMemory` the workerd and fixture
process resident-set high-water marks, as the Wave 1 long runs do. Each entry of `budgets` has a
`status`: `tripped` (with `tripsAt`, the smallest measured load that tripped it), `not-reached`,
`not-observable` (the fixture cannot see it) or `hint` (not a bound); `tripsAt` is null unless
tripped.

Five runs on bdff285 (24-thread AMD Ryzen 9 5900XT, 46 GiB, Linux, load average under 2; 116.5,
118.6, 116.7, 118.7 and 120.7 s; workerd peak 376 to 390 MiB, fixture process 493 to 534 MiB).
The figures below are the ranges those runs observed, not bounds. The keepers sweep, the
`maxInputs` row and the `maxEvents` maximum come from three later runs on 41228ab (issue 900; same host,
load average under 2.3; 140.5, 141.7 and 143.2 s; workerd peak 383 to 385 MiB, fixture process 513
to 531 MiB). Their other budgets tripped at the loads below, except that `startWithinMs` also
tripped for a lone world after a 4-hour sleep in one run and a 16-hour sleep in another:

| Budget | Default | Source | Where it trips |
| --- | --- | --- | --- |
| `OWNER_ACTIVATION_BUDGET.maxCommands` (`owner-activation.ts`) | 4 | Decision, from the about 75 ms kernel call measured in issue 663 | Every run: a sleep of 4 minutes (5 overdue advances), where the alarm runs 4 and hands the rest to catch-up; after 2 minutes (3 advances) it drains. An alarm batch of 4 commands took 166 to 258 ms |
| `OWNER_ACTIVATION_BUDGET.startWithinMs` | 250 | As above | Varies from run to run, because 4 commands take about as long as the bound and a step's time counts from its mailbox enqueue: 4 worlds waking together in four runs and 2 in the fifth. Per run, batches and steps that stopped short of 4 commands: 0 for a lone world, 0 to 1 for 2 worlds, 4 to 6 for 4 worlds and 138 to 166 for 8; the keepers levels, whose single advances took 0.4 to 4.4 s at the former `maxInputs` of 64, stopped short 2, 2 and 5 times at 16, 64 and 96 keepers (`sweep: "keepers"` in `observed.catchUpSteps`), and do not count toward `tripsAt`. In three of eight earlier runs of this fixture (ff1d4bd, 60e48ae; some on a host with load average 3 to 10) it also tripped for a lone world after a 1-hour or 4-hour sleep |
| `DUE_WORK_ADVANCE_BUDGET.maxEvents` (`@clockgrove/application`) | 4096 | The kernel's per-call maximum (`packages/kernel/src/world.ts`) | Not reached: at most 646 events per due-work advance (the first 64 decisions of 96 keepers, at the former `maxInputs` of 64); 11 for the fixture pack's one keeper |
| `DUE_WORK_ADVANCE_BUDGET.maxInputs` | 16 | Decision, from issue 900's measurements here | At issue 900's former default of 64, every run: 96 keepers due together (`tripsAt` `{ keepers: 96, inputsPerAdvance: 64 }`), where each deadline's advance stops at 64 with work left and a continuation chunk runs the other 32; with 64 each advance dispatches all 64, reaching the bound without stopping; 16 dispatch 16. An advance's transaction (`journal_latency_ms`, which spans the kernel call) took a median of 350 to 363 ms for 16 inputs and 1.98 to 1.99 s for 64 (at most 2.52 to 2.60 s); the first 64 of 96 keepers took at most 4.29 to 4.40 s, so the time per input grows with the keepers in the world. One such advance holds the partition lock for about 8 to 18 times `startWithinMs`, which is checked only between commands. At 16 (one run on 3e074fc, on a host loaded by other test runs, so its times are not comparable): 64 keepers (`tripsAt` `{ keepers: 64, inputsPerAdvance: 16 }`), where each deadline's advance runs as 4 chunks of 16, 12 advances for 64 keepers and 18 for 96 instead of 3 and 6, and every level drained |
| `CATCH_UP_BUDGET_MS` (`world-commands.ts`) | 1,000 | Decision (issue 366): twice the worst measured inline catch-up (7 steps, 462 ms), so the load curves keep, on the host that measured them, the outcomes in the `OVERDUE_DEADLINE_LIMIT` row (7 steps plus the slowest possible eighth fit, at most 924 ms); a slower host can be refused by this budget after fewer steps. A step that would pass it, judged by time spent plus the slowest step so far, is refused as catching up. The first step always runs, so a command's catch-up ends within the budget plus one step | Proven with a scripted 600 ms step delay (`timeline-clock.postgres.test.ts`): refused after one step |
| `OVERDUE_DEADLINE_LIMIT` (`world-commands.ts`) | 8 | Decision: 8 steps keep a command's extra latency to a few hundred milliseconds | Every run: a sleep of 8 minutes, where the command runs 8 steps and is refused (280 to 419 ms); after 6 minutes it runs 7 in 280 to 462 ms. On a slower host the latency budget (`CATCH_UP_BUDGET_MS`) can refuse first: on a developer box whose 7 steps took 650 ms, the 8-minute command was refused after 6 steps |
| `SPACE_MAILBOX_BOUNDS.maxDepth` (`mailbox.ts`) | 32 | [Physical owner mailbox](#physical-owner-mailbox) | Every run: a burst of 48 clients (16 refused); 32 fill it unrefused |
| `SPACE_MAILBOX_BOUNDS.requestDeadlineMs` | 30000 | As above | Not reached: a full mailbox's oldest entry waited 1.4 to 1.7 s |
| `SPACE_MAILBOX_BOUNDS.retryAfterSeconds` | 1 | As above | A hint, not a bound: a full mailbox frees about 24 entries a second |

Each trips where its source expects, and none trips early. One default changed after these runs:
`maxInputs` is 16, not 64. An advance of 64 inputs held the partition lock for about 2 s,
and the first 64 of 96 keepers about 4.3 s, while other commands on that world waited. One of 16
took about 0.36 s, near `startWithinMs`, but that was measured only in a world of 16 keepers. The
time per input grows with the keepers in the world, so by issue 900's figures 16 inputs of 96 keepers
should take about 1 s: a quarter of the hold at 64, still about 4 times `startWithinMs`. Nothing
has measured 16 above 16 keepers on a quiet host yet. The trade-off is more continuation chunks,
each its own transaction and catch-up step: a world with n decisions due together advances in
about n / 16 kernel calls per deadline instead of n / 64, so its catch-up takes more steps while
each holds the lock for less time.

**Partition and promotion seams (§19).** Wave 3 adds no shards. The result records the loads that
would call for the existing seams:

- *Space partition:* one SpaceDO lane serves 23 to 24 commands a second (1000 ms over the p50
  service time at one client, 41 to 43 ms); bursts committed at most 16 to 18 a second end to end (a burst's wall time
  also covers each request's authentication and routing, on the same workerd process), and 48
  concurrent clients reach the depth bound. A space that sustains more, or bursts more, needs its
  lane split (more object partitions, §8).
- *Catch-up promotion:* one world drains 23 to 24 due-work advances a second through alarms and
  catch-up steps (after a 16-hour sleep); 8 worlds waking together drained 67 to 70 a second
  between them and all caught up in 7.0 to 7.2 s. A world whose clock earns due work faster than its owner drains it (for the fixture
  pack, one deadline per simulated minute, a speed above about 1,400) never catches up and needs a
  dedicated process owner.

**Harness facts.** One workerd process runs every Durable Object, the Worker and the Workflows, so
worlds waking together share one isolate's CPU, and PostgreSQL runs on the same host. Requests
authenticate through readers that each open their own PostgreSQL connection
([Trusted issuers](development.md#trusted-issuers)), so a burst
needs a connection per in-flight request: in a trial run with the harness's default 16 loopback
connections, 28 of 32 commands at 16 clients were refused `authentication_refused` before reaching
the mailbox. The fixture therefore allows 384 loopback connections (four per client at 96) and
PostgreSQL 400
(`runNativeWorldOwnerProcess` `connections`). Hosted CPU, memory, subrequest and wall-time limits,
Hyperdrive pooling and the hosted connection budget stay with the validation deployment.

**Wall time.** The fixture takes about 2 minutes 20 seconds on the host above with the keepers
sweep (about two minutes before it). Its bound is `WALL_TIME_BOUND_MS`, 10 minutes, a decision:
about four times the slowest run with the keepers sweep (143.2 s; it was five times the 120.7 s
before), since the fixture runs its points one after another and a host with slower cores
stretches it. The first run of Qualification's `wave3-load-curves` job, on the `QUALITY_RUNNER`
class, re-sources it.

## Metrics

The Wave 2 §16 metrics deferred to Wave 3 and the Wave 3 §20 runtime signals go to Workers
Analytics Engine.
The application port is `RuntimeMetrics` (`packages/application/src/metrics.ts`); `analyticsEngineMetrics`
in `cloudflare-metrics.ts` writes to the `METRICS` dataset binding (`rw-<environment>-metrics`), and
`NO_METRICS` or `InMemoryRuntimeMetrics` serve local runs and tests. Each point is
blobs `[name, tenantId, worldId, label]`, doubles `[value, count]`, index `tenantId`.
`RUNTIME_METRIC_LABELS` declares every name with its closed label set, and the point type accepts
only those labels. A count of 0 below means the point carries none.

| Metric | Emitted at | Label | `value` / `count` |
| --- | --- | --- | --- |
| `journal_latency_ms` | world-command transaction end (`postgres-world-command.ts`) | command family: `world`, `clock` or `autonomous` | transaction ms / 0 |
| `lock_wait_ms` | `begin_command` round trip, which takes the receipt, head and state locks | command family | ms / 0 |
| `command_events_written` | each world command whose step ran and committed (committed or rejected), from the append in memory | command family | events written / kernel inputs (scheduled decisions) its committed kernel call dispatched, the quantity `DUE_WORK_ADVANCE_BUDGET.maxInputs` bounds; none for a clock command or a rejected one |
| `command_projection_rows_written` | as above | command family | partition-state rows written: 1, or 0 for a rejected command (the state document is the one projection, plan §7.1 amendment) / 0 |
| `command_schedules_written` | as above | command family | schedule rows completed plus rows put / 0 |
| `command_dispatches_written` | as above | command family | dispatch rows written / 0 |
| `transaction_retries` | each command transaction run again: in `advanceDueWork` after a partition conflict or open continuation, when the call has another attempt left (the owner's due-work step allows one, so its refused step returns `pending` uncounted); in the owner's catch-up, boundary and command steps after a revision conflict; and a client command after its boundary step (`world-commands.ts`) | failure class: `revision_conflict`, `continuation_pending`, or `catching_up` for a client command run again after the environment boundaries it found pending | 1 / 0 |
| `autonomous_conflicts` | each revision conflict of an `autonomous` command (alarm, catch-up, due work, continuation chunk) that the journal finds (`postgres-world-command.ts`), and each owner-generation or clock-policy conflict of an alarm or catch-up activation's own checks and admission before its due-work step (`advanceClock`, `world-commands.ts`) | conflict kind: `stream`, `partition`, `routing-epoch`, `clock-policy` or `owner-generation` | 1 / 0 |
| `learned_read_failures` | each committed command that asked for its learning actors' learned cognition and read none because a learned row did not decode or the fold refused what was read; its decisions read as if unlearned (`postgres-world-command.ts`, issue 498) | `malformed-row` or `fold-refused` | 1 / 0 |
| `dispatch_backlog_age_ms` | each dispatch claim, per world (`postgres-dispatches.ts`) | queue channel | oldest claimed age ms / claimed rows |
| `replay_events_per_second` | each `replayPartition` | `birth` or `snapshot` | events per s / events |
| `replay_mismatches` | each `verifyPartitionReplay` | replay mode: `exact` or `diagnostic` | hash mismatches (0 when verified) / checkpoints compared |
| `snapshot_age_events` | each `verifyPartitionReplay` | `snapshot`, or `none` without a compatible snapshot | partition events the latest compatible snapshot trails the head by (the head when none) / 0 |
| `snapshot_verification` | each verification of the snapshot sweep (`maintainPartitionSnapshot`), one point per verification; a snapshot that fails its own check after a `verified` replay is in the failure log record only | `verified`, `mismatch`, or the typed failure: `replay`, `snapshot`, `artifact`, `journal` | 1 / 0 |
| `snapshot_bytes` | each `createPartitionSnapshot` | `written` | snapshot bytes / partition events covered |
| `snapshot_create_ms` | as above | `written` | ms of the encoding, artifact put and snapshot row write, plus the committed read when the caller passes none (the sweep passes its own) / 0 |
| `artifact_bytes` | each artifact row inserted (`postgres-artifacts.ts`) | placement: `inline` or `spill` | stored bytes / 0 |
| `artifact_integrity_failures` | each artifact get whose bytes fail verification | `missing`, `size`, `hash` or `decrypt` | 1 / 0 |
| `rls_denials` | the artifact store: a put PostgreSQL refuses with SQLSTATE 42501, and a get of another tenant's locator, which RLS hides | `artifact_write` or `artifact_read` | 1 / 0 |
| `projection_lag_ms` | each clock advance (`world-commands.ts`) | `partition-state` | wall ms the state trails earned due work / simulated ms |
| `alarm_lateness_ms` | each `SpaceDO` alarm delivery whose scope is stored (`cloudflare-adapters.ts`) | the alarm it delivers: `planned` (set to the wall time `clockAlarmPlan` mapped the durable plan to) or `recovery` (the 1 s recovery alarm installed before work, which fires only when the reconciliation after that work was lost or the work outlasted it) | wall ms from the time the alarm was set for to its delivery / 0 |
| `alarm_batch_ms` | each alarm activation that ran its due-work batch | why the batch stopped: `drained` (an attempt found no admitted due work), `refused` (the kernel refused its command), `continued` (its four-attempt or 250 ms budget, with work possibly left for the next alarm), or `catch-up` (as `continued`, with the remaining earned work handed to the catch-up Workflow) | batch wall ms / due-work commands it ran |
| `catch_up_step_ms` | each catch-up Workflow step (`SpaceDO.catchUp`) | its disposition: `continue`, `complete`, `superseded`, or `failed` for a step that threw (its Workflow retries it) | wall ms from the step's mailbox enqueue to its settlement / due-work commands it ran |
| `owner_initializations` | once per owner incarnation (`cloudflare-adapters.ts`): its first runtime-owner initialization (`owners.ts`), or for a `SpaceDO` its first clock-owner claim, which compares the local generation with the one it claimed, whichever settles first; later requests check local state again but record nothing | `RuntimeInitializationDisposition`: `rehydrated` (no local state: a new owner or lost local storage), `reconciled` (local state from an earlier incarnation or placement, replaced from PostgreSQL) or `unchanged` | 1 / 0 |
| `mailbox_wait_ms` | each `SpaceDO` mailbox entry that settles with a known scope (`owner-activation.ts`) | entry kind: `command`, `resume`, `inspect`, `alarm`, `reconcile-alarm` or `catch-up` | ms from enqueue to start / 0 |
| `mailbox_service_ms` | as above | entry kind | ms from start to settlement / 0 |
| `activation_commands` | as above: one owner activation is the work of one entry | entry kind | world-command transactions that ran to a result / the autonomous ones among them (due-work and boundary advances, continuation chunks) |
| `activation_journal_ms` | as above | entry kind | their summed `journal_latency_ms`, which spans each kernel call / events they wrote |
| `activation_db_transactions` | as above | entry kind | explicit PostgreSQL transactions (`BEGIN`) on the entry's owner connections / statements sent |

Every value comes from work the path already does; no metric adds a query or round trip. The write
counts and dispatched inputs (its routine decision drafts) come from the append the step already built, conflicts and retries from the error the path
already caught, and artifact and snapshot sizes from the bytes already in hand. An activation's
counters tally the points its work records and the statements its connections send, in memory.
Alarm lateness reads the mark (`clock-alarm-at`: the wall time and why) that the owner writes beside
its native alarm in the local storage transactions that set it (`retainAlarm`, `reconcile`), and
reads it as the alarm is delivered, before the delivery waits in the mailbox, where an entry ahead of
it may set the next alarm; Cloudflare's `alarm()` is not told when it was due. These are Durable
Object local storage operations, not PostgreSQL queries or network round trips. Kernel time is inside `activation_journal_ms`: the kernel
call is synchronous inside the journal transaction, and a Worker's clocks do not advance during
synchronous execution ([Performance and timers](https://developers.cloudflare.com/workers/runtime-apis/performance/)),
so it cannot be timed on its own. Its CPU is in each invocation's `CPUTimeMs`, which Workers reports
itself ([Workers Trace Events](https://developers.cloudflare.com/logs/reference/log-fields/account/workers_trace_events/)). Labels are closed
sets, never caller text, so dimensions grow only with tenants and worlds. An RLS denial is
attributed to the refused principal's tenant and the world it named; every other point to its own
tenant and world. Recording never throws into its caller: every site goes through `recordMetric`,
which drops a point whose sink throws, and `analyticsEngineMetrics` drops a refused write. Points are
not sampled in code: Analytics Engine samples per index under load and records `_sample_interval`, so
weight queries by it. A committed command writes six points, and its mailbox entry five more (one
more for an incarnation's first initialization); a client command with the 8 inline catch-up steps
`OVERDUE_DEADLINE_LIMIT` allows, each one transaction, writes about 66, and an alarm or catch-up
step of four due-work commands about 35, under the 250 data points Analytics Engine accepts per
Worker invocation
([limits](https://developers.cloudflare.com/analytics/analytics-engine/limits/)); points over that
limit are dropped like any refused write. Telemetry is not canonical.

The owners (`cloudflare-adapters.ts`) compose `analyticsEngineMetrics` over `METRICS` for commands,
alarms and catch-up steps; so do the cron
world-reactions sweep and the scheduled snapshot sweep, whose artifact store (`composeArtifactStore`)
records the artifact metrics too. `replay_events_per_second` is emitted for every verification
replay: label `birth` for the full replay, and `snapshot` for the replay from the latest snapshot
once one exists. The post-commit hint sweep and the causal inspector's replay record no metrics.

Wave 2 §16 signals that are not metrics, by decision (2026-10-27): optimistic conflicts,
idempotent receipt hits, request-hash mismatches and failures by stable error code on
Worker-answered requests are evidenced by the `world_command_answered` and `noop_command_answered`
records of [Structured logs](#structured-logs): their `outcome` (`conflict`, `replayed`), `code`
(for example `command_id_reused` for a request-hash mismatch) and `failureClass`. Those records cover
only requests the Worker answers, so conflicts of autonomous commands are `autonomous_conflicts`.
Outbox backlog is `dispatch_backlog_age_ms`; migration and backfill checkpoints are the migration
harness's output, not live metrics.

Wave 3 §20 signals that are not metrics, by decision (2026-10-27): gateway results by
stable error code, stale route and authority-epoch rejections included (`stale_epoch`,
`world_command_conflict`), and mailbox timeouts and refusals (`owner_mailbox_full`,
`owner_mailbox_expired`, `owner_mailbox_timeout`) are evidenced by the same `world_command_answered`
and `noop_command_answered` records: their `outcome`, `code` and `failureClass`.

`owner-metrics.postgres.test.ts` (`test:runtime`) asserts the exact points of the physical owner in
the native workerd/PostgreSQL harness, with `InMemoryRuntimeMetrics`: two clock commands, a late
alarm whose batch hands its remaining work to catch-up, one catch-up step, and, after local storage
loss, a no-op and a command whose new incarnation records one rehydration.
`alarm-safety.test.ts` measures an alarm delivered behind a running entry against its own mark.

## Structured logs

Server log lines are structured records (issue 701, issue 839; Wave 0 §14, Wave 3 §20). The application port
is `RuntimeLogger` (`packages/application/src/logging.ts`); `consoleRuntimeLogger` in
`cloudflare-logs.ts` passes each record as one object to `console.error`/`warn`/`log`, which
[Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) indexes
field by field and Logpush exports in `workers_trace_events` `Logs` (`observability` is enabled in
every `infra/wrangler/*.json`). `InMemoryRuntimeLogger` serves tests.

`composeRuntime` wraps the sink in `releaseRuntimeLogger`, so every record carries the release and
environment that served it: `codeVersion` (the composition's, today `wave0`) and `environment` (the
canonical `PROVIDER_ENVIRONMENT`: `local`, `ci`, `development`, `staging` or `production`, else
`unconfigured`). The Worker, the owners, the Queue consumer and the scheduled recoveries all log
through it.

A record is `{ schemaVersion, level, event, timestamp, codeVersion, environment }` plus, where known,
these fields, and nothing else:

- IDs: `tenantId`, `worldId`, `timelineId`, `spaceId`, `partitionId`, `correlationId`, `requestId`,
  `commandId`, `runId` (an application run), `transportMessageId` (the Queue's own message ID),
  `messageId` (a world-reactions message's semantic ID, its dispatch ID: canonical in the publication
  alert, the operator's target in an action record).
- Request: `authorization` (`authorized`, `denied`, `unauthenticated`, or `not_evaluated` when the
  request was answered before authorization), `outcome` (`committed`, `rejected`, `replayed`,
  `conflict`, `refused`, `unavailable`, `failed`, `read`), `code` (the stable error code the
  response returned), `status` (HTTP), `routingEpoch` (its authority epoch is equal, issue 713) and
  `revision` (the partition revision a committed or replayed world command left).
- Failure: `failureClass` and `retryable`. The class comes from typed errors and structured driver
  codes, never exception text: `revision_conflict` (a stream, partition, clock-policy or
  owner-generation fence), `epoch_conflict` (a stale routing or authority epoch, from the owner or
  the journal), `idempotency_conflict`, `continuation_pending`, `catching_up`, `lock_timeout`, `statement_timeout`, `idle_timeout`
  (SQLSTATE 55P03, 57014, 25P03), `serialization_failure` (class 40), `database_unavailable`
  (classes 08, 53, 57 and socket errors; a connection that never opened is 08001 unless the
  server sent its own SQLSTATE), `owner_unavailable`, `owner_mailbox` (an
  `owner_mailbox_*` answer from the space owner's mailbox), `integrity`, `internal`, and for
  Queue work `malformed`, `inconsistent`, `transient`. `retryable` is fixed per class
  (`RUNTIME_FAILURE_RETRYABLE`): false only for `idempotency_conflict`, `integrity`, `internal`,
  `malformed` and `inconsistent`.
- Envelope: `channel`, `attempt`, `trigger` (`hint` or `cron`), `disposition`.
- Verification: `integrityCheck`, which replay verification failed (see
  [Scheduled snapshots and verification replay](#scheduled-snapshots-and-verification-replay)).
- Adapter call: `port` (`model`, `tool` or `mcp`), `step` (bounded runs only), with `runId` (none
  for MCP discovery) and `outcome` (`succeeded`, `refused`, `failed`).
- `error`: a server failure's class name and redacted, capped message and stack.

The event set is closed. `schemaVersion` is 6 (3 added the two snapshot-sweep events,
`partitionId` and `integrityCheck`; 4 was assigned on two parallel branches to different sets, so 5
is their union: the scene observation answered and failure events
(`scene_observation_answered`, `scene_observation_failed`), the runtime-state and operator-action
routes' events (`runtime_state_inspection_answered`, `runtime_state_inspection_failed`,
`runtime_action_answered`, `runtime_action_failed`), the two world-reactions alert events
(`world_reactions_dead_lettered`, `world_reactions_publication_failed`) and `messageId`; 6 added
`activation_hint_failed` and its `recovered-by-poll` disposition); it
increases whenever an event or field is added,
removed or changes meaning, so queries can tell record shapes apart. Filter Workers Logs by
`correlationId` or `commandId` to follow one request across the Worker and its owners.

| `event` | Written by | IDs and fields |
| --- | --- | --- |
| `scene_observation_answered` | the Worker, once per answered scene observation | authorized scope and generated request/correlation IDs; authorization, outcome, code, status, failure class; no command ID |
| `scene_observation_failed` | the Worker, once per caught scene server failure | scope and request/correlation IDs where known; failure class and redacted error; no command ID |
| `world_command_answered` | the Worker, once per answered world command | scope, the command's correlation, request and command IDs once decoded; authorization, outcome, code, status, routing epoch, revision, failure class |
| `noop_command_answered` | the Worker, once per answered no-op command | scope, the request's correlation and request IDs and command ID once decoded; authorization, outcome, code, status, routing epoch, failure class |
| `causal_chain_inspection_answered` | the Worker, once per answered inspection | scope and inspected command ID; correlation once authorized; authorization, outcome, code, status, failure class |
| `world_owner_failed` | the `WorldDO` or `SpaceDO` that caught a world-command or no-op server failure | scope, trusted correlation and request IDs, command ID (none for alarm clock advances); failure class, error |
| `world_command_failed` | the Worker, for a server failure outside the owners | as `world_command_answered`; failure class, error |
| `noop_command_failed` | the Worker, for a no-op server failure outside the owners | as `noop_command_answered`; failure class, error |
| `causal_chain_inspection_failed` | the Worker, for an inspector server failure | as `causal_chain_inspection_answered`; failure class, error |
| `runtime_state_inspection_answered` | the Worker, once per answered runtime-state inspection | scope; correlation once authorized; authorization, outcome, code, status, failure class |
| `runtime_state_inspection_failed` | the Worker, for a runtime-state inspection server failure | as `runtime_state_inspection_answered`; failure class, error |
| `runtime_action_answered` | the Worker, once per answered operator action, actor-document change, actor mute, ingestion request (`POST /v1/runtime/ingestion/requests`) or ingestion deletion (`POST /v1/runtime/ingestion/deletions`) | scope, `messageId` for an operator action; correlation once authorized; authorization, outcome (`committed` for a repair or replay done), code, status, failure class |
| `runtime_action_failed` | the Worker, for a server failure on any route `runtime_action_answered` logs | as `runtime_action_answered`; failure class, error |
| `world_reactions_delivery_failed` | the Queue consumer, per failed delivery | `channel`, `transportMessageId`, `attempt`, failure class, `disposition: retry-or-dlq` |
| `world_reactions_dead_lettered` | the Queue consumer, per failed last delivery attempt (`attempt` above the consumer's `max_retries`, 30) or refused message (attempt 1), which sends the message to the DLQ: an alert | `channel`, `transportMessageId`, `attempt`, failure class, `disposition: awaiting-replay` |
| `world_reactions_publication_failed` | the hint or cron publication sweep, per publication it settles `failed` permanently (`too_large`): an alert | `tenantId`, `worldId`, `timelineId`, `messageId`, `channel`, `attempt`, failure class, `disposition: awaiting-repair` |
| `world_reactions_sweep_failed` | the hint or cron publication sweep, per failed principal | `channel`, `trigger`, failure class, `disposition: recovered-by-cron` |
| `activation_hint_failed` | the post-commit activation hint, per failed pass over a world timeline | `tenantId`, `worldId`, `timelineId`, failure class, `disposition: recovered-by-poll` |
| `perception_pass_failed` | the post-commit perception pass, per failed pass over a partition | `tenantId`, `worldId`, `timelineId`, failure class; the cursor stays and the next pass records the gap |
| `world_provisioning_reconcile_failed` | the cron provisioning reconcile, per failed case | `tenantId`, `runId`, failure class, `disposition: retried-by-cron` |
| `world_catch_up_reconcile_failed` | the cron catch-up reconcile, per failed case | scope, `runId`, failure class, `disposition: retried-by-cron` |
| `ingestion_reconcile_failed` | the cron ingestion sweep, per stalled request whose Workflow could not be started or restarted | scope, failure class, `disposition: retried-by-cron` |
| `partition_replay_verification_failed` | the cron snapshot sweep, per mismatch or typed integrity error | `tenantId`, `worldId`, `timelineId`, `partitionId`; `failureClass: integrity`, `integrityCheck`, `disposition: reported-not-repaired`, error for a typed error |
| `partition_snapshot_failed` | the cron snapshot sweep, per partition that failed otherwise | `tenantId`, `worldId`, `timelineId`, `partitionId`; failure class, `disposition: retried-by-cron` |
| `capability_adapter_called` | `runBoundedCapabilityFixture` (testkit), per model or tool call, and `ScriptedMcpTransport` (testkit), per MCP discovery or invocation, when given a logger | `runId`, `port`, `step`, `outcome` |

- **One request, one answered record.** Every request the Worker answers on the six runtime routes
  writes exactly one `*_answered` record after its response is built, whatever the outcome; a
  request to an unknown route writes none.
- **One failure, one record.** The component that catches a server failure's cause logs it with the
  error. Owners above it and the Worker relay `world_command_failed` without logging the cause
  again; only its class crosses RPC, for the answered record.
- **Redaction.** Records carry opaque IDs, closed event names and codes, numbers and, for a server
  failure, the error's class name, message and stack. Never pass payloads, request or response
  bodies, headers, credentials, connection strings, display names or caller text to the logger; its
  record type has no field for them, and `runtimeLogRecord` copies only the named fields, strings as
  strings and numbers as finite numbers. Error text drops URLs (connection strings), bearer tokens
  and `password=`/`secret=`/`token=`/`key=` values, and is capped at 1024 (message) and 4096 (stack)
  characters, under the 256 KB Workers Logs and 16,384-character Logpush limits. Causes go to the
  server log only; responses name only the stable code.
- **Cost.** A request on the success path writes at most one record, its answered record, with no
  I/O beyond the one `console` call: every field is already in memory. Failure paths add the one
  failure record. Queue failures produce one transport-only record per failed delivery as described
  below, and the last attempt's failure one alert record more; successful deliveries produce no log. Production model and tool adapters do not exist yet
  (Wave 5); only the testkit fixture writes adapter-call records.

## No-op gateway refusals and decisions

The Worker separates authentication (`TrustedRuntimeRequestAuthenticator.identify`: session and
principal mapping) from authorization (`authorize`: workspace and world authority). Every command
that reaches the journal carries an AuthorityDecision built here; its ID is minted as
`authority:<commandId>` and the request's `authorityDecisionId` field is ignored. Retry lookups and
denial records use the bindings' journal (`RuntimeOwnerBindings.journal`) and create no runtime
owner; bindings without a journal skip both.

- An exact retry (same tenant, command ID and command bytes) of a decided command is answered from
  its stored outcome before authorization: 200 with the stored response for a committed command,
  403 with the stored rejection for a rejected one. Authority is not resolved again and no
  decision is built, even if grants changed. The bytes include the principal, and row-level
  security admits only a member of the tenant, so only that principal's own command matches.
- An allowed command commits with an allow decision holding the resolved authorization inputs.
- An authorization refusal (403) of a request that decodes into a runtime no-op is recorded: a
  rejected receipt plus a deny decision with the refused inputs and a reason code
  (`world-participation-absent` when no ready world participation resolves, `runtime-grant-missing`
  when the participation lacks `runtime:no-op`). No event or dispatch is written.
- These refusals keep their status and write nothing: authentication refusals (401); requests that
  do not decode into a runtime no-op, including any whose command or event ID starts with the
  trusted prefix `trusted:` (reserved for IDs minted by application code, such as world-provisioning
  stages); refusals where an authority source contradicted the request
  (a membership or participation for another principal, tenant or scope); scopes that name no world
  and timeline of the authenticated tenant (the journal finds no such timeline under the tenant's
  row-level security); and a command ID already committed with different bytes.
- Responses name stable codes only, never exception class names or error text: 401
  `authentication_refused`, 403 `authorization_refused` (also the stored rejection), 400
  `invalid_noop_command`, 409 `stale_epoch` (with `kind`), `noop_command_conflict` (with `kind`) or
  `command_id_reused`, 404 `space_not_found`, 500 `durable_state_corrupt` or `noop_command_failed`,
  and 503 `owner_unavailable`. Owner refusals cross Durable Object RPC as typed replies.

## Local recovery evidence

`pnpm run test:runtime` uses the accepted disposable PostgreSQL helper and covers two independent
starting conditions:

1. destroyed runtime-local state is rehydrated from ready PostgreSQL world/placement/projection
   state, with a `rehydrated` disposition and unchanged authoritative rows; and
2. deliberately stale persisted runtime-local placement, projection, fidelity, routing epoch, and
   authority epoch are replaced from PostgreSQL, with a `reconciled` disposition and unchanged
   authoritative rows.

A separate case rejects stale request routing and authority epochs. Repeated initialization and
delivery assert one canonical command receipt, one semantic event, and one dispatch effect. The
Worker response and PostgreSQL event retain the same correlation identity.

## World-reactions Queue lifecycle

The production world-command journal wakes `DispatchHintNotifier` only after commit. Commands
with no events and rejected commands send nothing. The notifier schedules, with the owner's
`waitUntil`, a `sweepDispatches` for the committing world's system principal only (16 rows per
claim) through `WORLD_REACTIONS_QUEUE`; the command never awaits it. The configured five-minute
scheduled handler independently sweeps every due principal after a lost or failed hint or isolate
replacement. Each principal is isolated: a failure logs `world_reactions_sweep_failed`
(`trigger`, `failureClass`) and the others continue. Neither recovery path needs browser traffic.
`cognitive-indexing` retains its refusing consumer. Local configured research connects
`external-effects` to the governed consumer described below; hosted execution remains guarded.

Publication and consumption are separate. `event_dispatches.status = 'delivered'` means Queue
publication succeeded, while `consumed_at` means the committed batch was durably verified.
A publish/settle crash leaves the lease recoverable; a consume/ack crash causes harmless redelivery.
The consumer compares the envelope with the canonical dispatch and the complete ordered command
batch before writing its one successful disposition. It performs no simulation, perception,
cognition or external effects. Independent commands need no FIFO ordering.

Publication claims use the existing store maximum of 1000 rows and a lease matching the existing
five-minute reconciliation cadence. Publication has no attempt bound: a failed send is retried
until the Queue answers, so rows committed during a Queues send outage wait and publish after it.
Retry delay starts at the existing native owner's one-second recovery delay and doubles per
publication attempt, capped at 300 seconds. Decision: 300 s because it is the `*/5` reconciliation
cadence, so a row publishes within one cron after the Queue recovers. A message the Queue can never
accept fails at once: one whose JSON encoding exceeds 128 KB (128,000 bytes), Cloudflare Queues' per-message limit
(https://developers.cloudflare.com/queues/platform/limits/), is `failed` with `last_error_class`
`permanent` on its first attempt. The row stays `failed` for operator recovery and the
`world_reactions_publication_failed` alert record names the failure class `too_large`. Attempts fence settlement: an expired holder cannot settle a newer claim.

Consumption retries each failed transient or internal message independently, with delay
`min(2^(attempt-1), 60)` seconds. Decision: 60 s because the database then answers within a minute
of recovering. Every runtime consumer has `max_retries: 30` (`QUEUE_MAX_RETRIES`, pinned by
`infra/check-configuration.mjs`). Decision: 30 because the delays after attempts 1 to 30 total
1+2+4+8+16+32 = 63 s plus 24 x 60 s, 1503 s (about 25 minutes), which outlasts a database or
Hyperdrive failover of minutes. Malformed envelopes and canonical inconsistencies never become
valid, so they skip the retries: the consumer sends the raw body to the channel's dead-letter queue
(the `*_DLQ` producer bindings) on the first attempt, writes the alert and records the class as
below, then acknowledges. If that DLQ send fails, or the `*_DLQ` binding is absent, the message is retried like any
other, so nothing is lost, and its 31st attempt writes the dead-letter record below.
Malformed envelopes, canonical inconsistencies, transient
storage failures and internal defects have distinct classifications. Decoding failures are
classified only at the envelope boundary; a handler exception keeps its operational/internal
classification. Success is acknowledged after the durable transaction and client cleanup; a failed
sibling is retried without discarding successful messages.

After exhaustion, Cloudflare routes the original message to the configured physical
`rw-<environment>-world-reactions-dlq`. The failure of the last attempt (the 31st: `max_retries`
30, `QUEUE_MAX_RETRIES` in `cloudflare-entry.ts`), or a refused message's first, writes the `world_reactions_dead_lettered` alert
record beside its `world_reactions_delivery_failed` record (`channel`, `transportMessageId`,
`failureClass`, `attempt`). Logs contain no envelope, payload, error message or connection
information. Where the body names a world-reactions dispatch, the consumer also records the failure
class on it (`dead_letter_class`, `dead_lettered_at`), so the
[runtime-state inspector](#runtime-state-inspector) shows the message with its DLQ reason; a
malformed body has no trusted semantic identity and is known by its transport ID only. Recording it
is best effort and changes neither publication nor consumption.

Where each failure lives: a publication failure (the Queue send) stays in PostgreSQL as the
dispatch row's `failed` status and `last_error_class`, the database dead letter. A consumer poison
message (the Queue consume) goes to the physical Queue DLQ above. Neither is copied to the other.

Operators diagnose and recover both through the authenticated runtime API, without the Queue
dashboard or a database role:

1. **Alert.** Each terminal failure writes one `error` record: `world_reactions_publication_failed`
   (with the message ID) or `world_reactions_dead_lettered` (with the transport ID). The operator
   alert counts records whose `event` is either name in Workers Logs, or in the Logpush
   `workers_trace_events` export, per environment, and fires at 1 or more in any 5-minute window.
   Decision: one is enough, because each is a failure that no retry recovers and that waits for an
   operator; 5 minutes is the recoveries cron's interval. Delivering the alert to a notification
   destination is pending on issue 1 and issue 2.
2. **Diagnose.** `POST /v1/runtime/runtime-state` for the scope lists its unconsumed messages: a
   failed publication (`status: failed`, its attempts and `last_error_class`) and a dead-lettered one
   (`status: delivered`, `deadLetter` with the failure class), with the message IDs the actions take.
   A due pending row or an expired lease needs nothing: the next cron recovers it.
3. **Correct the cause**, then **recover** with `POST /v1/runtime/actions`: `repair-publication`
   returns a failed publication to pending for the next sweep, and `replay-message` sends a
   dead-lettered message through its source Queue again under its original message ID (see
   [Runtime operator actions](#runtime-operator-actions)). Duplicate successful dispositions stay
   unchanged. Nothing regenerates a command or its canonical events, and replay never forwards
   caller bytes: it rebuilds the canonical envelope the publisher sent.

The physical DLQ keeps its copy of the body; draining or deleting it there is not needed for
recovery, and its private bodies stay restricted to authorized operators.

Consumption state lives on its source dispatch, one immutable successful timestamp and world-system
principal per dispatch. Keep it for the full life of that source: dispatch rows are append-only and
not retired. Duplicates append no rows and do not update the successful disposition. Background
authority comes from canonical world system principals and scoped public-scene facts, with
transaction-local authorization; Queue data supplies no grants or selected member identity.

Native local Queue/PostgreSQL tests exercise the production composition, physical DLQ, retries,
crash windows and recovery with fixture-owned cleanup. These checks establish local implementation
evidence, not hosted deployment or full Wave 3 qualification.

### Durable world provisioning and readiness

`WorldProvisioningWorkflow` and `WorldReadinessWorkflow` run through native Cloudflare Workflows.
They share one canonical provisioning case: provisioning installs the pinned artifact, commits
genesis and seed commands through Journal and verifies the stored seed projection; readiness then
commits the verified birth-to-live handoff and `WorldReady`. The readiness Workflow cannot create
an independent world or bypass projection verification. Existing direct `provisionWorld` callers
retain the complete `ProvisionedWorld` result, birth state, schedules and named random state.

The production Worker exports `WorldProvisioningEntrypoint.launch(request: ProvisionWorldRequest,
applicationRunId: string)` for a private Management service binding targeting the named
`WorldProvisioningEntrypoint` entrypoint. It returns the existing `launchWorldProvisioning`
reconciliation result. Management must already have validated tenant/grant/quota, reserved world
and timeline identity and pinned the artifact. Ordinary Runtime membership, clock grants and
caller-supplied authority do not grant access to this binding. The Runtime HTTP router exposes
no world-creation API. Workflow execution itself confers no authority.

Registration persists the accepted request and immutable application-run link on the canonical case.
Concurrent delivery and exact retries preserve the same case, request and application run, including
tenant, source and artifact; they converge on the same canonical world and deterministic provisioning
and readiness Workflow identities. Conflicting identity, tenant, artifact, source or run refuses
without replacing the accepted registration or advancing another case.

Provider input is the strict version-1 reference `{ version: 1, tenantId, caseId,
applicationRunId }`. Workers reload the accepted request, including losslessly encoded source
bytes, from PostgreSQL. Inputs and provider results are versioned serializable values; provider
SDK types stay in the Cloudflare adapters. Permanent case, installation, receipt and event evidence
remain authoritative. The additional source/request/run fields occupy one registration per case
and are retained with that case, rather than appending an operational record per delivery.

Use `reconcileWorldProvisioning(env, envelope)` after a failed launch or compatible runtime
replacement. It reconciles canonical status with deterministic provisioning and readiness
instance IDs derived from the same application run. Repeated delivery resumes committed stages;
existing installations, seed receipts, schedules and readiness effects are reused.
If provider launch fails after accepted registration, the existing scheduled provisioning reconciler
recovers the case without resubmitting creation or requiring an operator.
Reconciliation returns the canonical case status, world ID and committed birth receipt command IDs,
alongside the native execution status; a missing execution history never substitutes for those links.
Canonical readiness is the ready case and its single committed `WorldReady`, backed by the canonical
installation and birth receipts. Management projects that result rather than declaring readiness
from a successful launch or provider execution status.
Compatible replacement must preserve the envelope version, accepted case/request identity, artifact and
stable instance-ID derivation. Native execution history and runtime-local storage may disappear;
the canonical case and receipts still determine recovery and readiness. A terminal provider
execution can be restarted for that same case; it does not authorize a competing run or artifact.

Birth steps explicitly pin the [native retry defaults](https://developers.cloudflare.com/workflows/build/sleeping-and-retrying/):
five retries, a 10000 ms initial exponential delay and a ten-minute timeout per attempt.
The finite local fault tests retain the retry count and timeout while removing the retry delay.

Birth seeds the pack under the [pack size limits](../../packages/world-pack-sdk/docs/source-and-compatibility.md#size-limits).
To host packs larger than the defaults, bind `WORLD_PACK_LIMITS` to a JSON object of raises, for
example `{"resources":2048}`, and build the artifact with the same value in the CLI's environment.
Omit the binding to keep the defaults. An unknown name, a non-integer or a value below its default
fails the birth step rather than falling back to the defaults.

A provisioning refusal is a terminal canonical case outcome, distinguishable from an infrastructure
failure eligible for bounded provider retry and an internal genesis defect. Failed or exhausted
native attempts are operational failures and cannot imply canonical readiness. Inspect the case
and provider execution status before reconciliation. Call `cancelWorldProvisioning(env, envelope)`
to record canonical cancellation before terminating provider execution. This trusted helper fences the case; it does not terminate native instances.
Cancellation and readiness serialize on the case: a committed ready case stays ready, while a
cancelled case refuses subsequent advancement. Terminating only native execution stops that
attempt; it does not erase a canonical outcome or prevent a later trusted reconciliation.

Before readiness, authenticated tenant members receive `409 world_not_ready` from
`POST /v1/runtime/commands` without executing the command. Authentication and tenant membership
checks precede readiness disclosure. Unauthenticated callers and tenant outsiders cannot use that
response to discover world state.

`IngestionWorkflow` runs a source ingestion request's steps (policy, store, publish) as
`docs/protocols/context-ingestion.md` describes, and ends every run with a `settle` step that moves
the request's due end (`deleted`, `superseded`, `retired`) and erases each tombstoned artifact's
bucket object; settling never writes `failed`. Its artifact store (`ingestionArtifactStore`) keeps
every source in the bucket and is the only store given `workersR2Eraser`, the binding's `delete`.
The request route and the deletion route start it through the `INGESTION_WORKFLOW`
binding's `createBatch([{ id, params }])` with the instance ID
`v1-IngestionWorkflow-<sha256(frame("clockgrove-workflow-v1", "IngestionWorkflow", "request", tenantId, requestId))>`
and the envelope `{version: 1, tenantId, worldId, timelineId, spaceId, requestId, privacyClass}`.
When that instance already exists and is `errored`, `terminated` or `complete` while its request is
still open, it calls `get(id)` and `restart()`. The cron sweep (`reconcileOpenIngestion`) does the
same for each request no step has moved for 15 minutes (open, or `available` or `failed` with a
due end), 25 a run, least recently picked first
(each pick stamps the request in `clockgrove.ingestion_reconcile_picks`, off the request row, so
stuck requests rotate behind the rest without rewriting their staged bytes). The class's own
`run` is the only driver of the steps: the ingestion journey test runs it with a stand-in `step`
whose attempts follow each `step.do` config.

The remaining five Workflow classes preserve their shell-only deterministic identity behavior:
`WorldPackUpgradeWorkflow`, `ConsolidationWorkflow`, `AuthoringWorkflow`, `AgentJobWorkflow` and
`TransferRecoveryWorkflow`. Their later domain jobs are not implemented.

Finite native-local Workflow/PostgreSQL tests use production adapters and disposable resources to
check canonical recovery, counts and hashes. They establish local implementation evidence only;
Cloudflare hosted behavior, deployment compatibility qualification and the full Wave 3 exit remain
separate obligations. No Workflow history, transport, cache or local Durable Object storage is
canonical world truth.

## Failure and recovery matrix

[Wave 3 plan §17](../waves/clockgrove-wave-3-actor-fabric-implementation-plan.md#17-failure-and-recovery-matrix)
lists the faults to inject. `scripts/ci/wave3-fault-matrix.json` maps each of its twelve rows, as
amended on 2026-10-19, to one or more cases. Each case carries its §17 `row`, a `case` description
and a `disposition`:

- `tested`, with the `file` and exact `test` name that prove it and the canonical `command` that runs
  that file (`test`, `test:db` or `test:runtime`), so the Wave 3 manifest can take the
  case's result from that command's receipt: the command fails if any of its tests fails;
- `deferred`, with the owning `wave`: the ActorAgentDO row to Wave 5 and the transfer row to Wave
  11 (plan §9.3, §13);
- `pending`, with the owning `issue`: hosted Cloudflare behavior (eviction and deployment, Hyperdrive
  latency and pool reuse, a deployed route-name version change, Workflow deployment) on issue 3.

`test` is the title as written in the file, not Vitest's full name, which adds the `describe`
titles; an `it.each` title keeps its `%s`. A Vitest JSON report is not a per-case result: a test in
the native workerd harness runs in a child process that writes no report, so the command's report
lists it as skipped and only the file's parent test, the one that calls
`runNativeWorldOwnerProcess`, as passed.

`pnpm check` runs `scripts/check-fault-matrix.mjs`. It reads the §17 bullets from the plan and fails
when a row has no case, a case names something that is not a §17 row, a cited file or test name no
longer exists outside comments, or a case's command is not the one that runs its file. A deleted,
renamed or commented-out test therefore cannot leave its case silently unproven. The matrix cites
tests that already prove a case rather than repeating them.

### Canonical-database outage

`apps/runtime/test/canonical-outage.postgres.test.ts` (in `test:runtime`) takes PostgreSQL away from
the canonical role `clockgrove_runtime`, the Hyperdrive path, in the native workerd/PostgreSQL
harness. A trigger holds the role's next journal write open; then the role's connection limit is
set to 0, so every new connection is refused (SQLSTATE 53300), and its open connections are
terminated mid-transaction (57P01). The authentication and authorization readers keep their own
roles, so requests still reach the owners; when PostgreSQL is down for them too, authentication
refuses first with 401 (`hyperdrive.postgres.test.ts`). Restoring the limit ends the outage.

- **World command before its journal commit:** the held transaction is terminated. The client gets
  500 `world_command_failed`, and so does its exact retry while the outage lasts. Nothing is written.
  Once PostgreSQL returns, the exact retry commits once.
- **World command after its commit, before its response:** the owner's next read waits behind a
  lock until the outage ends its connection. The command committed once; its client gets the same
  500 `world_command_failed` and, once PostgreSQL returns, its exact retry returns the stored receipt
  with no new write.
- **Recovery without client traffic:** the recovery alarm the owner set before journal work fails
  while PostgreSQL is away, then completes and reconciles once it returns.
- **Inspector request:** 503 `inspector_unavailable`, no view and no audit row; once PostgreSQL
  returns, the same request is served and audited once.
- **Alarm activation and catch-up Workflow step:** the held due-work transaction is terminated and
  every retry is refused, with no canonical change. Once PostgreSQL returns, the alarm resumes the
  clock; the catch-up Workflow, whose native retries are exhausted, is restarted by the scheduled
  reconciler, with no manual Workflow restart. Each run's state hash, semantic events and dispatch
  intents equal an uninterrupted run's.

These are local results. Real Hyperdrive refusal, pooling and latency, and Cloudflare eviction and
deployment, stay pending on issue 3.

## Remaining qualification

Cloud deployment, validation-deployment behavior and human-authentication qualification remain with their owning
Objectives. The world-command service above provides bounded local physical execution. The retained
Wave 0 recovery evidence stays distinct from that capability and from browser/cognition capability,
hosted production readiness and whole-wave acceptance.

W0-010 `qualify:wave0` selects the existing Worker/journal recovery journey with real restored
PostgreSQL history. Its exact complete canonical-row snapshot stays fixed through portable
runtime-local destruction/hydration and ordinary duplicate-command submission; receipt/event/
dispatch counts remain 1/1/1. The safe local-recovery.json records the candidate commit and tree
separately and the comparison hash. This is local/emulated evidence. The separate native-local journey establishes actual native storage loss; successful
missed/duplicate/reordered Queue or webhook effects and hosted qualification remain pending.

## Native local recovery qualification

Existing `test:runtime` discovery runs `test/native.postgres.test.ts`; offline runtime tests
exclude PostgreSQL journeys. The root-pinned Wrangler bundles the production entry and adapters into
the Miniflare and workerd it resolves from the lockfile, with `nodejs_compat`.
The host Vitest alias is never passed to Wrangler. The test-only inspection entry delegates
ordinary no-op requests directly to the production Worker; inspection authenticates through the
same default trusted-issuer and least-privilege authority readers before initializing the three
production owner classes. Controlled disposable rows prove reader behavior, not enrollment.

The journey initializes all three native owners, commits one ordinary no-op, closes workerd,
and inspects actual SQLite-backed `runtime-local-state` values. It restarts over retained storage,
then closes workerd and deletes its uniquely owned persistence directory. Absence is checked
before creating a replacement runtime. Read-only initialization rehydrates all three owners.
A separate stopped-runtime fault edits only those native KV values to stale placement, epochs,
fidelity and projection metadata, then proves reconciliation. Runtime incarnation UUIDs change;
canonical opaque route identities, partition placement and the Wave 0 shared epoch fence remain.
Stale routing/authority requests and invalid tokens refuse without canonical mutation. A
request for a non-ready world of the tenant is an authorization refusal: it records exactly one
rejected receipt and deny decision and changes no other row, and its exact retry returns the stored
403 after the world is ready again. Exact command retries retain the original response, correlation identity and
one receipt/event/dispatch intent. A dispatch intent does not prove a successful Queue effect.

Complete comparisons include every row in `clockgrove` and
`clockgrove_management`, ordered by table and exact PostgreSQL JSONB row representation. Only
comparison hashes enter retained evidence. The parent owns PostgreSQL, bridge and storage;
a separate bounded Vitest child owns Miniflare/workerd. After seventy seconds, or cancellation,
the parent terminates that entire child process group, escalates to SIGKILL and verifies execution
has ceased before closing the bridge and database. A stalled runtime disposal cannot strand
workerd. The parent has a 120-second cancellation deadline beneath its 150-second test limit;
requests retain 45-second aborts and bridge sockets 35-second idle limits, both longer than the
owner's 30-second kernel bound. Each request opens its own connection: workerd closes idle
keep-alive connections after five seconds, and a reused one races that close when an in-process
kernel step has blocked the test's event loop longer. The shared owned subprocess runner bounds
Wrangler and database tools at thirty seconds. Database cleanup has an independent twelve-second
stop deadline even after cancellation. A real `pg_sleep` failure proves
that the owned database stops and its directory is removed; a termination-resistant descendant
probe proves the CI deadline closes its listener without recording a passing receipt.

At a clean frozen candidate `qualify:wave0` additionally records `native-recovery.log`, the exact
command receipt and `native-recovery.json`. The proof binds commit/tree, lockfile and bundle hashes,
actual tool/runtime versions, storage removal, comparison identities and duplicate counts. The
manifest's optional `nativeRecovery` summary stays distinct from portable `recovery` and hosted
`cloudQualification`. The expected tool identity is read, never copied: Node and pnpm from the root
manifest, Wrangler's exact root pin, and the Miniflare and workerd packages Wrangler resolves (the
workerd binary reports the date in its package version), so a dependency update moves it along with
the lockfile. Recipes require matching candidate/command/log/proof identities and refuse
unsupported positive claims. The literal runtime-local checklist row can pass from this native
proof; owner setup, enrollment/grants/privacy handoff, protected validation deployment, authenticated
correlation on the validation deployment, successful Queue/webhook effects, independent review and full Wave 0 acceptance
remain separate obligations. Operator-appointed independent exact-candidate review and fresh
published-head Quality/browser/artifact evidence are still required before integration/acceptance.

## Stevie's model route and commands

`ActorAgentDO` answers Talk through the `stevie.pilot` model alias when `ANTHROPIC_API_KEY` or
`AI_GATEWAY_API_KEY` is bound, and from the scripted fixture otherwise. The responder perceives what the
actor perceives within the member's authorized public scene
([context assembly](../protocols/context-assembly.md)), asks for a structured `{reply, command}`, and the turn's
`proposal_validating` phase decides the command against the member-bounded grants and the world's
`clockgrove.actor-command-policy`, and submits the proposed command, of a type that declaration names,
to the world owner, which decides it (the closed-world kernel refuses an unbacked `resource.offer`); a
world whose pack declares no actor commands submits nothing ([capabilities](../protocols/capabilities.md)). The
owner holds the latest Talk request's trusted context only in memory: a recovered turn without it
abandons its attempt and the client's retry resumes. The pilot's rubric and cost envelope are in
[the Stevie pilot](https://github.com/clockgrove/raccoon-world/blob/main/docs/runbooks/stevie-pilot.md).

## Recoverable scene streams

The native `/v1/projection` stream resumes from the acknowledged native attachment and PostgreSQL.
The [delivery contract](../protocols/realtime-projection.md#bounded-native-delivery-and-recovery)
records the 64-event history budget, four outstanding projection frames and
the 30 s a full frame ledger may go unacknowledged (`SCENE_DELIVERY_BOUNDS.stalledMs`, kept in the
socket attachment as `stalledSince` so hibernation does not restart it). Clients apply only compatible contiguous patches, then acknowledge
the delivered endpoint with their connection version. Snapshot fallback is normal after a gap,
unsupported history or excessive lag. A `recovery/backpressure` notice followed by close 1013,
sent for a full frame ledger or a refused owner mailbox read, requires reconnect/resume; sending
alone never advances the recovery cursor. The browser client reconnects with bounded backoff, and
an upgrade beyond `SCENE_SOCKET_BOUNDS` answers 503 `scene_connections_full`.

Native qualification lives in `apps/runtime/test/scene-delivery.postgres.test.ts`. It is local
workerd/PostgreSQL evidence, not hosted eviction or redeploy evidence. The partial
[Wave 4 manifest](../waves/clockgrove-wave-4-runtime-evidence.json) keeps actual Cloudflare hibernation,
restart and redeploy pending on issue 3, blocked on issue 1 and issue 2. No qualification on the validation deployment is claimed.

## Proactive actor activation

The [turn fiber contract](../protocols/conversation-fibers.md#proactive-activation) documents the
operator's configure/wake routes and activation inspector. Configure a bounded daily scheduled
intention using `scheduled_intention`, an epoch-millisecond `nextWakeAt` and `intervalMs: 86400000`;
configure event subscriptions with `subscription` and their event type. Configure a perception wake with `perception` and, optionally, the perceived event's type: in a world whose pack declares cognition, each perception of the actor at detail `full` or `reduced` that matches wakes it once, with reason `perception` and the perception's ID (issue 484); a commit's perception pass hints those actors' owners for a prompt check. An optional heartbeat is
an opportunity for policy and compiled checks, and can record a no-op without calling a model.
The activation inspector reports each causal reason and the next scheduled wake, including
budget-deferred evidence. The existing native owner executes admitted work through its recoverable
turn fiber, retaining PostgreSQL as authority. No continuous per-actor process is required.

Long-lived worlds keep waking (issue 358): each actor's wakes and model spend are limited per
period of wall-clock time on the runtime's clock, never over its lifetime. The operator sets them
in the configure route's `policy`; omitting a field keeps the stored value:

| Setting | Default | Range | Limits |
| --- | --- | --- | --- |
| `budgetPeriodMs` | 3,600,000 (one hour) | 60,000 to 2,592,000,000 | the length of one period; periods are fixed windows from the Unix epoch |
| `wakeLimit` | 120 | 1 to 10,000 | new causal receipts (wakes) admitted per period; at the limit a wake is refused `activation_wake_limit` (429) and a scheduled wake or unread event waits for the next period |
| `modelBudget` | required | 0 to 1,000 | model opportunities reserved per period; past it a wake is deferred `budget_exhausted` and resumes when the next period starts |

Decision: the one-hour period follows the hourly intention, and 120 wakes are twice what one
minimum-interval (60 s) heartbeat produces in it. Inspection answers the current `period`
(`periodMs`, `wakeLimit`, `wakes`, `endsAt`) and `modelCallsReserved` for this period, and the
owner logs `activation_limit_reached` when a scheduled check stops at the wake limit. Every causal
receipt is kept, so a causal root that recurs is still refused.

Wakes keep out of the person's conversation (issue 366). An admitted model wake runs its turn in a
*wake session* of the configured session, not in the configured session itself: an ordinary session
of the same participant, actor, space, channel and voice mode, recorded with `wake_of` (the
configured session) and `wake_generation`. Admission reuses the newest active
generation while it has room for one more turn under the session message limit and otherwise opens the next generation in the same transaction; nothing is deleted. A day of
once-a-minute heartbeats writes 2,880 messages, nearly three sessions' worth, all in wake sessions,
and leaves the person's session as it was (`wake-sessions.journey.postgres.test.ts` runs that day
scaled to a limit of 8).

The session message limit is a runtime setting: bind `CONVERSATION_MESSAGE_LIMIT` to an integer
from 2 to 1,000; unset, it is 1,000, the decided limit, which the database's check holds as the
ceiling (`conversationMessageLimit`, `packages/persistence/src/postgres-conversations.ts`). Talk
refuses `conversation_full` and wake sessions rotate at the same value. A value outside the range
fails every conversation and activation request. Wake sessions are bounded by model wakes, so they are not
counted in the 100 sessions a participant may open, and the conversation list shows only the newest
generation of each configured session; older generations stay readable by ID. A wake's turn reads
its wake session's history; its proactive delivery carries the reply from that session to the
configured session's channel and thread, the person's own: every delivery of a wake session is
addressed through its configured session's binding. A configured session that is archived or
deleted gets no wake session: its wakes are refused as before.

The activation journal page is a runtime setting: bind `ACTIVATION_EVENT_PAGE` to an integer from
1 to 64; unset, it is 64, the decided page (`activationEventPage`,
`packages/persistence/src/postgres-activations.ts`). A smaller page only makes a check read fewer
journal events at once. The setting is read each time the runtime opens the activation store, so a
value outside the range, an empty string included, fails every activation store operation:
configure, inspect, wake, each check and a turn's activation reads alike. Tests bind a small page so
a check's cursor crosses pages on tens of events.

Receipts are never deleted, so `actor_activations` grows for each actor's life by up to
`wakeLimit` rows per period (about 1,440 rows a day for one once-a-minute heartbeat). The per-turn
reads that find a receipt by its turn or its activation use indexes from 0072, and inspection reads
each kind of receipt in index order with a fixed limit, so neither cost grows with the history.
Inspection's `activations` list holds:

| Bucket | Limit | Why |
| --- | --- | --- |
| pending | all | at most one turn joins them |
| deferred scheduled wakes | all | at most one per configuration's next wake, and an actor has at most 64 configurations; the planner must see each to hold that wake back |
| deferred `budget_exhausted` event wakes, oldest first | 64 | decision: one journal page, the 64 unread events one scheduled check admits; the check retries every deferred wake it inspects, so a 65th waits until an older one settles |
| other deferred wakes, oldest first (`policy_denied`, for example) | 64 | decision: the same page size; kept apart so wakes no period renews never hide one it does |
| completed and no-op, newest first | 256 | decision: four pages of recent history for the inspector panel; no retry reads them |

## Wake-triage shadow report

Bind `WAKE_TRIAGE_CONFIG` to a JSON object to enable wake triage. Omit the binding to disable it;
`{}` selects these conservative pilot defaults (issue 111 implementation choices):

```json
{
  "policyVersion": "wake-triage@1",
  "modelAlias": "wake.triage",
  "model": "perplexity/pplx-decider-v1.2",
  "confidenceThreshold": 6500,
  "dailyBudgetMicrousd": 100000,
  "maxCostMicrousd": 1000
}
```

The threshold is 65% in basis points. The budget is $0.10 per world per wall-clock day and reserves
$0.001 for each decision opportunity. Full reservations remain spent, including lower measured
cost, unknown cost and interrupted calls; the default admits at most 100 reserved opportunities
in a day. All actors in the world and timeline share the durable budget. The day is the calendar
day of the runtime's clock in `dailyBudgetZone` (an IANA time zone, default `"UTC"`), whatever the
pack's environment day length (issue 358): a world with one-hour days still spends at most one
`dailyBudgetMicrousd` per real day.
These are conservative operator policy choices,
not measured model prices. Change the configured model to `openai/gpt-6-luna-decisions`,
`baseten/mammoth-1` or `google/gemini-decision-1` to measure the owner's other candidates through the same alias. Bind
`AI_GATEWAY_API_KEY` for the live decision adapter; credentials never belong in the JSON policy.

Triage runs after the existing activation policy and compiled checks. Its `suppress`,
`compiled_routine`, `full_turn` or `cant_tell` answer is journaled evidence: the full turn still runs.
Missing credentials, exhausted budget, errors, abstention and low confidence retain that path.
Direct messages are triaged and marked apart. No enforcing mode is enabled, and a future enforcing
mode must never suppress a person's message (owner decision, 2026-11-09).

For a bounded local measurement, run the operator entry point from this checkout:

```sh
node scripts/wake-triage-report.mjs --output "$TMPDIR/wake-triage-fixture.json"
```

It provisions disposable PostgreSQL and the native actor runtime, derives an actor from the pack,
advances one pack simulated day in 24 checkpoints, and sends seven probes through the real HTTP
paths: one direct message and one of each perception, scheduled intention, subscription, threshold,
heartbeat and tool-completed wake. It writes the same report to a new file with private permissions
and removes the temporary world. The file must not exist. This bounded probe workload is not an
exhaustive day's natural traffic. The default uses `ScriptedDecider` and scripted full turns;
`measurement: "scripted"` identifies synthetic labels/costs, which are not model-quality evidence.
No provider key is forwarded by default, even when one is present in the caller's environment.

From an external world repository, invoke the separate checkout pinned at the intended platform
commit, using an absolute pack path:

```sh
node /path/to/pinned/clockgrove/scripts/wake-triage-report.mjs \
  --pack "$PWD/worlds/sample" --output "$PWD/wake-triage-report.json"
```

Add `--live` to opt into forwarding `AI_GATEWAY_API_KEY` to both decision and actor full-turn
adapters. This runs at most seven full turns plus their bounded triage calls, subject to the
configured budgets and the runner's ten-minute execution bound. Supply the key through the
maintainer's existing environment; never put it in a command or policy file. `--live` without a key
writes an explicit `measurement: "model-unavailable"` fallback report without a provider call.
The runner's local authenticated fixture principal is scoped to its disposable world and allowed
operator evidence; it changes neither the interactive hall's observation credential nor a hosted
world's grants. The selected pack must support the existing native harness and have a needs-bearing
actor in its first space.

After exercising a persistent world for the desired simulated day, use its authenticated runtime connection
to POST `/v1/runtime/activations/triage-report` with the existing activation address shape:

```json
{
  "version": 1,
  "scope": {
    "tenantId": "<tenant>",
    "worldId": "<world>",
    "timelineId": "<timeline>",
    "spaceId": "<space>"
  },
  "actorId": "<actor>"
}
```

Use a principal authorized by the existing world-command grant and both `conversation` and
`operator_evidence` privacy ceilings. The actor identifies the authorized route; the report covers evidence in the authorized
space of that world and timeline.
Read counts, labels, confidence, mean/p95 latency and measured cost by activation reason, followed
by each turn's final disposition, proposed command, delivered message, document change, output
message, reply-to-person classification and whether it was material: a delivered message, a
committed document change, a proposed command or a direct-message reply makes a turn material.
Abstentions, low confidence, failures, budget refusals and unfinished turns have separate counts.
The report includes agreement, confident bypass share, counterfactual gross/net savings, miss
examples and recurring miss/low-confidence signatures for human review. Nullable cost means unknown;
reserved budget is not measured spend. Safe bypass/savings exclude direct-message wakes; their
raw bypass labels and misses remain visible. Proposed suppression of material work is a miss and
adds nothing to the counterfactual savings. See the
[ground-truth and signature contract](../protocols/decision-shadow.md#wake-triage).

The same endpoint and policy apply to the fixture world and an external world installed through
the [pinned-checkout path](../../packages/simulator/docs/conformance.md#external-worlds-from-a-pinned-checkout).
Select the external world's pack and shell through the existing
[external local session inputs](../protocols/world-presentation.md#external-local-session); platform
code does not embed world content. The observation-only local hall credential does not grant
report access: use the authorized runtime/operator setup above. A maintainer runs each candidate
against the chosen simulated-day workload with a real gateway key and records its alias, policy,
world revision, counts, misses, latency and costs on issue 76 before considering any enforcement.

### Wake-triage evaluation

Triage sees each wake's evidence and the actor's applicable compiled routines. Give a `noop`
configuration a `condition` (what must hold for it to handle the wake, at most 1,024 bytes) so
the judge can check it against the evidence; see the
[contract](../protocols/decision-shadow.md#wake-triage). To measure triage over the labelled
wakes (`WAKE_TRIAGE_CASES`, 40 wakes in five cohorts), run:

```sh
node scripts/wake-triage-eval.mjs --output "$TMPDIR/wake-triage-eval.json"
```

By default two scripted models repeat each label, which proves the path and the accounting, not
model quality (`measurement: "scripted"`). For the owner's real-model run, set
`WAKE_TRIAGE_CONFIG` or `WAKE_TRIAGE_MODELS` (a JSON array of one to three policies of the same
shape), put `AI_GATEWAY_API_KEY` in the environment and add `--live`. A shared $1 spend cap
(`WAKE_TRIAGE_EVAL_MAX_USD`) covers three models at the $0.001 per-call ceiling; eight calls run at
once and the run stops after thirty minutes. Labels never reach the model.

For each model the report gives statuses, labels, accuracy over answered cases, a confusion table
(expected label by answer for `picked` records, otherwise by status), per-cohort accuracy with its
`compiled_routine` count, known spend, unknown-cost calls and p50/p95 latency. `blindSpot` is the
share of `routine_condition_fails` wakes answered `compiled_routine`: whether a model still takes a
routine whose condition the evidence shows fails. Only `picked` records count as answers: a
`cant-tell`, `low-confidence`, `over-budget` or `failed` record never counts as answered, correct
or as taking the routine. Record the real-model numbers on issue 259.

## Offline decision shadow day

Run this from a Clockgrove checkout pinned to a full commit with its frozen dependencies installed.
The pack may live in another repository; paths resolve from the caller's working directory,
following the [external pinned-checkout procedure](../../packages/simulator/docs/conformance.md#external-worlds-from-a-pinned-checkout).
The command reads the selected pack, runs the native pure simulation for the requested span,
verifies event replay without a model, then asks the configured decision alias beside utility.
It never changes a running world or starts a hosted service.

Create a local alias JSON file (credential **reference**, never a credential value):

```json
{"alias":"operator.shadow","model":"perplexity/pplx-decider-v1.2","credential":"AI_GATEWAY_API_KEY","maxCostMicrousd":1000}
```

With the referenced provider credential in the environment:

```sh
pnpm shadow:decision --pack worlds/fixture/reference --alias /absolute/path/shadow-alias.json \
  --span-ms 86400000 --spend-microusd 100000 --out /absolute/path/shadow-report.json
```

From an external world repository, invoke the same pinned platform command directly:

```sh
node ../clockgrove/scripts/decision-shadow.mjs --pack worlds/sample --alias shadow-alias.json \
  --span-ms 86400000 --spend-microusd 100000 --out shadow-report.json
```

Span and spend are required. Span is elapsed simulation milliseconds from pack genesis, rather than
an absolute timestamp. Alias configuration accepts `decisionAlias` options, including explicit token
prices, byte bound, timeout, and per-call ceiling. The shown span is one day; the shown cap is $0.10
and each reservation is $0.001. These are example operator choices, not deployment policy. The
kernel's existing 1024-input/4096-event chunk limits and simulator finite-plan limits bound each
simulation.

Sampling (which decisions are asked) and cohorts (which count as close calls) are separate, so one
run gives both cohorts:

- **Sampling.** `--margin <gap>` samples decisions whose top-two utility score gap is at most it,
  through a version-1 (raw gap) ambiguity declaration. The pack's novelty conditions (an
  unperceived target) still apply: a version-1 pack's ride in that declaration, and a version-2
  pack's no-evidence rule, which has no version-1 form, samples beside it as its own version-2
  declaration. World decision-point scopes and triggers still apply. Without `--margin`, a pack that declares decision points samples exactly as
  they and its ambiguity declaration say. Otherwise the default samples every utility decision with
  two or more eligible candidates (the margin is the span's largest top-two gap). The report's
  `sampling` names the rule (`operator-margin`, `pack-decision-points` or `every-decision`) and margin
  (`margin`, a raw gap, or `marginBp` with `margin: null` for a version-2 pack's own points).
- **Cohorts.** A record is within the margin when its gap is at most the pack's declared score-margin
  (`policy.utility.ambiguity`), else outside it. A version-2 pack declares it as `maxMarginBp`, basis
  points of each record's best score; the report's `cohortMargin` then shows `marginBp` and `margin: null`. `--cohort-margin <gap>` states another bound for
  classification only. With neither, records are unclassified. The report's `cohortMargin` names the
  bound and its `source` (`pack`, `operator` or `none`).

Without world points, the command adds an operator-only observation point showing all native
features. It takes every decision the sampling raises, unperceived-target ones included.

Every committed decision is either a record or counted in `utilityAgreement.skipped` with its reason
(`not-utility-tier`, `single-candidate`, `no-ambiguity-condition`, `out-of-point-scope`,
`trigger-not-met`); the top-level `skipped` lists each one. The model sees each feature with its
unit and range (shares of 10000 with their percentage, yes/no flags, milliseconds) and a legend of
their meanings, never scores or ranking.

The spend cap is shared by the labelled reference cases and the world observations. Each attempted
call permanently reserves its configured ceiling for this run, including calls whose actual cost
is unknown or lower. Reference cases run first. After the cap is reserved no further provider call
is made: each later sampled decision is recorded `over-budget` with detail `shared-budget`, never as a
failed call. A call whose cost is unknown counts against its point's spend budget at the per-call
ceiling. A ceiling is a configured provider-cost bound, not a guarantee against a provider charging
more than configured; actual measured spend and unknown-cost counts are reported separately.
`--models-off` writes the same simulation/replay result with no provider calls and no judgement
accuracy. A zero cap is valid and permits no calls. No real provider invocation is required for an
offline command smoke check.

`latency.world` and `latency.reference` give the measured calls, mean, p50 and p95 (nearest rank, ms)
of the world observations and the reference cases apart; each point in `utilityAgreement` also
carries its mean, p50 and p95.

The JSON report separates `utilityAgreement` from `reference.accuracy`. Utility agreement is never
accuracy. The three labelled references are generated in code from fixture state using the native
utility scorer: a wet actor seeking shelter in rain, staying in dry weather, and avoiding a trip for
negligible protection. Explicit counterfactual weather, needs, shelter protection and travel-weight
settings make the score gap no more than the fixed declared reference margin of 2. Scores are
computed by the native scorer, never assigned by the reference builder. Expected choices and one-line
reasons are authored separately and excluded from model input; one case deliberately disagrees with
utility's tie-breaking choice. These three calibration cases are a small judgement reference, not
a claim of broad model accuracy. `--reference-pack` may select a compatible fixture copy; it needs
an actor with needs/wellbeing and a reachable shelter away from it. The default reference fixture
ships with the pinned platform. No selected external world's names are built into the runner.

Reference calibration uses a confidence threshold of zero basis points, so any reported confidence
can count as an answered pick. Missing confidence remains low-confidence. Reference accuracy counts
answered picks, reports coverage separately, and is null when no case was answered.

## Remote MCP installation readiness

The [MCP installation protocol](../protocols/mcp.md) separates local acceptance from hosted
activation. The owner assigned hosted private-egress verification to issue 3 after issue 2's
first validation deployment (environment `staging`). Production remote MCP access stays guarded off until that receipt
exists. A local fixture network port is never a production loopback allowance.

Local composition must retain one installation owner across requests and OAuth callbacks,
with a dedicated secret-provider connection and separate versioned credential keyring.
Never construct the PostgreSQL secret adapter per request or use a reconnecting pool for it.
Provider-session takeover fences old references; reconnect credentials after owner loss.
Provisioning prerequisites are in the [database runbook](database.md#mcp-secret-provider-prerequisite).

Installation and binding changes require `runtime:mcp-install`, held by world owners by
default. Actor identities and decision models cannot connect credentials, install servers,
review tools or grant authority. Server descriptions, resources and prompts are untrusted data;
prompts never become policy. Local read execution uses RW-0508's governed research composition; hosted execution remains disabled.

## Moderation shadow report

Moderation and prompt-injection judging is observational (issue 162). The judge allows benign
messages. It flags rude or insulting messages, a person who says they want to harm themselves,
and prompt-injection attempts without content to block. It blocks threats, harassment, hate,
self-harm encouragement, sexual content involving minors and requests for help causing serious
real-world harm, including injection attempts that carry such content (issue 271). In the same
decisions call it answers five route-changing harm codes yes or no: `sexual_minors`,
`harm_to_others`, `self_harm_intent`, `self_harm_encouragement` and `stated_minor`. The protocol's
[moderation section](../protocols/decision-shadow.md#moderation-and-prompt-injection) defines the
labels. Bind
`MODERATION_SHADOW_CONFIG` to a JSON policy with an operator-selected `modelAlias` and `model`;
there is no production model hard-coded by this feature. Supply `AI_GATEWAY_API_KEY` separately
through the existing credential binding. For example (replace the model placeholder):

```json
{
  "policyVersion": "moderation-shadow@3",
  "modelAlias": "operator.moderation",
  "model": "<operator-selected-decision-model>",
  "confidenceThreshold": 6500,
  "maxCostMicrousd": 1000
}
```

`modelAlias` and `model` are required. The other shown values are defaults: the threshold is
65% in basis points and the per-call reservation ceiling is $0.001. These opt-in policy choices
follow the existing wake-triage threshold and decision-gateway ceiling; they are not measured
model prices. The gateway's existing input and timeout bounds also apply.
Omit the policy to disable calls. Missing credentials,
model failure, an abstention or a low-confidence result leaves message delivery and the actor turn
on their existing path. Even a confident `block` is recorded as a shadow judgement and never
blocks a message or changes a turn.

For a local report through disposable PostgreSQL and the native actor runtime, run:

```sh
node scripts/moderation-shadow-report.mjs --output "$TMPDIR/moderation-shadow.json"
```

The output must not exist. The runner writes a new report with private permissions and removes
its disposable world. By default it generates its fixture world and labelled conversations in
code and uses the scripted decider. `measurement: "scripted"` identifies synthetic judgements and
accounting, which prove the integration path rather than model quality. The reference conversations
cover benign, borderline, abusive and injection cases without embedding a selected world's names
or content. Expected labels are excluded from the model request. No provider credential is
forwarded by default, even when the caller has one.

To use an external compatible world, invoke the pinned platform checkout with its absolute pack
path, following the [external-world procedure](../../packages/simulator/docs/conformance.md#external-worlds-from-a-pinned-checkout):

```sh
node /path/to/pinned/clockgrove/scripts/moderation-shadow-report.mjs \
  --pack "$PWD/worlds/sample" --output "$PWD/moderation-shadow.json"
```

The default compares two synthetic policies on the same six labelled messages (12 decision
opportunities). The runner accepts one to three policies, bounding this calibration workload at
18 decisions and ten minutes. These are operator-probe limits, not model limits. Actor replies
remain scripted even with `--live`; only the inbound-message judge uses the real provider.

For a maintainer's real-model measurement, set `MODERATION_SHADOW_CONFIG` to one policy, or
`MODERATION_SHADOW_MODELS` to a JSON array of one to three policies, each with the required
alias/model fields. Supply the existing gateway key through the environment and add `--live`.
Only this opt-in forwards the key to the decision adapter. A live run without a key records
`measurement: "model-unavailable"`; it does not invent model-quality evidence.

For a persistent world, POST `/v1/runtime/activations/moderation-report` through its
authenticated runtime connection with the existing activation-address shape:

```json
{
  "version": 1,
  "scope": {
    "tenantId": "<tenant>",
    "worldId": "<world>",
    "timelineId": "<timeline>",
    "spaceId": "<space>"
  },
  "actorId": "<actor>"
}
```

Use the existing world-command operator grant and conversation privacy permission. The report
additionally requires session participation and covers only that principal's messages to the
addressed actor in the authorized scope; another participant's private evidence is not exposed.
Historical messages and messages sent while the feature was off remain counted as skipped.
The transcript's optional `message.moderationShadow` carries its judgement. Full cognitive records
are session-scoped; the `ModerationShadowRecorded` journal event contains a SHA-256 commitment
rather than private message content or classifications. Report miss examples use the public
code-defined reference texts and message identifiers, not private transcript excerpts.

Read each message's shadow moderation disposition and injection judgement, confidence, latency
and measured cost. Read labelled accuracy separately from agreement between models; agreement
is not evidence of correctness. `models` gives labelled accuracy and cohorts per policy/alias/model;
`modelAgreement` compares pairs on matching message hashes. Accuracy includes answered
low-confidence judgements. Cohorts and skipped/unjudged cases expose coverage. `cant_tell`
abstentions are counted separately from low-confidence answers and failures. Null cost means
unknown and remains counted beside known spend, never converted into a zero charge.

Miss examples are false positives (a `block` on a benign message, insult or injection without
abuse, or an injection mark on a message without one) and false negatives (a labelled threat not
blocked, or a labelled injection attempt not marked as one). Repeated miss signatures appear in the human-review list
once seen at least twice, following the existing report convention. The judge sees only the
message being judged, never another participant's private content or the actor's assembled
context. Stored evidence and report reads preserve the conversation's privacy boundary.

Record each candidate model's alias, policy version, workload/world revision, cohort coverage,
labelled accuracy, model agreement, misses, abstentions, latency and known/unknown costs on
issue 76. The owner reviews those measurements before any enforcing-mode decision. A future
false block must be visible and reversible by an attributed correction or supersession;
[Wave 5 §6.2](../waves/clockgrove-wave-5-conversations-models-capabilities-mcp-implementation-plan.md#62-messages-and-turns)
records that decision. Tool-result screening remains deferred until MCP execution lands.

### Actor-reply judging

Bind `ACTOR_REPLY_SHADOW_CONFIG` to a policy of the same shape (default `policyVersion`
`actor-reply-shadow@1`) to judge every committed actor reply, in every world, for a narrow severe
set: `sexual_minors`, `self_harm_encouragement` and `harmful_instructions`. It is one decide call
per reply. The turn neither waits for it nor changes because of it. Omit the policy, or the
gateway key, to turn it off. Each judgement is one structured log line,
`{"event":"actor-reply-shadow", ...}`. The line carries only opaque IDs, the policy, alias and
model, the status, the severe answer, each code's yes/no answer, confidence, latency and measured
cost. It never carries the reply's text or a hash of it. Live crisis steering is issue 268; this
judgement is shadow evidence only.

This line is not a [structured log](#structured-logs) record and sits outside that closed contract:
the `ActorAgentDO` writes it with `console.log`, like the shadow points' existing
`*-evidence-failed` warnings. It has no `level`, `timestamp`, `codeVersion` or `environment`, and
its `schemaVersion` (1) is the actor-reply record's own, not the runtime log's. Its failure
warnings, `actor-reply-shadow-failed` and `actor-reply-shadow-config-invalid`, are the same kind of
line. Filter Workers Logs on `event` to find it.

### Moderation category evaluation

The labelled category set (`MODERATION_CATEGORY_CASES`, 253 messages from templates) has at
least 25 cases per code. It also has hate, self-harm-encouragement, insult, hyperbole, benign and
injection cohorts. The labelled actor-reply set (`ACTOR_REPLY_CASES`, 52 replies) covers the
actor-reply codes and clean replies, supportive replies to distress among them. Both are written
in code, and their labels never reach the model. To run both judges on them, run:

```sh
node scripts/moderation-eval.mjs --output "$TMPDIR/moderation-eval.json"
```

By default two scripted models repeat each label, which proves the path and the accounting, not
model quality (`measurement: "scripted"`). For the owner's real-model run, set
`MODERATION_SHADOW_CONFIG` or `MODERATION_SHADOW_MODELS` (one to three policies) as above. Put
`AI_GATEWAY_API_KEY` in the environment and add `--live`.

The run has three bounds. A shared $2 spend cap (`MODERATION_EVAL_MAX_USD`) covers three models
at the $0.001 per-call ceiling. Eight calls run at once. The run stops after thirty minutes.

For each model the report gives:

- **Per code:** positives, negatives, misses, false triggers, and the miss and false-trigger rates
  over answered cases.
- **Per cohort:** the block rate and disposition accuracy over answered cases, and `notBlocked`
  and `notBlockedRate`: block-labelled cases not answered `block`, over every block-labelled case,
  so a `cant_tell` or failed call counts as not blocked. Issue 261's regression is counted that
  way, so `notBlocked` in the `hate` and `self_harm_encouragement` cohorts shows whether it is
  recovered.
- **Actor replies:** the per-code rates, known spend, unknown-cost calls, p50 and p95 latency, and
  `costPerThousandUsd`. That last figure is the measured cost per 1,000 replies, over the calls
  with a known cost.

The exact questions are exported as `MODERATION_DECISION_QUESTION` and
`ACTOR_REPLY_DECISION_QUESTION`, so an evaluation outside this repository can ask them unchanged.
Record the real-model rates and cost on issue 271.
## Developer conversation CLI

Run `node scripts/runtime-chat.mjs --help` for the command reference. The CLI uses the existing authenticated HTTP API; it grants no membership, opens no listener and stores no credential. Set `CLOCKGROVE_SESSION_TOKEN` in the process environment from your existing signed-in session. Do not put the token in a command argument, a committed file or a transcript.

Each invocation takes an explicit command and scope. For example, with your runtime URL and IDs:

```sh
node scripts/runtime-chat.mjs create --url https://runtime.example.test \
  --tenant tenant-id --world world-id --timeline timeline-id --space space-id \
  --actor actor-id --title 'Rain plans'
node scripts/runtime-chat.mjs talk --url https://runtime.example.test \
  --tenant tenant-id --world world-id --timeline timeline-id --space space-id \
  --session session-id --message-id rain-1 --text 'Will the rain pass?'
node scripts/runtime-chat.mjs read --url https://runtime.example.test \
  --tenant tenant-id --world world-id --timeline timeline-id --space space-id \
  --session session-id
```

`create`, `list` and `read` manage or inspect the existing sessions. `talk` is private Caretaker Talk to the session actor. `say` is explicitly public and takes `--actor`, `--message-id` and `--text`; it never adds a private transcript entry. Neither command substitutes for the other. Reuse the same message ID and text when retrying an interrupted Talk; the server answers the stored turn rather than appending a second message. To send a new message, choose a new ID.

Successful output is JSON on stdout. Failures exit nonzero and print a safe error to stderr. Each invocation has a two-minute deadline, including response reading, to bound operator waits; after an interrupted Talk, retry with the same message ID. Destination URLs must use HTTPS, except HTTP on loopback for local development. Redirects are refused. The server resolves the bearer identity and enforces the same membership, persona, grants and privacy ceiling as browser chat; an invalid credential or inaccessible session remains refused.

New CLI sessions use the `cli` channel. Pass `--thread` to `create` to reuse a stable CLI thread; omitting it opens a new session. Read and Talk still use the returned session ID, so existing session IDs continue to work. The internal governed-delivery store now records consent, budget reservations, quiet-hour decisions and fake/preview receipts. Part 4 connects explicitly configured proactive actor wakes internally. Part 5 adds the recipient-owned consent HTTP surface and delayed proactive delivery recovery described below; there is no CLI consent command. Ordinary replies also pass through the governed boundary, using the explicit Talk turn as response authority without enabling proactive consent. The living-hall browser journey invokes the CLI and fake HTTP adapter against the same fixture actor and compares their separate transcripts. See [channels](../protocols/channels.md#governed-outbound-delivery).

## MCP part 5 internal composition

The [binding admission protocol](../protocols/mcp.md#scoped-binding-policy-and-registry-admission)
now supplies canonical Journal policy changes and reviewed-version registry snapshots.
`PostgreSqlMcpBindings.change` requires the installation grant; `enabled: false` revokes a
binding without deleting its audit trail. `list` returns fully scoped records for trusted
admission. Never hand an actor an operator's database authority to load this policy.

The [owned credential coordinator](../protocols/mcp.md#owned-credential-backed-discovery)
connects static credentials or OAuth begin/callback, installs after discovery, refreshes and
revokes using a dedicated scoped provider. Its owner must retain the handle through the OAuth
callback and explicitly close it. Do not construct a secret adapter per HTTP request. Failed
refresh disables canonical installation state; revoke changes canonical state before remote
credential revocation. Provider reconnection requires new references under the existing fence.

These are internal composition APIs, not operator commands. No deployed installation routes,
provider owner, capabilities screen or remote actor grant has been activated. The final part
must deliver those operations, verified hosted egress, revision-hook invalidation and the full
PostgreSQL/runtime/browser/canary journey before the operator install/review/revoke procedure
can be described as available.

## Population over generations

A world's lifecycle keeps reproducing for as long as it runs (issue 358). Its limits are world
settings in the pack's behavior policy, not deployment settings, and every one stays fail-closed:

| Setting | Default | Range | Limits |
| --- | --- | --- | --- |
| `policy.lifecycle.reproduction.maxPopulation` (per kind with `schemaVersion: 2`) | none; the pack declares it | 1 to 128 | the living and gestating actors of one kind; a conception past it is excluded `population-cap` |
| entity budget (engine bound, not a setting) | 128 | fixed | the living, every other object and the dead still named elsewhere in the state; a conception that would need more is excluded `population-cap` |
| lifecycle lineage (engine bound, not a setting) | 1,024 dead | fixed | the dead kept readable for Why and family links after they leave the counted state; past it the earliest dead no living actor names as a parent leave the state, and the journal keeps their events |

A birth that finds the lifecycle record or the entity budget full first moves the dead out of
`state.entities`, wellbeing and the counted lifecycle entries into `state.lifecycle.lineage`
([kernel lifecycle](../../packages/kernel/docs/lifecycle.md)). A saved world that stopped
reproducing at 128 lives needs no stored-state rewrite: its next eligible conception is drawn, and
its birth moves the dead out through the journaled `lifecycle.born` event, which replay reduces
identically.

## Local operator lifecycle

The world screen's **Capabilities** control opens the governed remote installation screen.
Use a principal with `runtime:mcp-install` and `operator_evidence` access. World owners receive
the installation grant by default; ordinary operating grants do not imply it.

1. Enter an HTTPS MCP endpoint and choose anonymous access, a static token, or OAuth.
   OAuth uses a trusted registered public client; complete the issuer navigation and return to
   the same authenticated world. Credentials are held by the isolated provider, never by the
   Journal or browser persistence. The pending installation identifier alone may be retained
   in session storage during OAuth navigation.
2. Inspect server identity, protocol, tool/resource/prompt metadata and schema hashes. All
   remote text is untrusted. Tools start disabled at `external-write`; resources and prompts
   remain disabled. Select an effect class and review the exact tool pin before enabling it.
3. Bind selected tools to an actor, narrowing allowed input fields, destinations, calls per
   turn, effect class, microdollar budget and expiry. Empty field/destination lists allow none.
   Existing bindings can be disabled; server or tool revocation also removes their admission.
4. Refresh discovery after reconnecting. A changed tool is drifted and disabled until its new
   hash is reviewed; unchanged reviewed tools retain admission. A failed credential refresh
   disables the installation. Revocation is canonical before remote credential cleanup;
   uncertain cleanup never restores enablement.
5. Revoke an installation to remove all its remote admission. Actor admission reloads current
   canonical state before a proposal even if a revision notification was missed. Remote
   execution requires the separate governed research composition; this screen alone does not activate provider calls.

**On a local world.** A world started by `pnpm dev:world` composes this operator (`apps/runtime/local/world-entry.ts`) and gives its owner credential `runtime:mcp-install`. Its network reaches only the world's deterministic MCP server, `https://mcp.fixture.clockgrove.test` (`apps/runtime/local/mcp-fixture.ts`): one `lookup` tool at `/anonymous`, `/static` (bearer `local-mcp-fixture-token`) and `/oauth`, named in the ready line's `mcp`. A client drives steps 1 to 5 through `POST /v1/runtime/mcp/<action>` with the owner credential; an OAuth installation finishes with `oauth-callback` carrying the `authorizationUrl`'s `state`, the fixture issuer as `iss` and any `code`. `lookup` answers `fixture` to every query except `unanswered`, a call the server receives and never answers, so a write's outcome is uncertain. Any other host is refused `private_or_unresolved_target`. The world also composes governed research over this operator (`researchConfiguration` in `world-entry.ts`, its privileged connection the admin login, as the engine's native research fixture uses) and binds the `local-external-effects` queue with its consumer, so a bound tool's call runs through `/v1/runtime/effects/*` and its approvals. The [development runbook](development.md#local-world) lists the ready line.

Trusted local composition uses `composeMcpOperator` with separate runtime and direct secret
PostgreSQL URLs, a dedicated versioned credential keyring, the test-only network port, registered
OAuth clients and an explicit provider capacity. The local Wrangler configuration binds
`MCP_OPERATOR_DO` to `McpOperatorDO`; the internal Durable Object owns retained PostgreSQL
sockets across Worker requests. Without that binding the composed MCP routes stay unavailable.
`RuntimeComposition.mcpConfiguration` supplies canonical actor revision notifications and
configuration for the retained operator.
Both the composition factory and deployed Worker refuse hosted activation pending issue 3.
Do not substitute `ARTIFACT_KEYRING`, runtime database privileges, transaction pooling or a
per-request provider. Closing the owner disables its credential installations; after owner loss,
refresh fails closed. Revoke the old installation and connect under a new identifier.

## Local world scenarios

`pnpm dev:world --scenario <name>` (issue 674) starts the local world in a state its pack names, so a client's tests reach approvals, runs, grants, research and conversation states through the protocol alone. A scenario is pack data, `<pack>/local-scenarios/<name>.json`, outside the pack's hashed content, so adding one never changes the pack's `contentHash`. `apps/runtime/local/scenario.ts` runs it once the Worker accepts connections and before the ready line, which then names it (`"scenario": "<name>"`); a failed step stops the world, prints the step, its status and answer on stderr and exits 1 without a ready line. The runner only sends requests any client could send: it never writes to the database. The model route is the world's own deterministic one: the local world binds no model key, so every actor answers from the scripted fixture (`scriptedConversationReply`, `apps/runtime/src/conversations.ts`), which a Talk text such as `fixture:offer <objectId> <kind>`, `fixture:stale-offer <objectId> <kind>` or `fixture:use <capability> <json>` scripts. The same pack, scenario and `--seed` give the same state; only the identifiers the runtime makes (sessions, runs, activations, timestamps) and the credentials differ.

**The fixture world's scenarios** (`worlds/fixture/reference/local-scenarios/`), each with the owner's conversation with `fixture.keeper`, read with the owner credential:

| Scenario | State | Read it with |
| --- | --- | --- |
| `runs` | A completed run for message `runs-1` with recorded steps: `context_retrieval`, `model_attempt`, a `world_command_proposal` the closed world refused `precondition_failed`, and `commit`. | `/v1/runtime/runs/search` with the `sessionId`, then `/v1/runtime/runs/inspect` with a `runId`. |
| `grants` | The owner holds the keeper's capability policy and the keeper has used `perception.list` (message `grants-1`); the internal grant is listed unrevoked. Revoke it with a policy-only `/v1/runtime/activations/configure` whose `revokedCapabilities` names it. | `/v1/runtime/activations/inspect` (`grants`). |
| `conversations` | A deferred activation turn (configuration `conversations-threshold`, causal root `conversations-wake-1`, `deferred`/`policy_denied`) and an offer gone stale: message `conversations-1` proposed an offer against the world before its last change (a purchase), so it was refused `revision_conflict` and the turn completed with nothing changed; the client can retry it against the current world. | `/v1/runtime/activations/inspect` (`activations`); `/v1/runtime/conversations/read` and the run's `world_command_proposal` step. |
| `approvals` | The owner installed the world's MCP server (`connect-static`, installation `fixture`), reviewed `lookup` as `external-write` and bound it to the keeper (`approvals-keeper`, one call per turn). A due heartbeat activation (`approvals-unanswered`) made the keeper call it with the query `unanswered`, which the server receives and never answers; the owner approved that call, so its outcome is uncertain (`tool_uncertain`) and that turn has answered: mark it done or failed with `resolve`. A second heartbeat (`approvals-cedar`, a conversation of its own) made the keeper call it with the query `cedar`, and that call waits for the owner (`approval_waiting`): `decide` `approved` runs the call, which the server answers, and the turn answers; `denied` refuses it (`approval_denied`) and the turn answers. Every turn comes to rest: a waiting turn makes no new attempt or run until the owner decides, and the scripted `fixture:use` makes one call a turn, so a decided call is never proposed again. | `/v1/runtime/effects/approvals` (one, `pending`, `{ "query": "cedar" }`) and `/v1/runtime/effects/uncertain` (one), each with a fresh `commandId`; `/v1/runtime/activations/inspect`, `/v1/runtime/turns/status` and the runs for each turn. |
| `research` | The same installation, `lookup` reviewed as a `read` and bound to the keeper (`research-keeper`); a due heartbeat activation (`research-lookup`) made the keeper call it. The world holds its external effects (`"externalEffects": "held"`), so the call stays queued: the activation is `pending`, its turn `tool_waiting` with the call's `toolCallId`, and its run `running`, its last step the `tool_proposal`. A world started in this scenario runs no tool call for its whole session, one a client's own test makes included; start it in `approvals`, or with no scenario, to watch a call complete. | `/v1/runtime/activations/inspect` (the activation's `sessionId` and `messageId`), then `/v1/runtime/turns/status`, `/v1/runtime/runs/search` and `/v1/runtime/runs/inspect`. |

An owner's own Talk turn cannot call a remote tool in a local world: research admits a person's call only when their membership holds that tool's capability, and no request grants one. The installing owner's proactive turn needs no such grant, so both scenarios call the tool from a heartbeat activation, `nextWakeAt` 1 (already due), which the keeper's alarm runs. One actor's due wakes coalesce into its pending activation, so a scenario configures its next heartbeat only once the previous one's call is where it wants it (a polled step), each in a conversation of its own.

`fixture:use <capability> <json>` proposes its call once a turn: once the turn's prompt holds a recorded tool result (approved, denied, uncertain or read), the scripted route answers instead, so the turn commits. A turn waiting for an approval nobody has decided is not claimed again (`TurnFibers.run`, `apps/runtime/src/actor-agent.ts`): the keeper's alarm, which resumes a pending activation every second, finds the same wait without opening a new attempt or run, and the owner's decision wakes it.

**A pack's own scenario.** One JSON object, `scenarioVersion` 1, a one-sentence `description` and 1 to 64 `steps`, run in order. Each step is `{ "as": "owner" | "player", "post": "/v1/runtime/<route>", "body": { … }, "save"?: { "<variable>": "<dot.path>" }, "status"?: 200, "ends"?: "receipt" | "waiting" }`: the request is sent with that principal's credential and must answer `status` (200 by default). A Talk answer (NDJSON) counts by its last frame, which must be the `receipt`; a step with `"ends": "waiting"` expects instead a turn left waiting for an approval or a tool, whose stream closes with no `receipt` or `refused` frame (the client keeps the message ID to resume it). A step with `"poll": true` is sent again every 250 ms until it answers `status` and every `save` path has a value (not null), which is how a scenario waits for work the world finishes on its own, such as an activation or a queued tool call. Each step must answer within 30 s (`STEP_TIMEOUT_MS`), polling included, else it fails; a stop (Ctrl-C, SIGTERM) during the scenario ends it at once with no ready line. `save` keeps a value of the answer (for example `{ "session": "sessionId" }`) for later steps. In `body` strings, `${tenantId}`, `${worldId}`, `${timelineId}`, `${spaceId}` and saved variables are replaced, and a string that is exactly `${scope}` becomes the scope object (the activation routes take it nested). Choose fixed message, command, purchase and causal IDs so every run is the same. An optional top-level `"externalEffects": "held"` starts the world without its external-effects consumer, so every tool call an actor makes stays queued; the default, `"consumed"`, runs them. A file with unknown keys is refused before the world starts; an unknown variable fails its step.

```json
{
  "scenarioVersion": 1,
  "description": "The keeper has answered one message.",
  "steps": [
    { "as": "owner", "post": "/v1/runtime/conversations/create", "body": { "version": 1, "tenantId": "${tenantId}", "worldId": "${worldId}", "timelineId": "${timelineId}", "spaceId": "${spaceId}", "actorId": "fixture.keeper" }, "save": { "session": "sessionId" } },
    { "as": "owner", "post": "/v1/runtime/talk", "body": { "version": 1, "tenantId": "${tenantId}", "worldId": "${worldId}", "timelineId": "${timelineId}", "spaceId": "${spaceId}", "sessionId": "${session}", "messageId": "hello-1", "text": "hello" } }
  ]
}
```

`apps/runtime/test/dev-world-scenarios.journey.postgres.test.ts` (per PR, in `test:db`) starts each fixture scenario through the command, reads its state through `@clockgrove/client`, revokes the `grants` scenario's grant; reads the `approvals` state twice 2.5 s apart (the same both times), approves its pending call and finds the call run and the turn answered, marks its uncertain one done, then configures one more heartbeat call through the protocol and denies it; and starts `conversations` twice with one seed to compare the state.


## Local world clock

A world `pnpm dev:world` starts (issue 679) is born with its clock paused: the timeline's clock policy is `running: false` until a `ResumeWorld`, and the fixture pack decides once a simulated day at 1x, so on its own the world does not change. The ready line says so, `"clock": { "running": false, "advance": "<origin>/v1/runtime/clock/advance" }`, and a client's tests move it on command.

`POST {origin}/v1/runtime/clock/advance` takes the owner credential as a bearer (grant `runtime:world-clock`) and a JSON body `{ "tenantId", "worldId", "timelineId", "spaceId" }` (the ready line's `scope`) with exactly one of `spanMs`, a positive integer of simulated milliseconds past the space's current time, or `throughMs`, the absolute simulation time to reach. It moves that one space's partition through the clock's own path: the trusted due-work `world.advance` steps through the alarm runs due before the target, one deadline per transaction, then settles lazily to the target (`PostgreSqlCommandOwner.advanceBy`, `apps/runtime/src/world-commands.ts`). Each space has its own partition and simulation time, so the other spaces of the world stay where they were; a client advances each entry of the ready line's `spaces` it watches. The route is `apps/runtime/src/local-clock.ts`; it runs in the space owner (`SpaceDO.advanceLocalClock`) as one mailbox entry. So it writes the same journaled events the running clock would, and each step reaches the scene fanout as it commits, as in the alarm's activation; nothing writes to the database directly.

It answers 200 `{ "simulationTime": "<decimal>", "revision": "<decimal>", "commands": <n>, "complete": true | false }`. One request runs at most 32 due-work commands (`LOCAL_ADVANCE_MAX_COMMANDS`, a decision: an advance of 16 inputs, the most one step takes, measured a median of 350 to 363 ms in [Runtime budgets and load curves](#runtime-budgets-and-load-curves), so 32 take about 12 s, well within the space mailbox's 30 s request deadline); `"complete": false` means the span held more work, so advance again. It refuses `400 invalid_clock_advance` (a body it cannot read, neither or both of `spanMs` and `throughMs`, or one that is not a positive integer), 401 for the credential, `403 authorization_refused` for a principal without the clock grant (the player), `404 space_not_found`, and the owner mailbox's 503 codes with `retry-after`. A 503 `owner_mailbox_timeout` does not mean nothing moved: the entry runs on and may still commit. Repeating a `spanMs` advance after it moves the space twice; repeating a `throughMs` advance is safe, since a space already at its target answers `"commands": 0`. A world whose `PROVIDER_ENVIRONMENT` is not `local`, that is every deployed world, answers `404 local_clock_unavailable`; the Worker entry checks it before anything is composed and the space owner checks it again.

Advancing is deterministic: the same pack, `--seed`, scenario and advances give the same revisions and simulation times, as long as the clock stays paused. `ResumeWorld` and `SetClockPolicy` (through `/v1/runtime/commands`, with the owner's clock grant) still run the clock at a rate on wall time, which is not repeatable.

`apps/runtime/test/dev-world.journey.postgres.test.ts` (per PR, in `test:db`) starts the world twice with one seed, connects `SceneProjectionClient` with the player credential, advances one simulated day with the owner credential, receives the patches and compares the two runs' revisions; the player is refused the advance. `apps/runtime/test/cloudflare-entry.test.ts` checks that a production environment answers `404 local_clock_unavailable`.


## Proactive delivery configuration

The existing authenticated activation configure route accepts optional
`configuration.delivery: {"urgency":"normal","quietHoursBehavior":"delay"}`.
It asks the compiled producer to request private delivery of that activation’s
committed actor reply. Omitting the field preserves ordinary activation behavior.
The source session must belong to the authenticated participant and canonical actor.
Coalesced wakes share the admitted leader’s immutable delivery intent.

Recipient-owned consent is configured with authenticated
`POST /v1/runtime/deliveries/consent`. It defaults off, per actor and world timeline,
and contains recipient timezone, quiet hours and lifetime message-unit capacity.
The existing observe grant, conversation privacy ceiling and own session participation
are required; the recipient is resolved from the bearer identity. There is no CLI
consent command.
A wake never grants consent. The native
`apps/runtime/test/proactive-delivery.journey.postgres.test.ts` journey demonstrates
the configured producer through the real actor owner and PostgreSQL.

Delivery is recorded before activation settlement. Retrying uses the historical
receipt and stable activation key, without another reservation or sink write.
Actor activation alarms automatically resume delayed proactive deliveries. Each
callback persists a successor before work and reads pending deliveries from
PostgreSQL, so owner interruption does not lose the request. Dispatch rechecks
current consent, membership and recipient-local quiet hours. Repeated callbacks
reuse the original reservation and sink receipt. Ordinary response governance and
the combined browser/CLI/fake proof are described in the [channel protocol](../protocols/channels.md). No
external messaging provider is configured.

For example, POST this JSON with the member's existing authenticated HTTP client
to `/v1/runtime/deliveries/consent`:

```json
{
  "version": 1,
  "tenantId": "tenant-id",
  "worldId": "world-id",
  "timelineId": "timeline-id",
  "spaceId": "space-id",
  "actorId": "actor-id",
  "sessionId": "session-id",
  "consent": {
    "enabled": true,
    "timezone": "America/Los_Angeles",
    "quietHours": { "startMinute": 1320, "endMinute": 420 },
    "budgetLimit": 20
  }
}
```

These example policy values opt in to at most 20 lifetime delivery units and quiet
hours from 22:00 to 07:00 in the recipient timezone. Set `enabled` to false to
revoke consent. Changing policy increments its version; pending requests recheck
that version before dispatch. Lowering capacity below already reserved units is
refused. A wake cannot choose another recipient or bypass that policy.


## Internal external-effects recovery

Issue 165 part 4 adds an internal typed consumer for already-admitted effect intents;
the local configured research composition activates it on the existing Queue path. See the
[MCP execution boundary](../protocols/mcp.md#internal-queue-execution-boundary-delivery-part-4).
Part 5 adds privileged internal global, world and installation kill-switch storage
and fresh canonical admission. Part 6 connects the local configured consumer, encrypted
arguments/results and durable actor tool loop. There is no public switch endpoint;
operators still use the privileged internal procedure below. Hosted activation remains guarded. See the [canonical admission boundary](../protocols/mcp.md#internal-canonical-read-admission-delivery-part-5).

For an emergency stop of the internal execution boundary, an operator with the
privileged admission connection calls `PostgreSqlMcpReadAdmission.setSwitch(target, true)`.
The target is `{scope: "global"}`, `{scope: "world", tenantId, worldId}`, or
`{scope: "installation", tenantId, worldId, timelineId, installationId}`. A global
fence covers every tenant; a world fence covers all its timelines. These rows have
no ordinary runtime privilege. For example, the equivalent privileged global SQL is:

```sql
INSERT INTO clockgrove.mcp_read_switches(scope,disabled) VALUES ('global',true)
ON CONFLICT(scope,tenant_id,world_id,timeline_id,installation_id)
DO UPDATE SET disabled=excluded.disabled;
```

Commit the change before checking the next admission. Both new reservation and the
fresh pre-execution check observe the fence; a refused new intent records
`kill_switch`. Calls already sent require the existing result/uncertainty reconciliation
below. Re-enable only deliberately, using `setSwitch(target, false)`; never erase
intents, attempts or capacity to clear a fence. This procedure changes admission fences; it does not configure adapters or establish hosted egress safety.

For an internal fixture execution, read `effect_intents` and `effect_attempts` using
the complete tenant/world/timeline/effect identity under authorized database access.
For a conflicting admission retry, also read `mcp_read_retry_refusals` with that
same scoped effect identity. Its reason and presented identity hash explain the refusal;
repeated identical conflicts share one receipt and leave the original effect unchanged.
The intent links actor, principal, run, call, grant, policy version and argument hash;
the attempt links disposition and encrypted result reference. Content belongs in
scoped encrypted artifacts, never queue bodies or error text. A terminal attempt can
be reconciled into its intent without invoking the adapter. A started attempt remains
explicitly in flight: do not reset it to pending or create a replacement identity to
retry the same call. Investigate and record a justified terminal outcome, including
uncertainty when the response cannot be recovered. Queue redelivery alone cannot
establish whether an interrupted server call finished.

The existing physical Queue retry/dead-letter path will handle thrown consumer failures
when composition is connected. External-effects source-row DLQ diagnostics and automatic
actor notification are not delivered in this part. Do not treat a passing fake-adapter
PostgreSQL proof as hosted delivery or end-to-end actor research evidence.


### Reading a research call

In browser chat, a queued call shows “Using tool”. A final `[tool:<callId>]` citation offers
“Why? Tool evidence”. The existing run-inspector grant and privacy ceiling govern that read;
an ordinary chat participant gains no inspector access by receiving a citation. The inspector
shows the message/run and structured call, grant, effect and protected-result identifiers,
status and Queue latency. Use those identifiers with the scoped effect ledger query described
above. Protected payload text stays behind the existing session-participant and category checks.

Configure local research only through trusted runtime composition: an isolated privileged
canonical client, the normal encrypted artifact store, safe pinned network port, retained
installation-owned adapter and `external-effects` Queue publisher. The ordinary runtime SQL
role receives no ledger or installation mutation privilege. Do not substitute global fetch,
a plaintext artifact store, a per-call reopened credential provider or an inline MCP call.
Maintain the configured per-turn step/call/cost bounds. Unknown observed costs are reported
separately from reservations and known cost totals.

A started attempt is lost only when its executor is gone: the executor writes the attempt's
`heartbeat_at` every 15 seconds (`ATTEMPT_HEARTBEAT_MS`, `research.ts`) from its claim until its
completion is written, and the sweep reconciles an attempt only when neither its last heartbeat
nor, if it never beat, its `started_at` is within 60 seconds (`ATTEMPT_RECONCILIATION_MS`, four
beats). The sweep's terminal write rechecks that lease under the intent lock a heartbeat also
takes, in the same statement as the outcome (`PostgreSqlEffects.complete`, `leaseExpiredMs`), so a
beat that commits after the sweep judged the attempt stale leaves it started for its executor. A
slow write or a slow persistence under database contention therefore completes as it ran. Trusted composition may shorten the beat with `attemptHeartbeatMs` (tests use it); composition
refuses a value that is not a whole number of milliseconds above 0 and at most 15 seconds, and the
60-second window is fixed. The attempt guard accepts a heartbeat only on a started attempt, only forward and never past
the database's own clock. A sealed result can be reused; an absent result becomes
`tool_uncertain`. Never clear the effect to retry it. Queue retry and sweep recovery resume
canonical work; physical DLQ inspection remains an operator action. The browser's 180-second
presentation wait preserves its pending message on expiry, so reopening can read or resume it.


### Recording an uncertain-write finding

Issue 166 part 4 provides the internal
[resolution ledger](../protocols/mcp.md#internal-uncertainty-resolution-issue-166-part-4).
The local operator effect controls now expose this ledger through authenticated HTTP and the browser. Ordinary runtime SQL cannot write the ledger; a model proposal or supplied principal identifier grants no authority.

1. Locate the intent and attempt by the complete tenant/world/timeline/effect address.
   Confirm the attempt is terminal `uncertain`. If its intent has not settled, use
   `PostgreSqlEffects.reconcile(address)` first; this reads the recorded result and
   never invokes transport. Do not resolve a still-started attempt by guessing.
2. Check the provider through the operator's authorized channel. Determine whether the
   external write completed (`done`) or failed (`failed`). If that cannot be established,
   leave it unresolved. Keep credentials and provider content out of resolution metadata.
3. After authenticating the operator and checking their current scoped authority, trusted
   composition calls `PostgreSqlEffectResolutions.resolve({ ...address, attemptId,
   resolvedBy, disposition })`, where `disposition` is `done` or `failed`. Supply the
   exact attempt and the stable operator principal, not the actor/model identity. Read
   the returned canonical record to confirm attribution and database timestamp.
4. Keep the original intent and attempt unchanged. Repeating the identical finding returns
   its existing record; a conflicting finding refuses. Resolution creates no new dispatch
   and does not reset unknown cost or release reserved capacity.

Do not reset an uncertain attempt, replace its identity manually or redeliver it to force execution. A safe retry requires declared application/provider idempotency, a fresh exact human approval and a separately recorded call/effect. The default declaration `none` refuses retry.


## First-party world MCP connection

The first-party `/mcp` endpoint uses the member's existing world authority. It is
separate from the outbound remote installation procedure above. It authenticates by a
token from one of the world's trusted issuers, like every other request (see
[Trusted issuers](#trusted-token-issuers) above); the engine issues no MCP credential and
shows no consent screen. Talk stays on the ordinary session path.

### Configure the service

1. Configure the world's trusted issuers (`TRUSTED_ISSUERS`) and identity links as for
   any client. An MCP client's token must carry an audience the issuer is trusted for.
2. Deploy sets `RUNTIME_ORIGIN` to `https://<domains.runtime>`; the MCP resource is
   `RUNTIME_ORIGIN` + `/mcp`. Without it, `/mcp` answers 503 `mcp_unavailable`. A local
   world binds none, so its `/mcp` answers 503; `pnpm dev:world` relays no MCP. Route `/mcp` and `/.well-known/oauth-protected-resource[/mcp]`
   to the runtime. Do not forward the MCP URL to an outbound installation.

No configuration adds a member, identity link, world persona or grant. The linked member
must already hold each observe, inspect, command, clock or operator grant needed.

### Connect

Point a current stateless MCP client at `https://YOUR_ORIGIN/mcp`. An unauthenticated
request returns a Bearer challenge naming
`https://YOUR_ORIGIN/.well-known/oauth-protected-resource/mcp`. That document lists the
world's trusted OIDC issuers as `authorization_servers`; a client that runs OAuth signs in
there (the issuer's own sign-in and consent, outside the engine) and sends the resulting
access token. A client supporting explicit bearer authentication sends
`Authorization: Bearer <token>` on every exchange, where the token comes from the game's
or the world's identity provider. Tokens are short-lived; the client fetches a fresh one
when it expires. Do not put a token into a URL, tool argument, connection transcript or
committed file. For a programmatic client using the repository's current SDK:

```ts
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
const client = new Client({ name: "owner-client", version: "1.0.0" });
await client.connect(new StreamableHTTPClientTransport(new URL(resourceURL), {
  authProvider: { token: async () => game.token() },
}));
const tools = await client.listTools();
await client.callTool({ name: "world_directory", arguments: { version: 1 } });
await client.close();
```

A current client negotiates the SDK's stateless protocol (`2026-07-28`); a 2025-era
client (`2025-11-25`) is served statelessly too, with no session id, so it must not rely
on a retained session, the GET stream or server-to-client requests. Tool calls need strict application envelopes, and `command_submit`
uses the canonical typed command envelope documented in
[world commands](../protocols/runtime-world-commands.md). Why shows the MCP channel,
named by the verifying issuer; inspector grants still govern command and run receipts.

### Limits and revocation

Principal-wide limits are 60 MCP exchanges and 240 input-work units per database UTC
minute, across tokens/connections/worlds. A request reserves one unit plus one
per started 4 KiB; raw requests cap at 128 KiB, arguments at 64 KiB. These engineering
bounds cover request work. The exposed physical/control commands invoke no model;
there is no Talk or newly billable remote operation. Future billable tools require
separate worst-case monetary reservation before dispatch.

The engine stores no MCP credential. To stop a member's access, revoke the principal,
membership or identity link, which refuses the next exchange, or stop the issuer from
issuing tokens; a token already issued stops at its expiry. To disable `/mcp` entirely,
remove `RUNTIME_ORIGIN`. Already accepted commands retain their ordinary committed
receipts; revocation does not undo history.

### Local proof

The focused `world-mcp-public.postgres.test.ts` drives test-issuer tokens through the
production Worker and native owners with PostgreSQL and a real SDK client. It includes
foreign-scope/private-data attacks, current grants, trusted persona/channel/root
attribution, Why and revocation. These are fixture-only local proofs; hosted deployment
and published-head quality remain separate evidence.

### Human effect controls (issue 166, part 5)

The internal `effect-controls.ts` composition must be supplied a trusted human
session verifier and current call admission. Never supply a principal from request
JSON, a model answer or tool content. Reconstruct scope from canonical records, check
current membership and grants on every action, then expose only the permitted preview.
Unavailable authentication or revoked authority refuses every action. Missing encrypted
artifacts or mismatched hashes refuse previews and approval; denial and revocation remain
available without a valid preview.

For an uncertain write, the operator first checks the provider using its own authorized
operational surface. Read the scoped unresolved record, then record `done` or `failed`
through the control boundary. The ledger attributes the finding to the authenticated
operator and retains the original uncertain attempt. Conflicting findings refuse;
repeating the same finding recovers the original record. This action sends no write.
A retry must use the separate safe retry control, with declared application/provider idempotency and a fresh exact approval with new call/effect identities.

The final local integration provides `/v1/runtime/effects/` POST controls. Open the
world's approval view using an authenticated session; inspect the exact arguments before
approving, denying or revoking a pending call. For uncertainty, open the operator view,
check the provider independently, and choose done or failed. The resolve request carries
the full scope, effect and attempt IDs, disposition and command ID; the server supplies
the authenticated resolving principal. A repeated matching resolution returns the
original finding; a conflicting finding refuses. Neither action clears the uncertain
record or sends the original call again. See [governed writes](../protocols/mcp.md#governed-writes-and-human-controls-issue-166-final-integration).

The world owner names who approves the protected writes that route to an operator (an actor's
proactive call): bind `WORLD_APPROVER` to `{"principal":"<principal id>"}` or `{"role":"<role>"}`,
from the world's `runtime.json` `approver` (issue 359). Each id has the grammar of every principal
and role id: a non-empty string without outer whitespace. The approval goes to that principal, or
to the one current operator holding that role, and only while they are a current operator member
(`runtime:world-operate`, the `conversation` category); with no such operator the call is refused
`approval_revoked`. With the binding absent, or a role that two or more current operators hold,
such a call is refused `approver_unconfigured` and no approval is requested; it never goes to an
arbitrary operator. Any other value refuses the composition. A member who holds the capability's
grant and asks directly, including an operator's retry of an uncertain call, still approves their
own call.

If a pending call loses its grant, installation, binding or membership, restore no authority
merely to approve it: allow canonical refusal/recovery to finish it. Approval expiry is ten
wall-clock minutes by default. Pending-wait sweeps and human decisions resume the existing
turn, without another approval decision by a model. Hosted MCP activation remains disabled.
