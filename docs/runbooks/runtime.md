# Runtime runbook

`apps/runtime` combines the Worker, WorldDO, SpaceDO, ActorAgentDO, Workflows and Queues over
the PostgreSQL journal. Local tests run production Worker and Durable Object adapters in workerd
(Miniflare) with disposable PostgreSQL 18.x and pgvector 1.0.x or 0.8.6+.
See [Staging evidence](#staging-evidence) for Cloudflare checks.

## Request admission

For guest talk, expect `talk_load` alongside the guest save on a cold thread. The same statement reads the current route, participant recovery list and installed policies. On the ordinary path there is no separate initialization transaction or first key lookup. An initial key is inserted inside begin. If another session creates it first, expect one reload and reseal. After hearing, one `talk_begin` binds the session, stores the encrypted inputs and leases the accepted turn. A duplicate can read back the original inputs and receipt. For a newly leased guest turn, expect the scene fields, declarations, history window, heard claims, document candidates, recall state, standing configurations, completed self results and actor revocations in the begin result. Separate reads can indicate recovery, a stale retry or history sealed under an older key. Count memory retrieval separately. For ordinary lexical retrieval, look for one statement containing `actor_memory_access`, `turn_exact_candidates` and `turn_retrieval_candidates`. Its connection starts alongside a warm begin. A cold owner searches after begin. Plan questions use that connection too. Ordinary episode and belief matches include `actor_memory_facts` and `actor_memory_grounds`. Vector ranking, scoped sources, quiet stances, guesses, withholding rules and newly admitted document versions can require further reads. The owner sends only document IDs and versions as hints. Check the current version and timeline policies on a miss. Check the manifest for `retrieval_unavailable` if the read failed. Expect one `talk_ready` with a publication payload for the encrypted prompt, run, steps, context manifest and claim. Expect referral_dispatched and referral_checked together at guest publication. An accepted guest turn without a decision still needs judgement on recovery. For ordinary guest replies publication reserves and admits the first step at its measured or policy ceiling. Look for the live call binding in this transaction unless a webhook must first approve it. A prebound live request checks the running step and lease again before sending. Scene reference decisions can require a running attempt before measurement. An outdated prompt epoch or key version prevents publication and triggers fresh preparation. A session deletion or actor death during claim prevents first-step admission.

Run `pnpm run test:one apps/runtime/test/talk-wire.journey.postgres.test.ts` to check both cold and warm models-off calls. The first shadow transaction follows responder dispatch and uses the day length from the loaded policies. Compare the full call totals separately from the two warm waits through dispatch. The full count includes the place and all answer checkpoints.

A conversation turn moves from `accepted` directly to `model_running` when its owner claims it. The run and context manifest are durable at this boundary. To investigate an interrupted turn, compare the fiber’s lease epoch and run ID with the [recovery protocol](../protocols/conversation-fibers.md). The owner uses the prepared prompt directly on the first model step. Expect a prompt lookup after a tool result or for an independent reader. For a measured model request or a turn awaiting a referral or authored decision, look for the reservation form of `talk_ready` after the claim if the model is needed. An `outdated` result means an undo or media deletion changed the prompt epoch. Look for a replacement run under a higher lease with no step reservation on the stale attempt. On success the statement fences the session and lease and reserves and admits the step together. After a second invalidation, expect an abandoned run and an open fiber. Resend the same message ID to rebuild from current inputs. If undo ended the conversation, expect a failed turn instead. Recovery after reservation and tool continuations use separate checkpoints. The space’s hook still runs before dispatch.

A world's protections live in its own Worker; its deploy owns no zone-wide rule. Every request,
after a CORS preflight is answered and before any route, passes `request-admission.ts`:

- **HTTPS only.** A hosted Worker (any `PROVIDER_ENVIRONMENT` but `local` and `ci`) refuses a
  plain-HTTP request on every host it serves, a CORS preflight too, with
  `403 {"error":"https_required"}`.
- **Request budget.** The `REQUEST_LIMIT` Workers Rate Limiting binding holds the world's
  `budgets.requestsPerMinute` over 60 seconds. Each request spends one unit under the caller's key, prefixed
  with the Worker's `RUNTIME_ORIGIN`: `sub:<iss> <sub>` from a verified bearer or the
  guest issuer's verified `arguments.token` on guest MCP, else `ip:<cf-connecting-ip>`, so a forged
  or invalid token spends its sender's address budget, never the subject it names. An exhausted
  budget answers `429 {"error":"rate_limited"}` with `retry-after: 60`. Each world has its own
  namespace and key prefix, so worlds never share budgets, and players behind one address are counted apart.
  Cloudflare counts per location, so the limit is approximate. `pnpm dev:world` counts the
  same way, 60 requests a minute unless `--requests-per-minute` raises it.

To size anonymous traffic separately, set `budgets.addressRequestsPerMinute` in the world's
environment file (1 to 10,000) and deploy. This publishes `ADDRESS_REQUEST_LIMIT`. Without it,
address keys use `budgets.requestsPerMinute`. Count the peak starts and joins without a token
behind the busiest shared address in one minute, plus discovery, retries and other anonymous
calls. Locally, use `pnpm dev:world --address-requests-per-minute <count>`. Allow headroom for those bursts within what the world can serve from one unverified
source. Set the player limit for one active player. Verified guest calls share that player's
counter across MCP and guest routes. Missing, forged and expired tokens spend the address limit.

To give one program a higher budget, set `budgets.relay` in the world's environment file, for example
`{"issuer":"https://game.example","subject":"storyteller","requestsPerMinute":240}`.
Name a trusted issuer and the exact subject of the program's token. On guest `/mcp`, send it as
`Clockgrove-Program: <token>` without `Authorization`. The same verified relay shares its budget
across guest and bearer requests. Choose a limit above
`budgets.requestsPerMinute` and at most 10,000. Deploy to publish the separate
`RELAY_REQUEST_LIMIT` binding. Only that verified identity spends this budget. Other callers at the
same address keep the usual limit. The setting grants no access to the world.

## Trusted token issuers

The engine authenticates; it signs no one up or in. The game's app signs players in
with any provider and hands the client a short-lived token. The runtime checks it, maps
(issuer, subject) to a principal and authorizes.

**Configure issuers.** `TRUSTED_ISSUERS` is a JSON list of every issuer a world trusts. A world's
environment declares it (`authentication.trustedIssuers`); deploy writes it to the Worker.

```json
[
  { "kind": "oidc", "issuer": "https://login.example-game.com", "audience": "my-world" },
  { "kind": "shared-key", "issuer": "https://api.example-game.com", "audience": "my-world" }
]
```

| Kind | Behavior |
| --- | --- |
| `oidc` | An https OpenID Connect issuer. The runtime reads `jwks_uri` from `<issuer>/.well-known/openid-configuration` and verifies RS256, PS256, ES256 or EdDSA. An unseen key ID refetches the key set (at most every 30 s), so rotation needs no redeploy. Fetches happen once per isolate, abort after 5 s, and refuse a discovery document over 64 KiB. A failed discovery retries at most every 30 s, meanwhile refusing tokens as client-retryable `issuer-unavailable`. |
| `shared-key` | A game backend minting HS256 tokens. The key is in the secret `TRUSTED_ISSUER_KEYS`, a JSON object from issuer to a base64url key of at least 32 bytes. Deploy stops when a `shared-key` issuer has no key. |
| `test` | The built-in test issuer, keys inline. Honored only when `PROVIDER_ENVIRONMENT` is `local` or `ci`. |

With no issuer configured, any entry invalid, or invalid identity configuration (logged as
`identity_configuration_unavailable`), the world refuses every request.

**What a token must carry.** `iss` naming a configured issuer, `aud` equal to its `audience`, `sub`,
and `exp` in the future (no clock tolerance). It must be signed (`alg: none` is refused) and at most
8 KiB.

**Who the token is.** (issuer, subject) is looked up in `clockgrove_management.identity_links`. An
unlinked pair is refused. Membership, persona, roles and grants come from the engine's records, never
from the token.

**Link a further identity.** `POST /v1/identity-links` with `Authorization: Bearer <a token of the
linked identity>` and body `{ "tenantId", "worldId", "timelineId", "spaceId", "token": "<a token of
the new identity>" }`.

- The bearer's membership must hold `runtime:identity-link`. No role, owners included, holds it by
  default. The new identity always joins the bearer's own principal.
- Both tokens must pass every check; the runtime records `linked_by_issuer`, `linked_by_subject` and
  `linked_at`.

| Answer | When |
| --- | --- |
| 201 `{ "linked": true }` | linked |
| 403 `authorization_refused` | the bearer lacks the grant, or is a service |
| 403 `identity_link_service_token` | the token to link comes from a service issuer |
| 401 `membership-banned` | the bearer's membership is banned |
| 409 `identity_already_linked` | the pair is linked to anyone, even if revoked |
| 401 `link_token_refused` (with `reason`) | the second token is refused |

Nothing re-points an existing link. Revoking a link sets its `revoked_at`.

**Service callers.** A game backend calls with its own token, never a player's. An issuer marked
`"callerKind": "service"` (default `"person"`) vouches only for service Callers; no claim changes
the kind.

```json
{ "kind": "shared-key", "issuer": "https://backend.example-game.com", "audience": "my-world", "callerKind": "service" }
```

A game minting both kinds names two issuers. A service has its own linked principal and membership
grants, and safety rules read its facts as a person's.

**Hosted owner.** Deploy links `authentication.testOwner` (`shared-key`, `TRUSTED_ISSUER_KEYS`)
with owner grants (`apps/runtime/local/hosted-fixture.ts`). Only staging’s `worlds/fixture`
first space adds missing fork permissions (`runtime:world-author`, `private_cognition`) to active
memberships of that owner. `pnpm test:cloud` reads status via `@clockgrove/client` with a
30-second owner token, then expects 401 (local proof in
`apps/runtime/test/owner-journey.journey.postgres.test.ts`).

**Tokens are never kept.** No token or ticket is stored, journaled or logged
(`apps/runtime/test/token-secrecy.postgres.test.ts` checks every table and console line).

**Roles.** A Caller is `owner` when its membership holds `owner` or its `role` fact (mapped from the
issuer's `claims.role`) is `owner`. It is `player` when that fact is `player`. The owner list wins
over a `player` claim; an actor membership takes no role from a claim; other values are ignored. A
claim grants no grants. Features the database guards on a stored `owner` role (purchases, usage
webhooks, MCP installations) still need `owner` in the membership.

**Bans.** A ban is a membership with `banned_at` set (also a revocation, by the
`world_memberships_ban_revokes` CHECK). The caller check returns a banned row with no roles or grants,
so callers must rule the ban out first. Every request and ticket exchange then answers 401
`membership-banned`, whatever the token; an open stream closes with `disconnect/unauthorized` at its
next delivery. The SDK treats it as final.

**The Caller.** Past the edge, code sees `Caller` (`@clockgrove/contracts`): principal, identity,
membership, persona, roles, grants, ceiling, verified facts, authentication (`{ "method":
"issuer-token", ... }` or `{ "method": "system" }`) and kind (`person`, `service`, `system`). Authority
decisions record kind and authentication, never facts or token. Engine-started work records `system`;
a queued tool completion acts as `system` for the same principal.

**Claim mapping.** An issuer entry maps engine facts to its claim names with `claims`:

```json
{
  "kind": "oidc",
  "issuer": "https://login.example-game.com",
  "audience": "my-world",
  "claims": { "ageVerified": "age_verified", "region": "country", "media": "game_media" }
}
```

The facts are `ageVerified` (boolean), `region`, `role` (non-empty strings) and `media` ([media
kinds](../protocols/settings.md)). A fact is verified only when its claim is present with that type. Engine rules read only facts, so a provider change changes only the mapping.

**Safety rules require claims.** `SAFETY_RULES` is a JSON list of rule names. Hosted environments
declare it as `authentication.safetyRules`; `pnpm dev:world` takes `--safety-rule <name>` per rule.
Rules check verified facts before any model call.

- A covered request without every needed fact answers 403 `{ "error": "safety_claim_missing",
  "rule", "claim" }`.
- An unknown or repeated name, or a non-list setting, answers 503 `safety_rules_invalid` to every
  request a rule could cover.

| Rule | Covers | Needs |
| --- | --- | --- |
| `adults-only-free-text-chat` | Say (`/v1/runtime/say`), Talk (`/v1/runtime/talk`) and `/v1/runtime/conversations/create`. A player without the fact still watches (tickets, scene stream) and keeps list, read, title, archive, delete, turn status and cancel. The interaction card's Talk is disabled (`conversation_not_permitted`). | `ageVerified` true |

Proved in `apps/runtime/test/adult-chat.journey.postgres.test.ts`. The operator owns, before launch,
age assurance stronger than a typed birth date, deleting confirmed under-13 accounts' data, regional
sign-up blocks and the privacy policy. See also the
[AI disclosure](../protocols/conversations.md#ai-disclosure) and [stated minors](#moderation-cases).

**Pass a token.** HTTP requests send `Authorization: Bearer <token>`. For the scene stream
(`GET /v1/projection`), a client first posts the token to `POST /v1/connection-tickets` with body
`tenantId`, `worldId`, `timelineId`, `spaceId`.

- Under `runtime:world-observe` it answers 200 `{ "ticket", "expiresAt", "expiresInMs",
  "authenticationExpiresInMs" }`: a signed ticket for that scope, lasting 30 s, never past the token.
- The client opens the stream with subprotocols `clockgrove.scene.v1` and `clockgrove.ticket.<ticket>`.
  Native clients use the same path.
- Once the token expires, the stream's next delivery is `disconnect/authentication_expired` (close
  1008). The SDK reconnects with a fresh token 5 s before, and at once on that disconnect.

**Client origins.** `CLIENT_ORIGINS` is a JSON list of exact browser origins. Hosted environments
declare it as `authentication.clientOrigins` (https, or http on localhost); `pnpm dev:world` takes
`--client-origin <origin>`.

Preflights allow `GET, POST, OPTIONS` and headers `authorization`, `content-type`,
`x-correlation-id`, `traceparent`, `mcp-protocol-version`, `mcp-session-id`, `last-event-id`, cached 600 s.
Credentials are never allowed. Requests with no or another Origin are answered on the token alone,
without CORS headers; `/mcp` refuses such browsers.

**Refusals.** A refused token answers 401 `{ "error": "authentication_refused", "reason" }`, one of
`malformed-token`, `unsigned-token`, `unknown-issuer`, `invalid-signature`, `wrong-audience`,
`token-expired`, `token-not-yet-valid`, `unmapped-identity`, `issuer-unavailable` or
`membership-banned`. The scene stream refuses a missing, foreign-scope or invalid ticket as
`invalid-ticket`, a lapsed one as `ticket-expired`, and one whose link was revoked as
`unmapped-identity`. A guest token whose private world no longer exists answers 410
`{ "error": "world-gone", "reason" }`.

Local worlds and tests use the built-in test issuer ([development runbook](development.md#trusted-issuers)).

## Placement and authority

### Authenticated world commands

`POST /v1/runtime/commands` takes a strict version-1 envelope: the four `RuntimeScope` IDs,
decimal-string routing and authority epochs, and `command: encodeCanonicalNode(CommandEnvelope)`.
The canonical-node `WorldCommandResult` answers 200 committed, 409 kernel refusal, 403 authorization
refusal, 401 authentication refusal. `durable_state_corrupt` means stored state failed verification;
`world_command_failed` and `owner_unavailable` are server or configuration failures,
`database_unavailable` a PostgreSQL outage. See the
[world-commands protocol](../protocols/runtime-world-commands.md).

| Action | Grant |
| --- | --- |
| physical commands | committed world participation and `runtime:world-command` |
| `PauseWorld`, `ResumeWorld`, `SetClockPolicy` | `runtime:world-clock` |
| `surface.repair` | `runtime:world-repair` |
| fork the live timeline ([timelines](../protocols/timelines.md)) | `runtime:world-author` and a `private_cognition` ceiling |

Grant these in the member's `clockgrove.world_memberships.grants`.
`runtime:world-author` is never an owner default. Workspace administration, `runtime:no-op` and
caller authority fields cannot substitute. Tenant members get `409 world_not_ready` before readiness;
unauthenticated callers and outsiders learn nothing about readiness.

- The Worker calls the [place's](../protocols/places.md) SpaceDO. Owner route names survive runtime
  replacement.
- A success follows the PostgreSQL commit of receipt, authority decision, events, partition state and
  schedules. Each persistence invocation owns one connection and always cleans it up.
- Both epochs fence undecided commands against the partition's durable epoch. An exact decided retry
  returns the stored outcome even after an epoch change. Changed bytes under an existing command ID
  are refused.
- `complete: false` leaves a bounded continuation. Only trusted owner work resumes it; public commands
  cannot choose chunk IDs.
- Restart or local-storage loss rehydrates state, schedules and named random state from PostgreSQL,
  which wins over local disagreement. Corrupt durable state fails closed as a server integrity failure.

### Physical owner mailbox

SpaceDO admits all partition work through one mailbox (`apps/runtime/src/mailbox.ts`), in the
order they came, except that clock work lets waiting acts, and client entries before them, go first; a
[hand-over](#where-owners-run) keeps its turn. Reads never hold up clock work. Route and
authorization checks run before enqueue, so a refused request never occupies it. Each entry carries
its kind, enqueue order and time, deadline and start time, plus:

| Entry | Also carries |
| --- | --- |
| client command | scope, command ID, request ID, correlation ID, route epoch |
| continuation resume, inspection | scope, request ID, correlation ID (no route epoch) |
| catch-up step | its Workflow's `applicationRunId` as request ID |
| alarm, alarm reconciliation | kind only; one runs at a time and reads its scope inside |

Mailbox order is admission order only; PostgreSQL assigns canonical order at commit.

- **Place batches.** A live place's client act, once stepped into its
  [live world](../../packages/kernel/docs/live-world.md#a-live-world) (`PostgreSqlPlaceJournal`),
  frees the lane, keeping its slot and deadline until its batch commits. All but
  referee acts and confirmations batch. Clock steps free it during writes. The write connection
  closes 1 s after its last batch.

- **Depth.** A client request beyond `maxDepth` client entries (active included) is refused 503
  `owner_mailbox_full`, as `admission` shows; `depth` counts all.
- **Deadline.** A client request still waiting after `requestDeadlineMs` is dropped with 503
  `owner_mailbox_expired` (no kernel call, no write). One already running answers 503
  `owner_mailbox_timeout` but runs on and may commit; its exact retry returns the stored receipt. If it
  then fails, the owner logs `world_owner_failed`.
- **Cancellation.** Only the deadline drop cancels. A started entry runs to its journal outcome,
  caller or not, and strands no successor.
- **Clock work** has no deadline and takes no client slot: a 503 from the engine's clock is
  false back-pressure. A request joins a waiting entry of its kind and target: one alarm,
  reconciliation per scope, and catch-up prepare and step per run wait at most.
- **Retry hint.** Every mailbox answer carries `Retry-After` and `retryAfterSeconds`.
- **State.** Depth, oldest age, active entry and admission state (`open` or `full`) live in memory
  (`mailboxState()`), never persisted; a replaced owner starts empty. Wait and service time are
  [metrics](#metrics).

The bounds are `SPACE_MAILBOX_BOUNDS`; the [load curves](#runtime-budgets-and-load-curves) measure
them.

| Bound | Default | Source |
| --- | --- | --- |
| `requestDeadlineMs` | 30000 | Decision: the 30 s idle bound of one kernel call (`WORLD_COMMAND_TIMEOUTS.idleInTransactionTimeoutMs`). Queue wait, statements (10 s each), lock waits (3 s each) and inline overdue steps add to it, so a healthy command can outlast it and answer `owner_mailbox_timeout`. Measured: not reached; a full mailbox's oldest entry waited 1.4 to 1.7 s. |
| `maxDepth` | 32 | Decision: a command runs at most 8 overdue steps inline (280 to 419 ms measured) and its catch-up ends within `CATCH_UP_BUDGET_MS` plus one step. Measured: 32 concurrent clients fill it unrefused; 48 is the first refused level. |
| `retryAfterSeconds` | 1 | Decision: the hint `world_catching_up` gives. Measured: a full mailbox frees about 24 entries a second (41 to 43 ms per command, p50). |

### Causal-chain inspector

[Rule firing inspector](../protocols/rules.md#inspect-a-firing).

`POST /v1/runtime/causal-chain` takes `{ schemaVersion: 1, tenantId, worldId, timelineId, spaceId }`
plus exactly one entry, and returns the application inspector's view as a canonical node (see the
[journal runbook](journal-replay.md#causal-inspector)):

| Entry | View |
| --- | --- |
| `commandId` | `CausalCommandView` (`inspectCommand`) |
| `eventId` | `CausalEventView` (`inspectEvent`): the event, its command, parent and child events, affected projection |
| `scheduleId` with `idempotencyKey` | `CausalScheduleView` (`inspectSchedule`): trigger, deadline, the consuming command and its events |

It needs committed participation in that scope, `runtime:world-inspect` (no other grant implies it)
and an `operator_evidence` ceiling. `PostgreSqlCausalInspector` checks both itself: an inspect-grant
caller without `operator_evidence` gets 403 and a `deny`/`authority-mismatch` row. Projection replay
is not offered over HTTP.

- **Scope.** Only a command whose events were committed in the requested space is found; one
  without events the caller may read answers 404.
- **Codes.** 200; 400 `invalid_inspection_request` (also a malformed `x-correlation-id`); 401
  `authentication_refused`; 403 `authorization_refused`; 404 `command_not_found`,
  `event_not_found` or `schedule_not_found` (unknown and foreign are one answer); 500
  `inspection_failed`; 503 `inspector_unavailable`, also while the canonical database is unreachable
  (no view, no audit row; retry). A schedule entry under a ceiling without `public_scene` is 403 and
  audited `deny`.
- **Audit.** Every authenticated, decodable request writes one immutable
  `clockgrove.inspector_accesses` row before answering: tenant, principal, world, timeline, space,
  command ID, time, and `allow` (`served`, `not-found`, `failed`) or `deny` (the reason, or
  `authority-mismatch`). Event and schedule entries record `subject` `event` or `scheduled-action`
  and an `entry_id`. Each traversal consumes one row/admission; public Why also audits linked commands. Undecodable operator requests (IDs over 1024 octets, a schedule `entry_id` over
  2100) and authentication refusals write no row; a denial naming no stored tenant writes none. If the row
  cannot be written, the request fails. The runtime role writes only through
  `clockgrove.record_inspector_access` and cannot read the table.
- **Retention.** Allowed and denied accesses and inspection outcomes survive branch retirement.
  Keep them until 90 days after the target world is deleted, or 90 days after access if no world
  resolves. Physical branch removal, world deletion and unresolved accesses redact admission
  space, command and entry details except fixed agent-runs operation tags.
  Scheduled snapshot maintenance calls `clockgrove.expire_inspections()` to drain due rows,
  skipping locked rows. It checks a one-second budget after each batch of up to 100 per table.
  Reads never run cleanup.

Public Why/flashback preserve observation scope/journal IDs; [64 KiB budgets](../protocols/shared-contracts.md#living-yard-observation-vocabulary)
bound audit inputs. Oversize returns unaudited 413 `invalid_inspection_request`.

**Other read routes.** Members only. [Policy binding inspection and retirement](../protocols/learning.md).

| Route | Grant and ceiling | Notes |
| --- | --- | --- |
| `/v1/runtime/scene`, `/entity`, `/why`, `/flashback`, `/flashback/marks`, `/viewed-space`; the `/v1/projection` connection | `runtime:world-observe`, `public_scene` | Inspect-only callers get 403. Public Why keeps its closed vocabulary and never exposes `CausalCommandView`. See [living-yard observation](../protocols/living-yard-observation.md). `/viewed-space` answers a `ChangeViewedSpace` follow disposition ([viewed spaces](../protocols/realtime-projection.md#viewed-spaces-and-follow-decisions)). |
| `/v1/runtime/influence`, `/v1/runtime/gift` | `runtime:world-command` | Influence proposes `resource.offer` (unbacked creation fails). Gifts use `object.give` on declared routes. |
| `/v1/runtime/conversations/*`, `/v1/runtime/talk` | observation, `conversation` category, a resolved persona | Need the `ARTIFACT_KEYRING` secret, else `503 conversation_unavailable`. Talk, `/turns/status` and `/turns/cancel` run in the session actor's `ActorAgentDO` ([turn fibers](../protocols/conversation-fibers.md), [conversations](../protocols/conversations.md), [interaction cards](../protocols/realtime-projection.md#interaction-cards)). |
| `/v1/runtime/say` | public | Scripted speech; stores nothing. |
| `/v1/runtime/runs/inspect`, `/runs/search`, `/model-calls/search` | `runtime:world-inspect`, `operator_evidence` | Audit subject `agent-runs`; payload text also needs `conversation` ([runs](../protocols/runs.md)). |
| `/v1/runtime/context/inspect` | same | Audit subject `context-manifest`. |
| `/v1/runtime/actor-documents/read` | `runtime:world-inspect`, `private_cognition` | Audit subject `actor-documents`. |
| `/v1/runtime/actor-documents/change` | `runtime:actor-govern`, `private_cognition` | Audit subject `actor-documents`. |
| `/v1/runtime/decision-cognition` | `runtime:world-inspect`; content only under `private_cognition`, else `withheld` | Follows a decision back to beliefs, episodes, perceptions and events; subject `decision-cognition` ([cognitive events](../protocols/cognitive-events.md#following-a-decision-back)). |
| `/v1/runtime/actor-mute` | `runtime:actor-govern`, `private_cognition` | Mutes an actor or one conversation; recorded in `actor_mute_changes`; 300 changes an hour; refusals audited `actor-mute` ([context assembly](../protocols/context-assembly.md)). |
| `POST /v1/runtime/ingestion/requests`, `/ingestion/deletions` | `runtime:world-ingest` | Refusals audited with subject `ingestion` ([context ingestion](../protocols/context-ingestion.md)). |

Talk permits one command/turn (`callsPerTurn` 1) per birth-pack
[`clockgrove.actor-command-policy`](../protocols/capabilities.md#grants-budgets-and-revocation).
Optional `actorId` restricts proposals to that actor.
`clockgrove.fixture-hall@1.3.0` proposes nothing. `1.4.0` may propose `resource.offer`.

Only that named actor’s live member Talk uses fixture staging’s `RUBRIC_PILOT_GATEWAY_KEY`
(`actor.pilot`, Vercel AI Gateway only). PostgreSQL permanently reserves measured ceilings
before dispatch ($0.05/turn, $5/world, #19). Excess returns `cost_budget_exhausted`.
Runs record actual usage.

### World graph traversal

`POST /v1/runtime/graph/traverse` walks the world graph under the inspector's grant,
rate limit, audit (`world-graph`) and caller ceiling. Refusals: 422
`graph_depth_exceeded`, `graph_node_cap_exceeded`, `graph_edge_type_unknown`; 503
`graph_deadline_exceeded`; 404 `graph_node_not_found`. See the
[world graph protocol](../protocols/world-graph.md).

### Runtime-state inspector

`POST /v1/runtime/runtime-state` takes `{ schemaVersion: 1, tenantId, worldId, timelineId, spaceId }`
and returns `RuntimeStateView` (`apps/runtime/src/inspector.ts`).
It reuses the causal inspector's grant (`runtime:world-inspect`), `operator_evidence` ceiling, rate
limit, codes (adding 429 `inspection_rate_limited`) and audit row, with `subject = 'runtime-state'`.
Missing partition returns 404 `space_not_found`.

Every value carries an evidence class (`INSPECTOR_EVIDENCE_CLASSES`,
`packages/contracts/src/browser-protocol.ts`). `canonical` values are one REPEATABLE READ;
`operational` values carry `observedAt` and `mayBeStale: true`. The causal chain always wins.

| Field | Class | Shows |
| --- | --- | --- |
| `placement` | canonical | partition, space, routing epoch, journal head, and the projection's revision and covered head |
| `clock` | canonical | policy version, running, speed, simulation time, admitted horizon, owner generation, next deadline, open continuation |
| `catchUp` | canonical | the open catch-up: run, step cursor, target wall time, owner generation, policy version; null when none |
| `worldReactions` | canonical | unconsumed `world-reactions` messages: counts by status and the oldest 20 (`UNCONSUMED_PAGE`), each with ID, status, attempts, `last_error_class`, times and `deadLetter` (class and time) |
| `runtime` | operational | `codeVersion`, `localSchemaVersion`, `ROUTE_VERSION`, route-name prefix |
| `owner` | operational | instance ID and start; how it found local storage (`rehydrated`, `reconciled`, `unchanged`); `hydration` (revision and time of its last commit; null before one); claimed alarm generation; native alarm time with its mapped wall time and reason (`planned`, `recovery`); mailbox state |
| `owners` | operational | where the timeline's owners run, farthest first (50): route, kind, subject, data center, round trip, `near` or `far`, when measured and replaced ([where owners run](#where-owners-run)) |
| `catchUpWorkflow` | operational | the open operation's native instance and provider status, or `unavailable`; null when none |

- **Scene connections.** `connections` lists `principalId`, `acknowledgedRevision` and
  `connectionVersion` only, per live socket, bypassing the mailbox.
  Upgrades require `runtime:world-observe` and `public_scene` and share the mailbox bound
  ([scene transport](../protocols/realtime-projection.md#authorized-scene-connection-transport)).
- **No mailbox.** `SpaceDO.runtimeState` uses memory and local storage even during mailbox stalls.
- **Hydration.** A `hydration.revision` below `placement.projectionRevision` means the partition moved
  since; commands always hydrate from PostgreSQL.
- **Redaction.** Without `public_scene`, `worldReactions` is `redacted: true`, `unconsumed: null`.
- **Cost.** Unconsumed listings use partial index `event_dispatches_unconsumed_world_reactions`:
  no growth with history.

### Runtime operator actions

`POST /v1/runtime/actions` takes `{ schemaVersion: 1, tenantId, worldId, timelineId, spaceId, action,
messageId }`, `messageId` being the dispatch ID (`<commandId>:dispatch:world-reactions`), or an owner's route. Each
action needs `runtime:world-operate` (`OPERATE_GRANT`); inspect or observe alone is refused 403.

- **`repair-publication`** returns a `failed` publication to `pending`, due now, under the same
  message ID. It changes only `status`, `lease_owner`, `next_attempt_at`, `settled_at`; `attempts`
  keeps counting. A row not `failed`, or already consumed, answers 409 `publication_not_failed`. Fix
  the cause first.
- **`replay-message`** resends a published message through its source Queue under its original ID. It
  rebuilds the canonical envelope from the dispatch row and source event, never caller bytes, and
  changes no row; a duplicate leaves the consumed disposition unchanged. An unpublished message
  answers 409 `message_not_published`.
- **`reconcile-publication`** runs the cron's world-reactions sweep now, for that world only.
- **`replace-owner`** gives a far owner's route to a nearer owner ([where owners run](#where-owners-run)).
- **Codes.** 200 `{ action, messageId, outcome }` (`repaired`, `replayed`, `reconciled`, `replaced`); 400
  `invalid_runtime_action`; 401; 403 `authorization_refused`; 404 `message_not_found`, `owner_not_found`; 409 as above
  or `owner_already_near`, `owner_none_nearer`, `owner_busy`;
  429 `runtime_action_rate_limited`; 500 `runtime_action_failed`; 503 `runtime_action_unavailable`.
- **Audit.** Each authenticated, decodable action writes one immutable
  `clockgrove.runtime_operator_actions` row: scope, principal, action, message ID, time, and `allow`
  with its outcome or `deny` with reason. It commits with the repair, and before the replay's send
  or the sweep (a failure rolls back and records `failed`); a replaced owner commits it with its
  move. The runtime role writes only through
  `record_runtime_operator_action`.
  The audit is outside the journal: no event, receipt or authority decision.
- **Limits.** 300 actions per principal per tenant per trailing hour. Rows kept 90 days; each action
  retires up to 100 expired ones.

`apps/runtime/test/operator-inspector.postgres.test.ts` proves them: a payload over the
Queue's 128 KB limit fails publication, and a poison message dead-letters after its 31st attempt.

### Where owners run

An act is many statements in turn, so an owner far from PostgreSQL is slow at everything.
Cloudflare places an owner once, when it is first asked for, and never moves it.

- **New owners.** `OWNER_CREATION`, an optional variable in the Wrangler file, picks how each Durable
  Object is created. `worker`, the default: without a hint, from the Worker beside the database.
  `hint`: with `DURABLE_OBJECT_LOCATION_HINT`. A caller elsewhere (cron, Queue, Workflow, far owner)
  always sends the hint, so the Worker creates a place's owner itself before a talk reaches it through
  another owner.
- **Which is nearer.** Dispatch Qualification with `hosted: qualify:owner-placement:staging`. It
  creates eight owners each way and prints each one's data center and median round trip, then the
  better setting (`owner-placement.json`). The Worker's own round trip, printed first, is
  Hyperdrive's part. If it says `hint`, set that in staging's Wrangler file and deploy.
- **Far owners.** Each space and actor owner records its placement daily. Private entry waits for the answer before recording. Owners in the same tenant and data center share the UTC day’s sample, the
  median of seven `SELECT 1`, `near` under `NEAR_DATABASE_MS` (10 ms). A far one logs
  `owner_far_from_database`. One whose data center can't be read logs `owner_measurement_failed` and
  measures again within the hour. All
  are in `clockgrove.owner_placements`, `runtime-state`'s `owners` and `owner_db_round_trip_ms`.
- **Replacing one.** Send `replace-owner` with its `route` from `owners`; for a space, in that
  space's scope. It measures four new objects independently and moves to the nearest, if nearer. The old owner
  finishes what it is deciding and gives the seat up in one transaction that also ends its clock
  generation, so only one owner can ever write. Calls that wait go on to the new owner; scene
  sockets reconnect. An actor in the middle of a turn answers `owner_busy`, and so does an owner
  that another request replaced meanwhile: send it again later. The move's audit row commits with it.

`apps/runtime/test/owner-replacement.postgres.test.ts` proves the move, a crash in the middle of it
included.

### Timeline clock operation

Submit through `POST /v1/runtime/commands`:

| Command | Payload |
| --- | --- |
| `PauseWorld`, `ResumeWorld` | `{ schemaVersion: 1 }` |
| `SetClockPolicy` | `{ schemaVersion: 1, simulationMillisecondsPerWallMillisecond, catchUpCapMs }`, optional `forkPauseBoundMs` (1 to 2000), `slowestSpeedPercent` (1 to 100) |

Speed is an integer from 1 to 1000000; the cap is a positive signed-64-bit bigint of simulation ms.
Results return `clockPolicy` in `WorldCommandResult.value`. Retry with the exact accepted bytes
([clock command protocol](../protocols/runtime-world-commands.md#timeline-clock-controls)).

- **Earned time.** Ready worlds start paused, at their `GenesisClockPolicy` speed and an 86400000 ms
  activation cap. Resume anchors simulation time to server wall time; running wall time earns
  [simulation time](../world-and-play.md#time) at the committed speed. Pause keeps pending work and backlog. A speed change neither
  jumps nor rewinds. The cap bounds newly admitted horizon per activation.
- **Client commands.** On a running clock the owner first runs overdue due work, one deadline per
  transaction, then runs the command at earned time. More than 8 steps (`OVERDUE_DEADLINE_LIMIT`), or a
  step that would pass `CATCH_UP_BUDGET_MS` (time spent plus the slowest step; the first always runs),
  slows the place to where its work has reached, and the command goes on there. After a gap
  (`CATCH_UP_BEHIND_MS`), it is refused instead with retryable 503 `world_catching_up`
  (`Retry-After: 1`). Inspection adds a non-canonical
  `earned` view.
- **Slowed places.** A place that can't keep up
  [slows its time](../protocols/runtime-world-commands.md#a-place-that-cant-keep-up). The runtime-state
  view's `clock` gives owners `placeSpeedPercent`, `slowestSpeedPercent` and `slowed` (`times`, `wallMs`
  in all, `since` or null); `place_speed` counts changes.
- **Commit.** Policy, version, receipt, authority decision and `ClockPolicyChanged` commit together.
  Autonomous commits check the policy version. Trusted work runs as `system:world:<worldId>`
  (`db/schema/01_tenancy.sql`).
- **Budgets.** Each activation starts at most four attempts, none after 250 ms
  (`OWNER_ACTIVATION_BUDGET`); each advance keeps `DUE_WORK_ADVANCE_BUDGET` (16 inputs, 409,600 events).
  See [Runtime budgets and load curves](#runtime-budgets-and-load-curves).
- **Process deadlines.** The `next_process_due_at` trigger wakes actorless worlds for processes,
  promises, claims, orders and material exposure.
- **Owner generations.** An incarnation claims the next generation on the partition row before its
  first attempt; a superseded one is refused at any delay.
- **Alarms.** A 1 s recovery alarm is set before canonical work (a decision: it outlasts the 250 ms
  budget and bounds a lost reconciliation to about 1 s); one serves every act in flight. With work runnable the owner keeps one
  continuation alarm; otherwise it maps the earliest deadline. Paused owners do not poll.
- **Parity.** `test:long-run` runs every SCENARIOS variant across headless, alarms, sleep, catch-up,
  redelivery, restart and replacement. Each mode must match headless and a pure-kernel reference on the
  state hash, random state and schedule queue; a deliberate mismatch must fail.
- **Wall clock.** The runtime reads time only through `apps/runtime/src/clock.ts`; `pnpm check`
  (`scripts/check-runtime-clock.mjs`) refuses `Date.now` or `new Date()` elsewhere in
  `apps/runtime/src`. Alarms are set at `toPlatform(at)` and read through `fromPlatform`. In the native
  test owner, a `setTimeout` of 1 s or more follows the test clock, so `owner.clock.advance` skips
  real waits.

### Durable sleeping-world catch-up

When a bounded alarm activation leaves due work `CATCH_UP_BEHIND_MS` late, SpaceDO registers a
catch-up operation and launches `WORLD_CATCH_UP_WORKFLOW` (`WorldCatchUpWorkflow`); work just due
goes to the next alarm. The operation drains the backlog to its fixed wall-time target.

- The envelope is `CatchUpWorkflowEnvelope` `{ version: 1, tenantId, worldId, timelineId, spaceId,
  applicationRunId }`. PostgreSQL binds the run to its scope, policy version and owner generation.
  `stableWorkflowInstanceId` derives the instance ID from the run.
- Each step routes to the SpaceDO and rehydrates committed progress. Execution goes only through
  `PostgreSqlCommandOwner`, `advanceDueWork` and `continueWorldCommand` as the system principal.
- Each activation keeps `OWNER_ACTIVATION_BUDGET` and `DUE_WORK_ADVANCE_BUDGET`. Steps retry five
  times, 10000 ms initial exponential delay, ten-minute timeout per attempt.
- Pause or policy replacement supersedes the operation and keeps backlog.
- The scheduled handler reconciles accepted operations after retries exhaust: it recreates missing
  execution and restarts failed, terminated, or owner-superseded execution. One failing candidate
  does not strand others.
- Linkage is one row per partition, updated in place; Workflow history is never authority.

`test:runtime` journeys use real native Workflows; `test:long-run` includes `workflow-catch-up`.

### Native-owner scenario parity

Native runs check the committed hash for their command boundary. Food decay retains its authored
golden. Its [public-command reference](../../scripts/ci/food-public-command-reference.json) pins twelve
advance parts and the keeper’s trash-can choice at event 82. Soaks check the pure hash.
Commands use `POST /v1/runtime/commands`, continuations use trusted owner RPC, and restarts discard
local storage. Each fresh database run reports both hashes and command, chunk, retry and restart counts.

| Command | File | Runs |
| --- | --- | --- |
| `test:db` (per PR) | `native-parity.postgres.test.ts` | `fixture/rule-chain` (rule path, a restart step and its uninterrupted variant), `food-decay-and-conservation` (an exact retry) and `learned-snack-dish` from `fixture/reference`, and a mismatched-hash control; about 30 s |
| `test:long-run` | `native-parity.long-run.test.ts` | every scenario and variant of both packs plus each pack's 30-day run; about 75 s |

Whoever merges checks Quality's roughly two-minute budget; the tests do not.

**Placement.** The authority epoch is the routing epoch: the partition's single durable
`routing_epoch` fences routes and writers, and owner generations fence stale incarnations.
Initialization only reads; a missing ready route fails closed and creates nothing.

### Perceptions

A world whose pack installs a perception policy records each committed command's perceptions in a
post-commit pass, with the episodes the salient ones form (`clockgrove-salience@2`,
[cognitive events](../protocols/cognitive-events.md)).

- The owner schedules the pass with `waitUntil`, never awaited; passes run one at a time per owner
  as the system principal.
- A pass records only when the perception cursor stands just before the command's first event, and
  advances it in the same transaction. A repeated experience links to its first episode.
- A failed pass logs `perception_pass_failed` and leaves the cursor. The next pass replays one page
  from the cursor and records what was missed, repeating until caught up.
- A pass unsettled after 30 s is abandoned and logged failed. A lost pass costs latency only.

### Route-name version policy

`stableRuntimeRouteName` (`apps/runtime/src/routing.ts`) names a Durable Object
`v1-<kind>-<SHA-256 hex>` for kind `world`, `space` or `actor-agent`. The digest covers
`ROUTE_VERSION` (`clockgrove-route-v1`), the kind and the IDs, each framed `<UTF-8 byte
length>:<value>` and joined by `|`. `ROUTE_VERSION` versions the derivation; `v1-` versions the
visible format.

| Kind | ID tuple |
| --- | --- |
| `world` | `[tenantId, worldId, timelineId]` |
| `space` | plus `spaceId` |
| `actor-agent` | plus the subject ID |

The tuples live only in `runtimeRouteName` (same file); `owners.ts`, `worker.ts`,
`cloudflare-adapters.ts` and `cloudflare-entry.ts` all call it.

- **A change renames Durable Objects.** Changing `ROUTE_VERSION`, the prefix, the framing or a tuple
  gives new, empty instances that rehydrate from PostgreSQL. Old storage is rebuildable, never
  migrated ([route names and epochs](../protocols/runtime-world-commands.md#route-names-and-epochs)).
  The unchanged routing epoch does not fence old names.
- **Old names refuse.** Every entry point that can claim or commit recomputes its own name and throws
  `RuntimeRouteKeyMismatchError` on mismatch: SpaceDO commands, inspection, alarm
  reconciliation, the native alarm, catch-up and owner initialization.
- **Overlapping code is serialized, not stopped.** During a gradual deployment, old- and new-name
  SpaceDOs can both reach a partition; owner generations let one commit at a time. Deploy a version
  bump non-gradually; a rollback is a second rename.
- **Running clocks wait.** The scheduled Worker never visits running partitions. After a rename, a
  clock advances only when a world command or open catch-up reaches the new SpaceDO; a no-op does not
  wake it. The bump either wakes every ready partition (e.g. a reviewed sweep calling
  `reconcileAlarm`) or its PR records acceptance of the stall.
- **A bump is a reviewed change.** It updates the literal golden route vectors in
  `apps/runtime/test/runtime.postgres.test.ts`, computed independently of `stableRuntimeRouteName`, and
  its PR names the renamed objects. The vectors pin every kind's tuple, `ROUTE_VERSION`, prefix,
  framing and digest.

## Scheduled snapshots and verification replay

Every Wrangler file declares two Cron Triggers (`runtimeBindingManifest.crons`,
`apps/runtime/src/cloudflare-entry.ts`; `pnpm check` refuses a mismatch):

| Cron | Runs |
| --- | --- |
| `*/5 * * * *` | the world-reactions sweep, provisioning, catch-up and ingestion reconcilers, research sweep, usage-webhook delivery, [media-deletion](../protocols/player-media.md#deleting-it), [kept-world expiry](../protocols/kept-worlds.md#expiry) and moderation retention sweep, each settling independently |
| `2,7,12,17,22,27,32,37,42,47,52,57 * * * *` | `sweepPartitionSnapshots` only, so a replay cut off at the CPU limit takes no recovery with it |

- **What is due.** `clockgrove.snapshot_due_partitions` lists partitions of ready worlds with no open
  continuation that have no compatible snapshot (new world, or another kernel registry or pack), or
  whose head is at least 2,000 events past the latest compatible one. 2,000 is `REPLAY_PAGE`. The
  head must be past every existing snapshot, since a snapshot's ID derives from its head.
- **Order.** Least recently attempted first, then most behind. The listing stamps
  `partition_states.snapshot_attempted_at` before work, so failing partitions take turns.
- **Bounds.** At most 4 partitions per run, sequentially on one connection. None starts after 20 s
  (two thirds of a Cron Trigger's 30 s CPU limit); skipped ones count `deferred`. Each costs an exact
  replay from birth, so lifetime verification work grows as about N²/4,000 event applications for N
  events. A partition whose replay exceeds the CPU limit shows `exceededCpu` in Workers Logs on every
  attempt and never regains a snapshot until replay gets cheaper. The job writes only `snapshots`
  rows, snapshot artifacts and the attempt stamp.
- **Authority.** Each partition runs as `system:world:<worldId>` with a `public_scene` ceiling, under
  RLS.
- **Per partition** (`maintainPartitionSnapshot`, `packages/application/src/snapshot-maintenance.ts`).
  An open continuation counts `notQuiescent`. Otherwise `verifyPartitionReplay` (`exact`) compares
  full replay from birth, and the latest compatible snapshot plus suffix, with the read's state hash.
  Only a verified read is snapshotted, at exactly that head (`createPartitionSnapshot`, idempotent).
- **Result.** `snapshots: { written, notQuiescent, verificationFailures,
  partitionFailures, deferred }`.

**Failures.** A hash mismatch or typed integrity error writes `partition_replay_verification_failed`
(level `error`) with scope, `partitionId`, `failureClass: integrity`, `integrityCheck`
(`full-vs-live`, `snapshot-vs-live`, `replay`, `snapshot`, `artifact` or `journal`) and
`disposition: reported-not-repaired`. Nothing is repaired or written; the partition is reported on
each turn until an operator acts. Any other failure writes `partition_snapshot_failed` (level `warn`,
`disposition: retried-by-cron`).

`apps/runtime/test/runtime-snapshots.postgres.test.ts` (`test:runtime`) fires the trigger and proves
each rule above, including tampered snapshots and events and the metric points.

## Runtime budgets and load curves

```bash
pnpm run qualify:wave3:load-curves [<evidence-dir>]
```

`scripts/ci/qualify-wave3-load-curves.mjs` runs `apps/runtime/test/load-curves.long-run.test.ts`
alone under `apps/runtime/vitest.load-curves.config.ts`. Only Qualification's `wave3-load-curves` job
runs it ([development.md](development.md)). It writes
`wave3-load-curves.json` to the directory (a new temp directory if none; never overwriting) and exits 0
only if the fixture passed within its wall-time bound.

**Wall-time bound.** The base is `WALL_TIME_BOUND_MS`, 600 s: a decision. Local runs take 312 to
367 s. The command first times `calibrate()` against `CALIBRATION_REFERENCE_MS`, 590 ms on the
reference host (AMD Ryzen 9 5900XT), and scales the bound by that ratio, never below 1
(`hostWallTimeBound`). The first Qualification run on `QUALITY_RUNNER` re-sources the base.

**What it drives.** The native workerd/PostgreSQL owner path, measured by [metrics](#metrics), `world_command_answered` [records](#structured-logs), `mailboxState()`
(sampled every 10 ms) and canonical rows.

| Curve | Load |
| --- | --- |
| Hot space | 1 to 96 clients sending `world.weather.set` to one SpaceDO (paused clock) |
| Busy place | 1, 8 and 32 closed-loop clients, 4 s each, clock running, a keeper reacting to every act; database next door, then 33 ms away each way |
| Inline catch-up | one command after 2 to 16 unattended minutes |
| Catch-up storm | one world asleep 2 minutes to 16 hours; then 1 to 8 worlds asleep an hour waking together |
| Keepers (`sweep: "keepers"`) | one world of 16, 64 or 96 keepers asleep 2 minutes |

The result (`kind: "clockgrove.wave3-load-curves"`, `version: 1`) holds `loadCurves`,
`resourceCounters`, `budgets`, `partitionSeams`, `host`, `peakMemory` and `wallTime`. Each budget has
`status` `tripped` (with `tripsAt`), `not-reached`, `not-observable` or `hint`.

**Measured** on a 24-thread AMD Ryzen 9 5900XT (bdff285; keepers rows 41228ab). Figures are observed
ranges, not bounds.

| Budget | Default | Source | Where it trips |
| --- | --- | --- | --- |
| `OWNER_ACTIVATION_BUDGET.maxCommands` (`owner-activation.ts`) | 4 | Decision, from a ~75 ms kernel call | a 4-minute sleep (5 advances); a batch of 4 took 166 to 258 ms |
| `OWNER_ACTIVATION_BUDGET.startWithinMs` | 250 | As above | varies, since 4 commands take about the bound: 2 to 4 worlds waking together, sometimes a lone world after hours asleep |
| `DUE_WORK_ADVANCE_BUDGET.maxEvents` (`@clockgrove/application`) | 409,600 | the kernel's per-call maximum (`packages/kernel/src/world/limits.ts`) | not reached: at most 646 events per advance |
| `DUE_WORK_ADVANCE_BUDGET.maxInputs` | 16 | Decision, from the keepers sweep | 64 keepers; 16 inputs took 350 to 363 ms, 64 held the partition lock about 2 s |
| `CATCH_UP_BUDGET_MS` (`world-commands.ts`) | 1,000 | Decision: twice the worst inline catch-up (7 steps, 462 ms) | a scripted 600 ms step: refused after one; a step on memory counts no database wait |
| `CATCH_UP_BEHIND_MS` (`place-pace.ts`) | 60,000 | Decision: half the shortest storm sleep | due work a minute late starts a catch-up Workflow |
| `PLACE_BEHIND_MS`, `STILL_BEHIND_MS` (`place-pace.ts`) | 2,000 | Decision: twice the 1 s recovery alarm; an alarm that came late slows nobody | 1,000 due steps a second |
| `PACE_LOOK_MS` (`place-pace.ts`) | 5,000 | Decision: longer than slowing takes, so a place settles | a slowed place that keeps up again |
| `OVERDUE_DEADLINE_LIMIT` (`world-commands.ts`) | 8 | Decision: keeps added latency to a few hundred ms | an 8-minute sleep (280 to 419 ms), where the place slows and one more step runs; a slower host can hit `CATCH_UP_BUDGET_MS` first |
| `SPACE_MAILBOX_BOUNDS.maxDepth` (`mailbox.ts`) | 32 | [Physical owner mailbox](#physical-owner-mailbox) | 48 clients |
| `SPACE_MAILBOX_BOUNDS.requestDeadlineMs` | 30000 | As above | not reached (1.4 to 1.7 s oldest wait) |
| `SPACE_MAILBOX_BOUNDS.retryAfterSeconds` | 1 | As above | a hint: about 24 entries freed a second |

**Busy place.** Acts a second at 1, 8 and 32 clients. At the owner on a quiet host (adc808c5, twelve
4 s windows): 284–318 at 8, 379–453 at 32, eleven over the 400 target. Five runs on a busy host:
11–29, 88–231, 144–257, and 33 ms away 4–9, 25–37, 60–100; over HTTP 4–8, 18–39, 24–48.

**Seams.** A space needing more needs its lane split. In those runs one world drained 14 to 18
advances a second, and 8 waking together caught up in 29 to 40 s. A clock earning work faster needs
a dedicated owner.

**Harness.** One workerd thread runs every object, the Worker and the Workflows, with PostgreSQL on
the same host. Authentication readers open their own connections, so PostgreSQL allows 400. Hosted limits and Hyperdrive pooling stay with the validation
deployment.

### Town advances

Run `pnpm run test:runtime apps/runtime/test/town-advance.postgres.test.ts` at 128, 1,280 and
12,800 residents. Live advances twice daily. Sleep settles a day. Simultaneous decisions use
64 residents per place. Repeat the absolute target until complete.
Run one step, then up to 31 more while elapsed time plus the slowest step fits
1,000 ms. Calls may overrun by one step. Lagging places await ordered redelivery independently.
The first decision day targets 3.1 physical events per resident, quiet days one across 2, 8 and
64 places. `perResident` averages physical events. `writes.byResident` counts
physical and cognitive writes, including episodes. Count physical writes by resident
actor, otherwise by resident subject.
`writes.total` includes shared events.

### Deployed busy place

The hot-space curve above, measured on staging. Dispatch Qualification with
`hosted: qualify:busy-place:staging`. The `hosted` job waits for the `staging` environment's approval
and uses only that environment's secrets. It retains `busy-place.json` in the run's
`hosted-evidence` artifact, under `out/`.

`scripts/ci/qualify-busy-place-staging.mjs` provisions a world of its own: a copy of the fixture
pack renamed `clockgrove.disposable.r<run>-<attempt>`, owned by the environment's test owner. It
links 128 client principals to that world.
Staging's request budget is 60 a minute for each caller, so acts are charged to the principals in
turn. `scripts/ci/busy-place.mjs` measures:

| Window | Load | Recorded |
| --- | --- | --- |
| Round trip | 10 unauthenticated commands, refused at the Worker | client round trip (p50, p95, max) |
| Curve | 1, 2, 4, 8, 16, 32, 48, 64 and 96 closed-loop clients sending `world.weather.set`, 20 s or an even share of 5,000 acts each (`capped`); an act `unanswered` in 30 s ends it | acts a second, client wait (p50, p95, max), time in the lane (`mailbox_service_ms`), database round trips for each act (statements in `activation_db_transactions`), catch-ups (`catchUps`: Workflow starts, steps) |
| 1,000 acts | 8 closed-loop clients until 1,000 commit, 2,000 are sent or the hour asleep would no longer fit; fewer ends `incomplete` | every provider meter below |
| An hour asleep | none | every provider meter below |

**Placement.** The record holds the colo the owner observes itself in (its SpaceDO answers
`/v1/runtime/qualification/busy-place/placement`, a staging-only route for the test owner), the
location hint requested, the database's region from config and Neon, and the round trip the owner
measures itself ([where owners run](#where-owners-run)). If it is `far`, replace it.

**Provider meters.** Each comes through a small adapter in `scripts/ci/busy-place-meters.mjs`.
A figure a provider refuses or omits is left out with the reason and permission it needs, never
estimated; a reported zero is kept.

| Adapter | Figures | Needs |
| --- | --- | --- |
| `cloudflareAnalytics` (GraphQL) | Worker and Durable Object requests, Durable Object awake time (`activeTime`), SQLite rows written | Account Analytics: Read and Workers Scripts: Read on `CLOUDFLARE_API_TOKEN` |
| `runtimePoints` (Analytics Engine SQL) | time in the lane, database round trips, catch-ups, weighted by `_sample_interval` | Account Analytics: Read |
| `neonConsumption` | the project's region, active time, compute (database) time, data written, in hourly buckets | Neon's consumption API on `NEON_API_KEY`: an organization key on a plan that offers it (Scale or above) |
| `postgresStatistics` | transactions, rows written, statement time (`pg_stat_database.active_time`), from readings as each window opens and closes | the migration role |

Cloudflare's and PostgreSQL's figures cover the whole Worker and database, crons and readings included.

**Limits.** At most 7,000 acts and 100 minutes, clean-up included; meter reads keep 10 of them and
the clean-up 5. A late meter read is left out. An hour asleep that no longer fits, or whose reading
is late, is recorded as not measured, with the reason, and the run ends `incomplete`; one that
reaches a limit ends `limit`.

**Refusal and clean-up.** Before any act, the run reads the world's ready provisioning case back
and refuses, sending and cleaning nothing, unless the pack id starts with `clockgrove.disposable.`.
On success, failure or a limit (a failed provisioning or read of the mark included), it archives the
world and revokes every principal, identity link and membership it made, in one transaction. The journal stays, since canonical history is immutable. The command exits 0
only when the run passed, cleaned up and committed acts at one client.
`tests/ci/busy-place.test.mjs` proves the curve, the records, the limits, the clean-up and the
refusal offline, with an in-memory world and recorded provider answers.

**Results.** Whoever dispatched the run adds its row, from its `busy-place.json`; `hosted-evidence.json` names the
commit staging ran. The sizes are the staging environment's `budgets.databaseMinCu` and
`databaseMaxCu`, and the pack. Take `curve[]` at 1, 16 and 96 clients, or the last point. Write
"left out", with the permission, for each figure in `leftOut`.

| Date | Commit | Sizes | Acts/s at 1 / 16 / 96 clients | Client wait p50 at 1 / 96 (ms) | Lane p50 (ms) | DB round trips per act | Client round trip p50 (ms) | Owner colo and hint, DB region, owner DB round trip (verdict) | 1,000 acts: requests, awake, rows written, DB time | Hour asleep: requests, awake, rows written, DB time |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [2026-12-23](https://github.com/clockgrove/clockgrove/actions/runs/51313560483) | `42be4454` | 0.25 to 1 CU, fixture | 0.23 / 0.21, 12 of 22 unanswered / stopped at 16; best 0.37 at 8 | 3954 / 21134 at 8 | 3331 at 1, 2725 over 1,000 acts | 35 | 171 | DFW, `wnam`; us-west-2; 102 ms (far) | 1,000 in 45 min: PostgreSQL 45,950 transactions, 26,010 rows, 39.8 s; left out: Cloudflare (wrong filter), Neon (organization key, Scale plan) | Not measured |

## Metrics

World-command, inspector and operator transactions set only validated correlation IDs in PostgreSQL
`application_name` with `set_config(..., true)`, never tokens, principal secrets or payloads.
Inspect `pg_stat_activity.application_name`; commit/rollback restores prior names. PostgreSQL truncates at 63 bytes; header acceptance is unchanged.
Test-server `log_line_prefix` includes `%a`, identifying failed/timed-out statements. Production log
shipping is out of scope.

`RuntimeMetrics` (`packages/application/src/metrics.ts`) uses `analyticsEngineMetrics`
(`cloudflare-metrics.ts`) for the Workers Analytics Engine `METRICS` binding
(`clockgrove-<world>--<environment>--metrics`). Local runs/tests use `NO_METRICS` or `InMemoryRuntimeMetrics`.
Points contain blobs `[name, tenantId, worldId, label]`, doubles `[value, count]`, index `tenantId`.
`RUNTIME_METRIC_LABELS` declares names and closed label sets; count 0 means none.

| Metric | Emitted at | Label | `value` / `count` |
| --- | --- | --- | --- |
| `journal_latency_ms` | each command result, including the shared save duration for each batched act | family: `world`, `clock`, `autonomous` | ms / 0 |
| `lock_wait_ms` | unbatched `begin_command` round trip or one server-side lock interval per place batch, under the leading command | family | ms / 0 |
| `command_events_written` | each command whose step committed (committed or rejected) | family | events / kernel inputs dispatched (none for clock or rejected commands) |
| `command_projection_rows_written` | as above | family | 1, or 0 when rejected / 0 |
| `command_schedules_written` | as above | family | schedule rows completed plus put / 0 |
| `command_dispatches_written` | as above | family | dispatch rows / 0 |
| `transaction_retries` | each command transaction run again (`advanceDueWork`, owner steps, a client command after its boundary step) | `revision_conflict`, `continuation_pending`, `catching_up` | 1 / 0 |
| `autonomous_conflicts` | each revision conflict of an autonomous command, and each owner-generation or policy conflict of an alarm or catch-up activation | `stream`, `partition`, `routing-epoch`, `clock-policy`, `owner-generation`, `undo-line` | 1 / 0 |
| `learned_read_failures` | a committed command whose learned cognition did not decode or fold | `malformed-row`, `fold-refused` | 1 / 0 |
| `dispatch_backlog_age_ms` | each dispatch claim, per world (`postgres-dispatches.ts`) | queue channel | oldest claimed age / claimed rows |
| `replay_events_per_second` | each `replayPartition` | `birth`, `snapshot` | events per s / events |
| `replay_mismatches` | each `verifyPartitionReplay` | `exact`, `diagnostic` | mismatches / checkpoints compared |
| `snapshot_age_events` | each `verifyPartitionReplay` | `snapshot`, `none` | events behind head / 0 |
| `snapshot_verification` | each sweep verification | `verified`, `mismatch`, `replay`, `snapshot`, `artifact`, `journal` | 1 / 0 |
| `snapshot_bytes` | each `createPartitionSnapshot` | `written` | bytes / events covered |
| `snapshot_create_ms` | as above | `written` | ms / 0 |
| `artifact_bytes` | each artifact row (`postgres-artifacts.ts`) | `inline`, `spill` | bytes / 0 |
| `artifact_integrity_failures` | each artifact get failing verification | `missing`, `size`, `hash`, `decrypt` | 1 / 0 |
| `rls_denials` | an artifact put refused with SQLSTATE 42501, or a get of another tenant's locator | `artifact_write`, `artifact_read` | 1 / 0 |
| `projection_lag_ms` | each clock advance (`world-commands.ts`) | `partition-state` | wall ms behind earned work / simulated ms |
| `alarm_lateness_ms` | each `SpaceDO` alarm delivery with a stored scope | `planned`, `recovery` | ms late / 0 |
| `place_speed` | each change of a place's own speed (`cloudflare-adapters.ts`) | `slowed`, `raised` | new speed, percent / ms behind |
| `alarm_batch_ms` | each alarm activation that ran due work | `drained`, `refused`, `continued`, `catch-up` | batch ms / commands |
| `catch_up_starts` | Workflow start | `workflow` | 1 / 0 |
| `catch_up_step_ms` | each catch-up step (`SpaceDO.catchUp`) | `continue`, `complete`, `superseded`, `failed` | enqueue-to-settle ms / commands |
| `owner_initializations` | once per owner incarnation | `rehydrated`, `reconciled`, `unchanged` | 1 / 0 |
| `owner_db_round_trip_ms` | each owner, once a day | `world`, `space`, `actor-agent` | median ms / 0 |
| `mailbox_wait_ms` | each settled mailbox entry (`owner-activation.ts`) | `command`, `resume`, `inspect`, `alarm`, `reconcile-alarm`, `catch-up` | enqueue-to-start ms / 0 |
| `mailbox_service_ms` | as above | entry kind | start-to-settle ms / 0 |
| `activation_commands` | as above | entry kind | command results including batched acts / autonomous ones |
| `activation_journal_ms` | as above | entry kind | summed `journal_latency_ms` / events |
| `activation_db_transactions` | as above, place journal connections included | entry kind | transactions (`BEGIN`s and lone statements) / statements sent |

- Metrics add no queries/round trips. Alarm lateness reads local-storage `clock-alarm-at`, stored
  beside the owner’s alarm.
- A place batch reports elapsed time from taking the undo line through acquiring the head, stream,
  state, world and timeline locks. This includes the reads that acquire them. The leader counts
  the SQL call once in `activation_db_transactions`. Each act contributes its own command and
  event counts to its submitting entry, even when a different entry leads the batch. Alarm and
  catch-up command counts include autonomous advances saved with their admissions.
- For unbatched commands, `activation_journal_ms` includes kernel time: Workers’ clocks stop during synchronous execution
  ([timers](https://developers.cloudflare.com/workers/runtime-apis/performance/)).
- `recordMetric` drops points when sinks throw; recording never throws.
- Analytics Engine samples under load; weight queries by `_sample_interval`.
- Eight inline command steps write about 66 points, below Analytics Engine’s 250/invocation
  [limit](https://developers.cloudflare.com/analytics/analytics-engine/limits/).
- Post-commit hint sweeps and causal inspector replay record none.

**Log-only signals.** Optimistic conflicts, idempotent receipt hits, request-hash
mismatches (`command_id_reused`), stale epochs (`stale_epoch`, `world_command_conflict`), failures by
stable code and mailbox refusals (`owner_mailbox_*`) on Worker-answered requests are the `outcome`,
`code` and `failureClass` of `world_command_answered` and `noop_command_answered`
[records](#structured-logs). Conflicts of autonomous commands are `autonomous_conflicts`.

`owner-metrics.postgres.test.ts` (`test:runtime`) asserts the owner's exact points;
`alarm-safety.test.ts` measures an alarm delivered behind a running entry.

## Structured logs

`RuntimeLogger` (`packages/application/src/logging.ts`) implementations include
`InMemoryRuntimeLogger` (tests) and `consoleRuntimeLogger` (`cloudflare-logs.ts`, one
`console.error`/`warn`/`log` object per record). [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)
indexes records. Logpush exports `workers_trace_events` `Logs`.
`releaseRuntimeLogger` stamps `codeVersion` (`wave0`) and `environment` from
`PROVIDER_ENVIRONMENT` (`local`, `ci`, world environment, otherwise `unconfigured`).

Allowed fields besides `schemaVersion`, `level`, `event`, `timestamp`, `codeVersion`, `environment`:

- **IDs:** `tenantId`, `worldId`, `timelineId`, `spaceId`, `partitionId`, `traceId`, `correlationId`,
  `requestId`, `commandId`, `runId`, `transportMessageId` (the Queue's), `messageId` (a dispatch ID).
- **Request:** `authorization` (`authorized`, `denied`, `unauthenticated`, `not_evaluated`),
  `outcome` (`committed`, `rejected`, `replayed`, `conflict`, `refused`, `unavailable`, `failed`,
  `read`), `code`, `status`, `routingEpoch`, `revision`.
- **Failure:** `failureClass` and `retryable`. Classes come from typed errors and driver codes:
  `revision_conflict`, `epoch_conflict`, `idempotency_conflict`, `continuation_pending`,
  `catching_up`, `lock_timeout` (55P03), `statement_timeout` (57014), `idle_timeout` (25P03),
  `serialization_failure` (class 40), `database_unavailable` (classes 08, 53, 57, socket errors),
  `owner_unavailable`, `owner_mailbox`, `integrity`, `internal`, and for Queue work `malformed`,
  `inconsistent`, `transient`. `retryable` (`RUNTIME_FAILURE_RETRYABLE`) is false only for
  `idempotency_conflict`, `integrity`, `internal`, `malformed` and `inconsistent`. `site`: the
  throwing `WorldDO` step.
- **Envelope:** `channel`, `attempt`, `trigger` (`hint` or `cron`), `disposition`.
- **Verification:** `integrityCheck`.
- **Owner:** `ownerKind`, `ownerRoute`, `colo`, `roundTripMs`.
- **Adapter call:** `port` (`model`, `tool`, `mcp`), `step`, `runId`, `outcome`.
- **`error`:** class name, message, stack (redacted, capped), PostgreSQL `sqlState`.

HTTP accepts W3C `traceparent` v00 (lowercase hex, nonzero trace and parent IDs).
Absent/invalid headers and scheduled work start fresh traces. Every `traceresponse`
returns the trace ID and a fresh span ID. Owner RPC and post-commit work retain the trace
independently of correlation, authority, retry identity and scene headers.

The closed schema (`RUNTIME_LOG_SCHEMA_VERSION`, 11) increments for any event/field change.
Request logs include `traceId`. Filter by it, `correlationId` or `commandId`.
Below, **response** means authorization, outcome, code, status and failure class.

| `event` | Written by | Fields |
| --- | --- | --- |
| `scene_observation_answered` | Worker | scope, request/correlation IDs; response |
| `scene_observation_failed` | Worker | scope and IDs where known; failure class, error |
| `world_command_answered` | Worker | scope, correlation, request and command IDs once decoded; response, routing epoch, revision |
| `noop_command_answered` | Worker | as above, without revision |
| `causal_chain_inspection_answered` | Worker | scope, inspected command ID, correlation once authorized; response |
| `world_owner_failed` | catching `WorldDO` or `SpaceDO`, or a caller that could not reach one (`owner_unavailable`) | scope, correlation and request IDs, command ID (none for alarms); failure class, error |
| `world_command_failed`, `noop_command_failed`, `causal_chain_inspection_failed` | Worker outside owners | answered fields plus error |
| `runtime_state_inspection_answered` / `_failed` | Worker | scope, correlation once authorized; response (and error) |
| `runtime_action_answered` / `_failed` | Worker, per operator action, actor-document change, actor mute, ingestion request or deletion | scope, `messageId` for an operator action; response (and error) |
| `world_reactions_delivery_failed` | Queue consumer | `channel`, `transportMessageId`, `attempt`, failure class, `disposition: retry-or-dlq` |
| `world_reactions_dead_lettered` | Queue consumer, final failure/refusal alert | as above, `disposition: awaiting-replay` |
| `world_reactions_publication_failed` | publication sweep, `too_large` failure alert | `tenantId`, `worldId`, `timelineId`, `messageId`, `channel`, `attempt`, failure class, `disposition: awaiting-repair` |
| `world_reactions_sweep_failed` | publication sweep, per failed principal | `channel`, `trigger`, failure class, `disposition: recovered-by-cron` |
| `activation_hint_failed` | post-commit activation hint | `tenantId`, `worldId`, `timelineId`, failure class, `disposition: recovered-by-poll` |
| `perception_pass_succeeded`, `perception_pass_failed` | perception pass (all pages) | tenant, world, timeline, trace and command IDs, `outcome` (`succeeded` or `failed`), `durationMs`, failure class on failure |
| `rule_pass_succeeded`, `rule_pass_failed` | rule pass (all pages) | as above, omitting command ID for commandless recovery |
| `world_provisioning_reconcile_failed` | cron provisioning reconcile, per case | `tenantId`, `runId`, failure class, `disposition: retried-by-cron` |
| `world_catch_up_reconcile_failed` | cron catch-up reconcile, per case | scope, `runId`, failure class, `disposition: retried-by-cron` |
| `ingestion_reconcile_failed` | cron ingestion sweep, per Workflow start failure | scope, failure class, `disposition: retried-by-cron` |
| `partition_replay_verification_failed` | snapshot sweep, per mismatch or integrity error | scope, `partitionId`, `failureClass: integrity`, `integrityCheck`, `disposition: reported-not-repaired`, error |
| `partition_snapshot_failed` | snapshot sweep, per other partition failure | scope, `partitionId`, failure class, `disposition: retried-by-cron` |
| `owner_far_from_database` | a far owner, once a day | `tenantId`, `worldId`, `timelineId`, `ownerKind`, `ownerRoute`, `colo`, `roundTripMs` |
| `owner_measurement_failed`, `owner_hand_over_failed` | an owner; each is tried again | as above, without distance; failure class, error |
| `place_turn_stalled` | a play call whose place had no answer within 40 s | `tool`, scope, `waitingOn`: the open steps (`place queue`, `guest store`, `database connect`, `database`, `database close`, `model`) |
| `capability_adapter_called` | testkit's `runBoundedCapabilityFixture` and `ScriptedMcpTransport`, when given a logger | `runId`, `port`, `step`, `outcome` |

- Six runtime routes log once per answer. Each failure logs once where caught.
- Never pass payloads, bodies, headers, credentials, connection strings, display names or caller
  text; `runtimeLogRecord` copies only named fields. Error text drops URLs, bearer tokens and
  `password=`/`secret=`/`token=`/`key=` values, capped at 1024 (message) and 4096 (stack) characters.
- Successful Queue deliveries log nothing.

## No-op gateway refusals and decisions

The Worker separates authentication (`TrustedRuntimeRequestAuthenticator.identify`) from
authorization (`authorize`). Every command reaching the journal carries an AuthorityDecision with ID
`authority:<commandId>`; a request's `authorityDecisionId` is ignored. Retry lookups and denial
records use `RuntimeOwnerBindings.journal`; bindings without one skip both.

- **Exact retry** (same tenant, command ID and bytes) of a decided command answers its stored outcome
  before authorization (200 or 403), without re-resolving grants.
- **Allowed** commands commit with an allow decision holding the authorization inputs.
- **Refused** no-ops (403) record a rejected receipt and a deny decision with reason
  `world-participation-absent` or `runtime-grant-missing` (no `runtime:no-op`). No event or dispatch.
- **Refused without writing:** 401s; requests not decoding to a no-op, including IDs with the
  reserved prefix `trusted:`; contradicting authority sources; scopes naming no world and timeline of
  the tenant; a command ID already committed with other bytes.
- **Codes:** 401 `authentication_refused`; 403 `authorization_refused`; 400 `invalid_noop_command`;
  409 `stale_epoch` (with `kind`), `noop_command_conflict` (with `kind`) or `command_id_reused`; 404
  `space_not_found`; 500 `durable_state_corrupt` or `noop_command_failed`; 503 `owner_unavailable`.
  Owner refusals cross RPC as typed replies.

## Local recovery evidence

`pnpm run test:runtime` proves destroyed runtime-local state rehydrates from PostgreSQL
(`rehydrated`) and stale local placement, projection, fidelity and epochs are replaced
(`reconciled`), with authoritative rows unchanged. Stale request epochs are refused. Repeated
initialization and delivery give one receipt, one event and one dispatch effect.

`apps/runtime/test/native.postgres.test.ts` does the same with real native storage: the root-pinned
Wrangler bundles the production entry (`nodejs_compat`) into Miniflare and workerd. It restarts over
retained storage, deletes the persistence directory, and edits local KV to stale values. Comparisons
cover every row of `clockgrove` and `clockgrove_management`; only hashes enter evidence. The parent
kills the Miniflare child's process group after 70 s; each request opens its own connection, since
workerd closes idle keep-alives after 5 s.

`qualify:wave0` runs the recovery journey over restored history and writes `local-recovery.json`. At a
clean candidate it also writes `native-recovery.log` and `native-recovery.json`, binding commit,
tree, lockfile and bundle hashes and tool versions read from the lockfile.

## World-reactions Queue lifecycle

For committed commands with events, the journal triggers `DispatchHintNotifier`. Its
`waitUntil` schedules `sweepDispatches` for the world principal
(16 rows per claim via `WORLD_REACTIONS_QUEUE`). Cron sweeps all due principals every
five minutes, logging `world_reactions_sweep_failed` per failure and continuing.
`cognitive-indexing` refuses messages. Local research uses governed `external-effects`.

**Publication.** `event_dispatches.status = 'delivered'` marks publication.
`consumed_at` records durable verification.

- Claims lease up to 1000 rows for five minutes. Attempts fence settlement.
- Retry failed sends until the Queue accepts publication. Delay doubles from 1 s to
  300 s (one cron interval).
- A message over 128 KB (128,000 bytes, the
  [Queues limit](https://developers.cloudflare.com/queues/platform/limits/)) fails at once:
  `failed`, `last_error_class` `permanent`, and a `world_reactions_publication_failed` alert naming
  `too_large`.

**Consumption.** Verify the envelope against the dispatch and entire committed batch.
For deaths, release the lock, replay perceptions through the batch as world principal
(if configured), then reverify before locking sessions and settling work. Each page
advances the durable cursor or triggers retry. Record one disposition without physical
commands or external effects.

- Transient and internal failures retry after `min(2^(attempt-1), 60)` s.
  `max_retries: 30` (`QUEUE_MAX_RETRIES`, `cloudflare-entry.ts`, enforced by
  `infra/check-configuration.mjs`) allows about 25 minutes for database failover.
- Immediately forward malformed or inconsistent envelopes to the channel DLQ
  (`*_DLQ` producer), then acknowledge. Missing bindings and failed sends retry normally.
- After exhaustion, Cloudflare routes the message to `deadLetter`. The
  31st failed attempt, or a refused message's first, writes `world_reactions_dead_lettered`.
- Where the body names a dispatch, the consumer records `dead_letter_class` and `dead_lettered_at`
  on it (best effort) for the [runtime-state inspector](#runtime-state-inspector).
- A failed sibling retries alone.

Publication failures stay in PostgreSQL (`failed`, `last_error_class`). Poison messages stay in the physical DLQ.

**Recovery procedure.** Use the authenticated runtime API; no Queue dashboard or database role.

1. **Alert.** Count records whose `event` is `world_reactions_publication_failed` or
   `world_reactions_dead_lettered`, per environment, in Workers Logs or Logpush. Fire at 1 or more in
   any 5-minute window. Alert delivery is not built.
2. **Diagnose.** `POST /v1/runtime/runtime-state` lists failed publications (`status: failed`) and
   dead-lettered messages (`status: delivered` with `deadLetter`), with their message IDs. A due
   pending row or expired lease needs nothing.
3. **Fix the cause, then recover** with `POST /v1/runtime/actions`: `repair-publication` or
   `replay-message` ([Runtime operator actions](#runtime-operator-actions)).

Draining the physical DLQ is not needed. Dispatch rows are append-only. Queue data supplies no
grants.

### Durable world provisioning and readiness

`WorldProvisioningWorkflow` installs the pinned artifact, commits genesis and seed commands and
verifies the seed projection. `WorldReadinessWorkflow` then commits the birth-to-live handoff and
`WorldReady`. Both share one canonical provisioning case. Direct `provisionWorld` callers still get
`ProvisionedWorld`.

- **Entry.** The Worker exports `WorldProvisioningEntrypoint.launch(request: ProvisionWorldRequest,
  applicationRunId: string)` for a private Management service binding. It returns
  `launchWorldProvisioning`'s result. Management must already have validated tenant, grant and quota,
  reserved identities and pinned the artifact. The HTTP router has no world-creation API.
- **Registration.** Exact retries converge on the same case, world and Workflow identities; a
  conflicting identity, tenant, artifact, source or run is refused. Provider input is
  `{ version: 1, tenantId, caseId, applicationRunId }`; Workers reload the request from PostgreSQL.
- **Reconcile** with `reconcileWorldProvisioning(env, envelope)` after a failed launch or
  replacement. It resumes committed stages and returns case status, world ID, birth receipt command
  IDs and native status. The cron reconciler recovers a registered case whose launch failed.
- **Readiness** is the ready case's single committed `WorldReady`, never provider status.
- **Retries.** Birth steps pin the
  [native defaults](https://developers.cloudflare.com/workflows/build/sleeping-and-retrying/): five
  retries, 10000 ms initial exponential delay, ten-minute timeout. Local fault tests remove the delay.
- **Cancel** with `cancelWorldProvisioning(env, envelope)` before terminating provider execution. It
  fences the case but does not terminate instances. A ready case stays ready; a cancelled case
  refuses advancement.
- **Before readiness,** tenant members get `409 world_not_ready` from `POST /v1/runtime/commands`.

**Pack limits.** Birth seeds under the
[pack size limits](../../packages/world-pack-sdk/docs/source-and-compatibility.md#size-limits). To
raise them, bind `WORLD_PACK_LIMITS` to a JSON object such as `{"resources":2048}` and build the
artifact with the same value. An unknown name, non-integer or value below default fails the birth
step.

**Ingestion.** `IngestionWorkflow` runs a request's steps (policy, store, publish; see
[context ingestion](../protocols/context-ingestion.md)) and ends with `settle`, which applies the due
end (`deleted`, `superseded`, `retired`) and erases tombstoned bucket objects. Its store
(`ingestionArtifactStore`) is the only one given `workersR2Eraser`.

- The request and deletion routes call `INGESTION_WORKFLOW.createBatch([{ id, params }])` with ID
  `v1-IngestionWorkflow-<sha256(frame("clockgrove-workflow-v1", "IngestionWorkflow", "request", tenantId, requestId))>`
  and envelope `{version: 1, tenantId, worldId, timelineId, spaceId, requestId, privacyClass}`.
- An existing `errored`, `terminated` or `complete` instance with an open request is restarted with
  `get(id)` and `restart()`.
- The cron `reconcileOpenIngestion` does the same for requests no step has moved for 15 minutes,
  least recently picked first (stamped in `clockgrove.ingestion_reconcile_picks`).

`WorldPackUpgradeWorkflow`, `ConsolidationWorkflow`, `AuthoringWorkflow`, `AgentJobWorkflow` and
`TransferRecoveryWorkflow` are shells with deterministic identity only.

## Failure and recovery matrix

The [matrix](../../scripts/ci/wave3-fault-matrix.json) maps runtime faults to tests,
[hosted items](../../scripts/ci/wave3-exit-checklist.json) or deferrals (ActorAgentDO Wave 5, transfer Wave 11).
`pnpm check` verifies coverage, files, commands and literal titles (retain `it.each` placeholders
like `%s`). Vitest reports only native-harness parents.

### Staging evidence

Deploy main’s `worlds/fixture` to staging. Choose a [dispatch](development.md#hosted-qualification) value for `hosted`.

- `qualify:wave2:staging` for R2 spill, hash verification and corruption refusal.
- `qualify:wave3:start:staging`. After success, redeploy that commit as a new Worker version,
  then dispatch `qualify:wave3:staging` within 24 hours. The token
  [requires](infrastructure.md) Workers Observability Read and Account Analytics Read.
  Avoid unrelated traffic during 20-second socket recovery and loads. Check SpaceDO egress colo.
  After failure repeat from start, including redeploy.

From that checkout, pass each extracted artifact’s `hosted-evidence.json` directory.

```sh
pnpm run qualify:wave2 --hosted <wave2-directory>
pnpm run qualify:wave3 --hosted <wave3-directory>
```

R2, eight Wave 3 items and four linked faults stay pending until builders validate
candidate, final command and staging evidence. Faults inherit their item’s run, digest and deployment.

### Canonical-database outage

`apps/runtime/test/canonical-outage.postgres.test.ts` (`test:runtime`) holds the next journal write of
role `clockgrove_runtime` open, sets the role's connection limit to 0 (new connections fail 53300) and
terminates its connections (57P01). Authentication readers keep their own roles; when they lose
PostgreSQL too, authentication refuses 401 first (`hyperdrive.postgres.test.ts`).

| Case | During the outage | After |
| --- | --- | --- |
| Command before commit | 503 `database_unavailable`, also on retry; nothing written | the exact retry commits once |
| Command after commit | answered from the commit | the exact retry returns the stored receipt |
| Recovery alarm | fails | completes and reconciles |
| Inspector request | 503 `inspector_unavailable`, no audit row | served and audited once |
| Alarm and catch-up step | refused, no canonical change | the alarm resumes; the cron reconciler restarts the exhausted Workflow; state, events and dispatches match an uninterrupted run |

`place-owner-outage.postgres.test.ts`: two refusals away (`CLOCKGROVE_PLACE_OUTAGE_SECONDS=30` for 30 s), place acts get 503 with `Retry-After: 1`.

## Actor model route

`ActorAgentDO` answers Talk through the `actor.pilot` alias when `ANTHROPIC_API_KEY` or
`VERCEL_AI_GATEWAY_API_KEY` is bound (or the [chosen gateway](#choosing-the-model-gateway)'s key),
else the scripted fixture. Deploy step:
`pnpm exec wrangler secret put VERCEL_AI_GATEWAY_API_KEY --config <world>/deploy/wrangler/<environment>.json`.
The model sees the actor's perceptions in the member's public scene
([context assembly](../protocols/context-assembly.md)) and answers `{reply, command}`.
`proposal_validating` checks the command against member grants and the pack's
`clockgrove.actor-command-policy` before the owner decides
([capabilities](../protocols/capabilities.md)). The owner holds the latest Talk request's trusted
context in memory only: a recovered turn lacking it abandons its attempt; the client's retry resumes.

### Choosing the model gateway

A world names `"modelGateway": "vercel"` or `"openrouter"` in `deploy/environments/<name>.json` and
declares the key in `<name>.secrets.json` ([infrastructure](infrastructure.md#choosing-the-model-gateway));
naming none keeps Vercel AI Gateway. The Worker reads `MODEL_GATEWAY` and that gateway's key
(`VERCEL_AI_GATEWAY_API_KEY` or `OPENROUTER_API_KEY`); an unknown name resolves no key, so no call leaves.
Under `openrouter` every runtime model call goes through OpenRouter's SDKs: Vercel routes move with the
same `vendor/model` id and price and direct Anthropic routes are dropped. For
[crisis referral](#crisis-referral) choose a chat model supporting structured output and a token cap.
On Vercel choose a decision model that returns probabilities. Write a world's own model ids as
its gateway names them. With `--environment`, the `dev:world` spend host follows that gateway. The default and the demo and pilot keys stay Vercel. Contract:
[model gateway](../../packages/model-gateway/docs/model-gateway.md).

## Recoverable scene streams

`/v1/projection` resumes from the acknowledged attachment and PostgreSQL. The
[delivery contract](../protocols/realtime-projection.md#bounded-native-delivery-and-recovery) has the
bounds: 64 events of history, four outstanding frames, and 30 s a full frame ledger may go
unacknowledged (`SCENE_DELIVERY_BOUNDS.stalledMs`, kept as `stalledSince` in the socket attachment so
hibernation does not reset it).

- Clients apply only contiguous patches and acknowledge with their connection version; snapshot
  fallback after a gap is normal.
- A `recovery/backpressure` notice then close 1013 (full ledger or refused mailbox read) requires
  reconnect and resume. Sending alone never advances the cursor.
- An upgrade beyond `SCENE_SOCKET_BOUNDS` (256 per space, 4 per principal) answers 503
  `scene_connections_full`.

Proof: `apps/runtime/test/scene-delivery.postgres.test.ts`. Hosted hibernation and redeploy need
[the Wave 5 staging receipt](development.md#wave-5-on-staging) (issue 1344).

## Proactive actor activation

The [turn fiber contract](../protocols/conversation-fibers.md#proactive-activation) documents the
configure and wake routes and the activation inspector.

| Configuration | Fields |
| --- | --- |
| daily scheduled intention | `scheduled_intention`, epoch-ms `nextWakeAt`, `intervalMs: 86400000` |
| event subscription | `subscription` and an event type |
| perception wake | `perception`, optionally the event type; each matching `full` or `reduced` perception wakes the actor once |
| heartbeat | optional; can record a no-op without a model call |

**Per-period limits**, set in the configure route's `policy`; an omitted field keeps its
value:

| Setting | Default | Range | Limits |
| --- | --- | --- | --- |
| `budgetPeriodMs` | 3,600,000 | 60,000 to 2,592,000,000 | period length; fixed windows from the Unix epoch |
| `wakeLimit` | 120 | 1 to 10,000 | wakes per period; beyond it `activation_wake_limit` (429), and scheduled wakes wait |
| `modelBudget` | required | 0 to 1,000 | model opportunities per period; beyond it `budget_exhausted` until the next period |

Decision: the hour follows the hourly intention; 120 is twice one 60 s heartbeat's wakes. Inspection
answers `period` and `modelCallsReserved`. The owner logs `activation_limit_reached` at the limit.

**Wake sessions.** A model wake runs in a wake session (`wake_of`, `wake_generation`) of
the configured session, never in it. Admission reuses the newest generation while it has room, else
opens the next. Replies are delivered to the configured session's channel and thread. Wake sessions do
not count toward a participant's 100 sessions; lists show only the newest generation.

| Binding | Range | Unset | Effect |
| --- | --- | --- | --- |
| `CONVERSATION_MESSAGE_LIMIT` | 2 to 1,000 | 1,000 (`packages/persistence/src/postgres-conversations.ts`) | Talk refuses `conversation_full` and wake sessions rotate at it. Out of range fails every conversation and activation request. |
| `ACTIVATION_EVENT_PAGE` | 1 to 64 | 64 (`activationEventPage`) | journal events a check reads at once. Out of range fails every activation store operation. |

**Growth.** `actor_activations` keeps every receipt, up to `wakeLimit` rows per actor per period.
Inspection reads each bucket with a fixed limit: pending and deferred scheduled wakes all (bounded by
one turn and 64 configurations); deferred `budget_exhausted` event wakes 64 oldest; other deferred
wakes 64 oldest; completed and no-op 256 newest.

## Wake-triage shadow report

Bind `WAKE_TRIAGE_CONFIG` to a JSON object to enable wake triage, or omit it. `{}` selects
these defaults:

```json
{
  "policyVersion": "wake-triage@1",
  "modelAlias": "wake.triage",
  "model": "perplexity/pplx-decider-v1.3",
  "confidenceThreshold": 6500,
  "dailyBudgetMicrousd": 100000,
  "maxCostMicrousd": 1000
}
```

- 65% confidence, [calibrated](../protocols/shadow-calibration.md); re-run:
  `node scripts/shadow-calibration.mjs --input docs/protocols/shadow-calibration-data.json --output <new.json>`.
- $0.10 per world per day, $0.001 reserved per opportunity (at most 100 a day), never refunded.
- All actors of a world timeline share the budget. The day is the runtime clock's calendar day in
  `dailyBudgetZone` (IANA, default `"UTC"`), whatever the pack's day length.
- Other candidate models: `openai/gpt-6-luna-decisions`, `baseten/mammoth-1`,
  `google/gemini-decision-1`. The live adapter needs `VERCEL_AI_GATEWAY_API_KEY`, never in the JSON.
- Triage runs after the activation policy and compiled checks. Its answer (`suppress`,
  `compiled_routine`, `full_turn`, `cant_tell`) is journaled evidence; the full turn still runs.
  A future enforcing mode must never suppress a person's message (owner decision, 2026-11-09).

**Local measurement.**

```sh
node scripts/wake-triage-report.mjs --output "$TMPDIR/wake-triage-fixture.json"
```

It runs disposable PostgreSQL and the native actor runtime for one simulated day and sends seven
probes: a direct message and perception, scheduled intention, subscription, threshold, heartbeat
and tool-completed wakes. The output must not exist and is written privately.
By default it uses `ScriptedDecider` (`measurement: "scripted"`) and forwards no key. For an external
world, run the pinned checkout's script with `--pack "$PWD/worlds/sample"` (absolute). `--live`
forwards `VERCEL_AI_GATEWAY_API_KEY` (at most seven full turns plus triage, ten minutes); without a key it
records `measurement: "model-unavailable"`.

**Persistent worlds.** POST `/v1/runtime/activations/triage-report`:

```json
{
  "version": 1,
  "scope": { "tenantId": "<tenant>", "worldId": "<world>", "timelineId": "<timeline>", "spaceId": "<space>" },
  "actorId": "<actor>"
}
```

The principal needs the world-command grant and `conversation` and `operator_evidence` ceilings. The
report gives, by activation reason, counts, labels, confidence, latency, cost, agreement, savings and
misses. Null cost is unknown. See the
[ground-truth contract](../protocols/decision-shadow.md#wake-triage). Record each candidate's numbers
on issue 76 before any enforcement.

### Wake-triage evaluation

Give a `noop`
configuration a `condition` (at most 1,024 bytes) so the judge can check it
([contract](../protocols/decision-shadow.md#wake-triage)). To measure over the labelled wakes
(`WAKE_TRIAGE_CASES`, 40 wakes in five cohorts):

```sh
node scripts/wake-triage-eval.mjs --output "$TMPDIR/wake-triage-eval.json"
```

By default two scripted models repeat each label. For real models, set `WAKE_TRIAGE_CONFIG` or
`WAKE_TRIAGE_MODELS` (one to three policies), export `VERCEL_AI_GATEWAY_API_KEY` and add
`--live`. Bounds: a shared $1 cap (`WAKE_TRIAGE_EVAL_MAX_USD`), eight concurrent calls, thirty minutes.
Labels never reach the model. Per model the report gives accuracy over answered (`picked`) cases, a
confusion table, per-cohort accuracy, spend, unknown-cost calls, p50/p95 latency and `blindSpot`: the
share of `routine_condition_fails` wakes answered `compiled_routine`. Record real-model numbers on
issue 76.

## Offline decision shadow day

Run from a Clockgrove checkout pinned to a full commit with frozen dependencies. The pack may live
elsewhere; paths resolve from the working directory
([external pinned checkout](../../packages/simulator/docs/conformance.md#external-worlds-from-a-pinned-checkout)).
It simulates the span, verifies replay without a model, then asks the decision alias beside
utility, never changing a running world. The report's fields are in the
[decision shadow contract](../protocols/decision-shadow.md).

Alias file (a credential reference, never a value):

```json
{"alias":"operator.shadow","model":"perplexity/pplx-decider-v1.2","credential":"VERCEL_AI_GATEWAY_API_KEY","maxCostMicrousd":1000}
```

```sh
pnpm shadow:decision --pack worlds/fixture/reference --alias /absolute/path/shadow-alias.json \
  --span-ms 86400000 --spend-microusd 100000 --out /absolute/path/shadow-report.json
```

From an external world repository, run `node ../clockgrove/scripts/decision-shadow.mjs` with the same
flags.

- `--span-ms` (required): simulation ms from genesis (the example is one day).
- `--spend-microusd` (required): shared cap for reference cases (run first) and world observations.
  Each call reserves its ceiling permanently; past the cap, decisions record `over-budget`
  (`shared-budget`). Zero is valid.
- `--margin <gap>`: sample decisions whose top-two utility gap is at most this; else the pack's
  decision points, else every decision with two or more candidates. `sampling` names the rule.
- `--cohort-margin <gap>`: classify within/outside margin by this, not the pack's
  `policy.utility.ambiguity` (version 2: `maxMarginBp`); `cohortMargin.source` is `pack`, `operator`
  or `none`.
- `--models-off`: no provider calls, no accuracy. `--reference-pack`: a compatible fixture copy for
  the reference cases. `--confidence-threshold`: the operator point's cut, default 5500
  ([calibrated](../protocols/shadow-calibration.md#re-run)).

Alias options follow `decisionAlias`. The model
sees features with units and ranges, never scores or ranking. Skipped decisions are counted in
`utilityAgreement.skipped` by reason. `utilityAgreement` is never accuracy; `reference.accuracy` scores
three labelled cases built with the native scorer, one of which disagrees with utility's tie-break.

## Remote MCP installation readiness

[Hosted MCP and research](../protocols/mcp.md#remote-mcp-installation) require fixture staging,
strict public fetch, validated bindings and `https://mcp-staging.clockgrove.dev` exclusively.
Local fixtures never authorize production loopback.

The probe requires no pending/deferred wakes or `beacon.master` configurations, even disabled
`wave5-mcp`. Cleanup requests heartbeat removal and preserves model permission and budget changes.

[Dispatch](development.md#hosted-qualification) `qualify:wave5:mcp:staging` with staging approval.
The runner supplies `--out <dir>`. Pass the artifact root to
`pnpm qualify:wave5 --hosted-evidence <dir>` on that candidate. Without evidence,
`hosted MCP egress` stays pending. Locally expect `hosted only`.

- Requests and OAuth callbacks share one local installation owner, dedicated
  secret-provider connection and separate versioned credential keyring. Never use per-request
  adapters or reconnecting pools.
- Provider-session takeover fences old references; reconnect credentials after owner loss.
- Prerequisites: [database runbook](database.md#mcp-secret-provider-prerequisite).
- Actors and decision models cannot connect credentials, install, review or grant
  ([grant](#local-operator-lifecycle)).
- Distrust server descriptions, resources and prompts. Prompts never become policy.

## Moderation shadow report

Moderation and prompt-injection judging is observational: `allow`, `flag` or `block`, an injection
mark and five harm codes ([labels](../protocols/decision-shadow.md#moderation-and-prompt-injection)).

Bind `MODERATION_SHADOW_CONFIG`; supply `VERCEL_AI_GATEWAY_API_KEY` separately:

```json
{
  "policyVersion": "moderation-shadow@3",
  "modelAlias": "operator.moderation",
  "model": "perplexity/pplx-decider-v1.3",
  "confidenceThreshold": 6500,
  "maxCostMicrousd": 1000
}
```

`modelAlias` and `model` are required; the rest are defaults, 6500
[calibrated](../protocols/shadow-calibration.md#re-run). Omit the policy to disable. No answer
ever blocks a message.

**Local report.**

```sh
node scripts/moderation-shadow-report.mjs --output "$TMPDIR/moderation-shadow.json"
```

The output must not exist. It uses disposable PostgreSQL, a generated fixture world, labelled
messages and the scripted decider (`measurement: "scripted"`). The
default compares two policies on six messages; one to three are accepted (at most 18 decisions, ten
minutes). For an external world pass `--pack` with an absolute path. For real models, set
`MODERATION_SHADOW_CONFIG` or `MODERATION_SHADOW_MODELS`, supply the key and add `--live`; actor
replies stay scripted. Without a key it records `measurement: "model-unavailable"`.

**Persistent worlds.** POST `/v1/runtime/activations/moderation-report` with the triage report's
body. It needs the world-command grant, the `conversation` category and session participation,
covering only that principal's messages.

`models` gives labelled accuracy and cohorts per policy; `modelAgreement` compares pairs, which is not
correctness. Null cost is unknown. False positives and negatives follow the
[contract](../protocols/decision-shadow.md#reports).

Record candidates on issue 76.

### Moderation cases

The report command prints `caseCalibration` ([rules](../protocols/decision-shadow.md#cases)). Bind
it as an optional Worker secret. Unbound, no judgement opens a case; provider blocks still do:

```sh
pnpm exec wrangler secret put MODERATION_CASE_CONFIG --config infra/wrangler/<environment>.json
```

Members admitting `operator_evidence` read cases with `PostgreSqlModerationCases.list`;
[reviewers](../protocols/decision-shadow.md#review) use `PostgreSqlModerationReview(client,
artifacts, keyring)`, adding `conversation`; the keyring wraps each case's evidence key.
Failures log `moderation-case-failed` with a code; the turn continues.

A talk can return `conversation_muted` while its input is being stored. The accepting transaction
checks for a mute again after locking the session. An already accepted turn can resume after unmuting.

The owner applies and lifts [sanctions](../protocols/conversation-fibers.md#sanctions) with
`PostgreSqlModerationSanctions` under its own authorization: probing steps `rate_limited`,
`warned`, `suspended`; reviewed threats, stated minors (`stated_minor` cases), illegal content and child sexual exploitation only suspend,
the last setting `legal_report_at` for the operator's legal report. Turns answer
`principal_suspended`, `principal_rate_limited` or `principal_warned`.

### Moderation retention

The owner, admitting `operator_evidence`, keeps the [tiers](../protocols/decision-shadow.md#retention)
with `PostgreSqlModerationRetention`; refusals throw `ModerationRetentionRefusedError` (`CG064`):

- `dismiss(authorization, tenantId, caseId)` closes an open case no sanction rests on and shreds its
  evidence (a sanctioned case's goes a year after the lift; a held one's when the hold ends).
- `placeHold(authorization, tenantId, caseId, reason, heldUntil)` holds a case 1 day to 3 years,
  once a review read has sealed its flagged message (refused before).
  After a CyberTipline report, place `cybertipline_report` for at least one year: preservation is
  the operator's act, never automatic. `legal_request` covers other legal demands; `releaseHold`
  ends either early.
- `sweep` runs every five minutes from the scheduled handler, answering `{ shredded, retired }`
  (at most 100 each); a failure fails that invocation. Check it as the migrator:

```sql
SELECT count(*) FROM clockgrove.moderation_cases mc
 WHERE evidence_shredded_at IS NULL AND opened_at <= now() - interval '2 years'
   AND clockgrove.moderation_case_held(mc.tenant_id, mc.case_id) IS NOT TRUE;
```

A count above 0 that persists across runs means the sweep is failing.

### Actor-reply judging

Bind `ACTOR_REPLY_SHADOW_CONFIG` to a policy of the same shape (default `policyVersion`
`actor-reply-shadow@1`) to judge every committed actor reply
([codes](../protocols/decision-shadow.md#actor-replies)). One decide call per reply; the turn never waits.
Omit policy or key to disable it.

Each judgement is one `console.log` line, `{"event":"actor-reply-shadow", ...}`, and one
[telemetry](#moderation-telemetry) event, never the reply or its hash. The line is not a
[structured log](#structured-logs) record and has its own `schemaVersion` 1. Failures log
`actor-reply-shadow-failed` and `actor-reply-shadow-config-invalid`.

### Crisis referral

The one live judgement ([contract](../protocols/decision-shadow.md#live-crisis-referral)). Set
`crisisJudge` in the deployment environment. Deploy publishes it as `CRISIS_REFERRAL_CONFIG`:

```json
{
  "modelAlias": "operator.crisis-referral",
  "model": "<operator-selected-decision-model>",
  "priceUsdPerMTok": { "input": 0.1, "output": 0.4 },
  "maxOutputTokens": 64
}
```

These four are required (the verified price); defaults: `crisis-referral@1`, threshold 6500,
`maxCostMicrousd` 1000, `deadlineMs` 1500 (at most 5000). The pack needs a
`clockgrove.crisis-referral-policy`. The [evaluation](#moderation-category-evaluation)'s
`crisisReferral` gives false-trigger and miss rates, per-cohort trigger rates, latency against the
deadline and cost per turn against the ceiling; `--live` needs `crisisPriceUsdPerMTok` and
`crisisMaxOutputTokens` per model.

### Engine telemetry

The moderation endpoint also exports request traces and metrics. See [GenAI v1.37.0 fields](../adr/clockgrove-adr-otlp-json-exporter.md#engine-fields-and-metrics).

After [Grafana Cloud setup](../adr/clockgrove-adr-otlp-json-exporter.md#grafana-cloud-engine-alerts), the owner loads alerts from the repository root:

```sh
mimirtool rules load ops/grafana/alerts.yml
```

The group includes visitor report and play alerts per world. Configure the OTLP endpoint below and route
the group through the stack's notification policy. To tune a deployment, copy the
`ops/grafana` directory and edit the four `vector(...)` settings in its `alerts.yml`.
Use the same filename and group when loading the copy so it replaces the defaults.
Run `promtool test rules ops/grafana/alerts.test.yml` to check the shipped settings.
Adapt the sample expectations in your copy if you change them.

Route **ClockgroveVisitorReport** to the deployment operator. One new report in the last
15 minutes fires the alert for its world. Further reports keep it active until 15 minutes
after the last sample. The runtime emits `clockgrove_visitor_reports_event` once on insert,
with only the world ID. Retries add no sample. Check the private review queue for details.
Delivery is best effort, so check the queue even when alerts are quiet.

Both play alerts need at least five answers (`clockgrove_play_min_calls`) in 15 minutes.
Keep this above one. Missing samples cannot prove availability.

- **ClockgrovePlayFailed** fires for at least two failures (`clockgrove_play_min_failures`)
  above 10% (`clockgrove_play_failure_fraction` = 0.10). Break down
  `clockgrove_play_calls_event` by `clockgrove_play_kind` and `clockgrove_play_outcome`.
  Only `failed` counts against the threshold, including an unknown result after losing an
  owner reply. Check owner availability and command errors first. Rule refusals
  (`refused`), rate limits and overload (`held`) stay separate from failures and `done`.
- **ClockgrovePlaySlow** drops the world's longest wait and fires when the remaining
  mean exceeds 5 seconds (`clockgrove_play_slow_ms` = 5000). This ignores one outlier.
  Compare the `clockgrove.play.model.duration` and `clockgrove.play.world.duration`
  histograms in seconds for that world and kind. Check model routes and fallback if model
  wait dominates. Otherwise check place and database times in `play_call`.

To locate database waits, group `database_work` lines by `traceId`. Each line counts
only its own PostgreSQL flights (`roundTrips`), statements and distinct connections used.
A reused writer counts for the act leading each batch. `mostRepeated` counts sends of
the most frequent statement without logging SQL. `longestRun` advances from the deepest
flight already finished when a flight starts. Parallel flights can share a depth.
The tool line adds `longestRunWithOwners` for the chain through awaited owner replies.
`play_call` already includes those owners in its totals. Never add it to the lines.

Each outer MCP play tool or app turn contributes once, even on replay. The duration
covers admission through response creation. Model waits count once where they overlap.
The remaining time includes database and owner work. The delta counter `clockgrove.play.calls`
and total histogram `clockgrove.play.duration` accompany the event gauges used for
sparse windows. Calls before world resolution use `unassigned`. Start includes joining,
look includes other reads, and act covers changes. Explicit talk, picture and sound
requests have their own kinds. No player identifier or content is a metric dimension.

### Moderation telemetry

Inbound and reply judgements share one [contentless OTLP backend](../protocols/decision-shadow.md#telemetry).
Use optional Worker secrets, never `vars`. Deploy publishes the GitHub environment's
`TELEMETRY_OTLP_ENDPOINT` (HTTPS) and `TELEMETRY_OTLP_HEADERS`, required for services qualification.
Set the third manually:

```sh
pnpm exec wrangler secret put TELEMETRY_PSEUDONYM_KEY --config infra/wrangler/<environment>.json
```

Headers use the `OTEL_EXPORTER_OTLP_HEADERS` form (Grafana Cloud:
`Authorization=Basic%20<base64 instance:token>`); malformed, nothing exports. OTLP/HTTP JSON goes
unawaited to `<endpoint>/v1/logs`, `/v1/metrics`, `/v1/traces`; 10 s timeout, no retry, failures
and redirects dropped. Each judgement gives a log record, counter points and a span, with a per-world principal pseudonym when the key is bound.
Counters also reach `METRICS` per tenant and world. World block rate divides
`moderation_judgements` `inbound_block` by all `inbound_*` points. Injection rate divides
`moderation_injections` `detected` by all its points. `*_unanswered` counts low-confidence,
`cant_tell`, failed and skipped judgements.

### Moderation category evaluation

`MODERATION_CATEGORY_CASES` (253 messages, at least 25 per code, plus hate, self-harm-encouragement,
insult, hyperbole, benign and injection cohorts) and `ACTOR_REPLY_CASES` (52 replies) are written in
code; labels never reach the model.

```sh
node scripts/moderation-eval.mjs --output "$TMPDIR/moderation-eval.json"
```

Scripted by default; for real models set the policies as above and add `--live`. Bounds: a shared $2
cap (`MODERATION_EVAL_MAX_USD`), eight concurrent calls, thirty minutes. Per model the report gives
per-code misses and false triggers, per-cohort block rate and accuracy, `notBlocked`/`notBlockedRate`
over every block-labelled case, and actor-reply rates, spend, latency and
`costPerThousandUsd`. The questions are exported as `MODERATION_DECISION_QUESTION` and
`ACTOR_REPLY_DECISION_QUESTION`. Record real-model results on issue 76.

## Developer conversation CLI

`node scripts/runtime-chat.mjs --help` lists the commands. The CLI calls the authenticated HTTP API;
it grants no membership, opens no listener and stores no credential. Put the token in
`CLOCKGROVE_SESSION_TOKEN`, never in an argument, file or transcript.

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

- `create`, `list` and `read` manage sessions. `talk` is private Talk to the session actor. `say` is
  public, takes `--actor`, `--message-id` and `--text`, and adds no transcript entry.
- Retry an interrupted Talk with the same message ID and text; the server answers the stored turn.
- Output is JSON on stdout; failures exit nonzero with a safe stderr message. Each invocation has a
  two-minute deadline.
- URLs must be HTTPS, or HTTP on loopback. Redirects are refused.
- `create` and `say` use the `cli` channel. `--thread` on `create` reuses a stable thread; omitted, it
  opens a new session.
- There is no CLI consent command. Replies pass the governed delivery boundary
  ([channels](../protocols/channels.md#governed-outbound-delivery)).

## Population over generations

A world reproduces as long as it runs. Limits are pack behavior-policy settings,
all fail-closed:

- `policy.lifecycle.reproduction.maxPopulation` (per kind, `schemaVersion: 2`; declared by the pack,
  1 to 12,800) limits living and gestating actors of a kind; a conception past it is excluded
  `population-cap`.
- The entity budget (fixed engine bound, 12,800) covers the living, other objects and the dead still
  named; a conception needing more is excluded `population-cap`.
- Lifecycle lineage (fixed engine bound, 102,400 dead) keeps the dead for Why and family links; past
  it the earliest dead no living actor names leave the state; the journal keeps their events.

A birth that finds 128 or more records or entities first moves the dead from `state.entities`,
wellbeing and counted lifecycle entries into `state.lifecycle.lineage`
([kernel lifecycle](../../packages/kernel/docs/lifecycle.md)), through the journaled `lifecycle.born`
event.

## Local operator lifecycle

Remote MCP installation runs through `POST /v1/runtime/mcp/<action>`. It needs `runtime:mcp-install`
and `operator_evidence`; world owners hold the grant by default.

- `list` lists installations.
- `connect`, `connect-static`, `oauth-begin` and `oauth-callback` connect an HTTPS endpoint
  anonymously, with a static token, or by OAuth (a registered public client). Credentials stay in the
  isolated provider, never the journal.
- `review` reviews a tool's exact pin and effect class. All remote text is untrusted. Tools start
  disabled at `external-write`; resources and prompts stay disabled.
- `bind` binds tools to an actor, narrowing input fields, destinations, calls per turn, effect class,
  microdollar budget and expiry. Empty lists allow none. `enabled: false` revokes a binding and keeps
  its audit.
- `refresh` rediscovers. A changed tool is drifted and disabled until re-reviewed. A failed
  credential refresh disables the installation.
- `revoke` removes all remote admission. Revocation is canonical before remote credential cleanup;
  uncertain cleanup never restores enablement.

Actor admission reloads canonical state before each proposal. Remote execution needs the separate
governed research composition.

**On a local world.** `pnpm dev:world` composes the operator (`apps/runtime/local/world-entry.ts`)
and gives its owner `runtime:mcp-install`.

- Its network reaches only `https://mcp.fixture.clockgrove.test` (`apps/runtime/local/mcp-fixture.ts`):
  one `lookup` tool at `/anonymous`, `/static` (bearer `local-mcp-fixture-token`) and `/oauth`, named
  in the ready line's `mcp`. Any other host is refused `private_or_unresolved_target`.
- Finish OAuth with `oauth-callback` carrying the `authorizationUrl`'s `state`, the fixture issuer as
  `iss`, and any `code`.
- `lookup` answers `fixture` to every query except `unanswered`, which it never answers, so a write's
  outcome is uncertain.
- The world composes governed research (`researchConfiguration`) and binds the
  `local-external-effects` queue, so a bound tool's call runs through `/v1/runtime/effects/*`. The
  [development runbook](development.md#local-world) lists the ready line.

**Composition.** `composeMcpOperator` takes separate runtime and direct secret PostgreSQL URLs, a
dedicated versioned credential keyring, the test-only network port, registered OAuth clients and a
provider capacity. The Wrangler configuration binds `MCP_OPERATOR_DO` to `McpOperatorDO`, which owns
PostgreSQL sockets across requests; without it the MCP routes are unavailable.
`RuntimeComposition.mcpConfiguration` supplies actor revision notifications. Never substitute
`ARTIFACT_KEYRING`, runtime database privileges, transaction pooling or a per-request provider.
Closing the owner disables its credential installations; after owner loss, revoke and reconnect under
a new identifier.

## Local world scenarios

`pnpm dev:world --scenario <name>` loads `<pack>/local-scenarios/<name>.json` outside hashed content.
`apps/runtime/local/scenario.ts` uses only client requests before reporting `"scenario": "<name>"`
on readiness. Failure prints the step, status and answer to stderr and exits 1.
Pack, scenario and `--seed` reproduce state except generated IDs, timestamps and credentials.

Scripted actors (`scriptedConversationReply` in `apps/runtime/src/conversations.ts`) accept Talk
texts `fixture:offer <objectId> <kind>`, `fixture:stale-offer <objectId> <kind>` and
`fixture:use <capability> <json>`.

Each [fixture scenario](../../worlds/fixture/reference/local-scenarios/) opens an owner conversation with `fixture.keeper`.

| Scenario | State | Read it with |
| --- | --- | --- |
| `runs` | A completed run for message `runs-1`: `context_retrieval`, `model_attempt`, a `world_command_proposal` refused `precondition_failed`, `commit`. | `/v1/runtime/runs/search`, `/v1/runtime/runs/inspect` |
| `grants` | The keeper used `perception.list` (message `grants-1`); its grant is unrevoked. Revoke it via `/v1/runtime/activations/configure` with `revokedCapabilities`. | `/v1/runtime/activations/inspect` (`grants`) |
| `conversations` | A deferred activation (`conversations-threshold`, `policy_denied`); message `conversations-1`'s offer refused `revision_conflict` after a purchase. | `/v1/runtime/activations/inspect`, `/v1/runtime/conversations/read` |
| `approvals` | Installation `fixture`, `lookup` reviewed `external-write` and bound. Heartbeat `approvals-unanswered` left an approved call `tool_uncertain` (`resolve` it). Heartbeat `approvals-cedar` left a call `approval_waiting` (`decide` it). | `/v1/runtime/effects/approvals`, `/v1/runtime/effects/uncertain`, `/v1/runtime/turns/status` |
| `research` | `lookup` reviewed `read`; heartbeat `research-lookup` called it with effects held, so the turn is `tool_waiting` for the whole session. | `/v1/runtime/activations/inspect`, `/v1/runtime/turns/status`, the runs routes |
| `showcase` | [North-star](../../tests/e2e/north-star/README.md) elder and kit, paused 250 seconds before midnight on day 113. Keeper has reviewed `lookup` and empty conversation. Showcase-only `principal-runtime` has `runtime:world-ingest` for [rain](../protocols/captured-observations.md). | `/v1/runtime/world-status`, `/v1/runtime/mcp/list`, `/v1/runtime/conversations/read` |

Showcase selects the scripted journey’s weather and consolidation policies before seeding. The journey supplies rain.

Research and approvals use heartbeats (`nextWakeAt` 1) because owner Talk lacks research capability.
`fixture:use` proposes one call per turn. `TurnFibers.run` skips turns awaiting approval.

**Pack scenario format.** A JSON object with `scenarioVersion` 1, a one-sentence `description`
and 1–64 ordered `steps`.

| Step field | Meaning |
| --- | --- |
| `as` | `"owner"` or `"player"` |
| `post` | `"/v1/runtime/<route>"` |
| `body` | JSON; `${tenantId}`, `${worldId}`, `${timelineId}`, `${spaceId}` and saved variables are replaced; exactly `${scope}` becomes the scope object |
| `save` | `{ "<variable>": "<dot.path>" }` |
| `expect` | `{ "<dot.path>": "<expected string>" }` |
| `status` | expected status, default 200 |
| `ends` | `"receipt"` (a Talk's last frame) or `"waiting"` (a turn left waiting) |
| `poll` | `true`: resend every 250 ms until `status` and `expect` match and every `save` path is non-null |

Each step must answer within 30 s (`STEP_TIMEOUT_MS`). Top-level `"externalEffects": "held"` starts
without the external-effects consumer (default `"consumed"`). Unknown keys refuse the file; an unknown
variable fails its step. Use fixed IDs so runs repeat.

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

`pnpm test:db` tests each scenario through `@clockgrove/client`. Approvals runs alone; the others start five worlds concurrently.

## Local world clock

For a [local wall-clock jump](../../packages/world-toolchain/README.md#run-a-local-world),
`POST /v1/runtime/clock/advance-wall` with the ready owner's bearer, scope and a positive
safe integer `spanMs`. The whole runtime keeps ticking from the new time until shutdown.
Due space alarms run before one news sweep at the destination. Quiet hours and absence
use that time. A successful response contains `nowMs` (epoch milliseconds). Repeating
a span advances twice. Deployed Workers return `404 local_clock_unavailable`.

A `pnpm dev:world` world is born paused (`running: false` until `ResumeWorld`). The ready
line says `"clock": { "running": false, "advance": "<origin>/v1/runtime/clock/advance" }`.

`POST {origin}/v1/runtime/clock/advance` takes the owner credential (`runtime:world-clock`) and
`{ "tenantId", "worldId", "timelineId", "spaceId" }` with exactly one of:

- `spanMs`: positive simulated ms past the space's current time (repeating it moves twice);
- `throughMs`: absolute simulation time to reach (safe to repeat; at target it answers
  `"commands": 0`).

Each advance runs due work one deadline per transaction, settles the space at the target, then
takes the snapshots now due.
Each step reaches scene subscribers as it commits. Advance each ready-line `spaces` entry you watch.

- **200** `{ "simulationTime", "revision", "commands", "complete" }`. A request runs at most 32
  clock commands (`LOCAL_ADVANCE_MAX_COMMANDS`). Paused replies include the revision after rule
  effects settle within the same 30 s deadline. Rule commands do not count.
  `"complete": false` means advance again.
- **Refusals:** `400 invalid_clock_advance`; 401; `403 authorization_refused` (the player);
  `404 space_not_found`; mailbox or rule catch-up 503s with `retry-after`. A timed-out advance may
  have committed. Retry the absolute target.
- Any world whose `PROVIDER_ENVIRONMENT` is not `local` answers `404 local_clock_unavailable`.

With the clock paused, the same pack, `--seed`, scenario and advances give the same revisions and
times. `ResumeWorld` and `SetClockPolicy` still run on unrepeatable wall time.
`apps/runtime/test/dev-world.journey.postgres.test.ts` (`test:db`) proves it;
`apps/runtime/test/cloudflare-entry.test.ts` checks the production refusal.

## Proactive delivery configuration

The activation configure route accepts optional
`configuration.delivery: {"urgency":"normal","quietHoursBehavior":"delay"}`, requesting private
delivery of that activation's reply. The source session must belong to the participant and actor.
Coalesced wakes share the leader's delivery intent.

Recipients set consent with `POST /v1/runtime/deliveries/consent`. It defaults off, per actor and
world timeline. It needs the observe grant, the `conversation` ceiling and own session participation;
the recipient is the bearer. A wake never grants consent.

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

This allows at most 20 lifetime delivery units, with quiet hours 22:00 to 07:00 recipient time.
`enabled: false` revokes. Each change increments the policy version, which pending requests recheck.
Lowering capacity below reserved units is refused.

- Delivery is recorded before activation settlement; retries reuse the receipt and activation key.
- Activation alarms resume delayed deliveries. Each callback persists a successor first and reads
  pending deliveries from PostgreSQL.
- Dispatch rechecks consent, membership and quiet hours.
- No external messaging provider is configured. See the [channel protocol](../protocols/channels.md);
  `apps/runtime/test/proactive-delivery.journey.postgres.test.ts` proves the producer.

## External-effects recovery

The local research composition runs a typed consumer for admitted effect intents on the
`external-effects` Queue ([MCP execution boundary](../protocols/mcp/effect-ledger.md#queue-execution-boundary),
[canonical admission](../protocols/mcp/effect-ledger.md#canonical-read-admission)). Hosted
activation stays guarded.

**Kill switch.** With the privileged admission connection, call
`PostgreSqlMcpReadAdmission.setSwitch(target, true)`. Targets: `{scope: "global"}`,
`{scope: "world", tenantId, worldId}`, or `{scope: "installation", tenantId, worldId, timelineId,
installationId}`. The runtime role cannot touch these rows. Equivalent global SQL:

```sql
INSERT INTO clockgrove.mcp_read_switches(scope,disabled) VALUES ('global',true)
ON CONFLICT(scope,tenant_id,world_id,timeline_id,installation_id)
DO UPDATE SET disabled=excluded.disabled;
```

New reservations and the pre-execution check see a committed fence; refused intents record
`kill_switch`. Calls already sent need reconciliation. Re-enable with `setSwitch(target, false)`. Never
erase intents, attempts or capacity to clear a fence.

**Inspecting a call.** Read `effect_intents` and `effect_attempts` by full tenant/world/timeline/effect
identity, and `mcp_read_retry_refusals` for a conflicting retry. The intent links actor, principal,
run, call, grant, policy version and argument hash; the attempt links disposition and encrypted result.
A started attempt stays in flight: never reset it or retry under a new identity. Queue redelivery
cannot show whether an interrupted call finished.

### Reading a research call

A `[tool:<callId>]` citation links to tool evidence, readable only with the run-inspector grant and
ceiling. The inspector shows message, run, call, grant, effect and result IDs, status and Queue
latency.

Configure local research only through trusted composition: an isolated privileged canonical client,
the encrypted artifact store, the pinned network port, the installation-owned adapter and the
`external-effects` publisher. Never substitute global fetch, a plaintext store, a per-call provider or
an inline MCP call.

**Lost attempts.** The executor writes `heartbeat_at` every 15 s (`ATTEMPT_HEARTBEAT_MS`,
`research.ts`). The sweep reconciles an attempt only when its last heartbeat (or `started_at`) is over
60 s old (`ATTEMPT_RECONCILIATION_MS`), rechecked under the intent lock in the terminal write
(`PostgreSqlEffects.complete`, `leaseExpiredMs`). `attemptHeartbeatMs` may shorten the beat (whole ms,
above 0, at most 15 s); the 60 s window is fixed. A sealed result is reused; an absent one becomes
`tool_uncertain`.

### Recording an uncertain-write finding

On fixture staging, `clockgrove_runtime` appends scoped [resolutions](../protocols/mcp/writes.md#uncertainty-resolution)
through `/v1/runtime/effects/resolve`. The executor has no ledger access.

1. Confirm the attempt is terminal `uncertain`. If its intent is unsettled, call
   `PostgreSqlEffects.reconcile(address)` first; it never invokes transport.
2. Check the provider through your own authorized channel: `done` or `failed`. If unknown, leave it.
3. Trusted composition calls `PostgreSqlEffectResolutions.resolve({ ...address, attemptId,
   resolvedBy, disposition })` with the operator's principal.
4. An identical finding returns the existing record; a conflicting one is refused. Intent and attempt
   stay unchanged; nothing is resent or released.

A safe retry needs declared idempotency, a fresh exact approval and a new call/effect identity. The
default declaration `none` refuses retry.

## First-party world MCP connection

`/mcp` serves a world to a member's own MCP client under the member's world authority. It
authenticates with a token from a [trusted issuer](#trusted-token-issuers); the engine issues no MCP
credential and shows no consent screen. Talk stays on the session path.

### Configure the service

1. Configure `TRUSTED_ISSUERS` and identity links as for any client. The token's audience must be one
   the issuer is trusted for.
2. Deploy sets `RUNTIME_ORIGIN` to `https://<domains.runtime>`; the resource is `RUNTIME_ORIGIN/mcp`.
   Without it, `/mcp` answers 503 `mcp_unavailable`. A local world binds none, and `pnpm dev:world`
   relays no MCP.
3. Route `/mcp` and `/.well-known/oauth-protected-resource[/mcp]` to the runtime.

No configuration adds a member, link, persona or grant.

### Connect

Point a stateless MCP client at `https://YOUR_ORIGIN/mcp`. An unauthenticated request gets a Bearer
challenge naming `https://YOUR_ORIGIN/.well-known/oauth-protected-resource/mcp`, which lists the
trusted OIDC issuers as `authorization_servers`. A client sends `Authorization: Bearer <token>` on
every exchange and fetches a fresh token at expiry. Never put a token in a URL, tool argument,
transcript or file.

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

The SDK's stateless protocol is `2026-07-28`. A `2025-11-25` client is served statelessly through the
SDK's legacy lane with no session ID, so it must not rely on sessions, the GET stream or
server-to-client requests.

| Tools | Need |
| --- | --- |
| `world_directory`, `world_status`, `entity_inspect`, `command_receipt`, `run_receipt`, `run_search`, `model_call_search`, `world_journal`, `event_why` | the existing read authorization of each API |
| `runtime_state` | `runtime:world-inspect` and `operator_evidence`, with the inspector's redaction and RLS |
| `runtime_action` | `runtime:world-operate`, with the actions API's audit and limits |
| `world_start`, `world_enter`, `world_invite`, `play_remove` | `runtime:world-command` ([private worlds](../protocols/private-worlds.md)) |
| `media_status`, `media_collect`, `media_send` | `runtime:world-observe` and a persona ([player files](../protocols/player-media.md#routes)) |
| `command_submit` | the canonical command envelope ([world commands](../protocols/runtime-world-commands.md)) and its grants |
| `changeset_prepare`, `changeset_apply` | always refused `changesets_unavailable_until_wave_7` |

Why shows the MCP channel, named by the verifying issuer
([readiness contract](../protocols/mcp/world-tools.md#command-attribution-and-receipts)).

### Limits and revocation

- Per principal, across tokens, connections and worlds: 60 exchanges and 240 work units per database
  UTC minute (`clockgrove.reserve_world_mcp_request`). A request costs one unit plus one per started
  4 KiB of body.
- Bodies cap at 128 KiB, tool arguments at 64 KiB. An oversized or invalid body is charged the
  maximum.
- Refused and failed exchanges keep their reservation; a storage failure refuses execution.
- No exposed tool invokes a model.

To stop a member, revoke the principal, membership or identity link (the next exchange is refused),
or stop the issuer; an issued token works until expiry. Remove `RUNTIME_ORIGIN` to disable `/mcp`.
Accepted commands keep their receipts.

### Local proof

```bash
pnpm exec vitest run --config apps/runtime/vitest.runtime.config.ts apps/runtime/test/world-mcp-public.postgres.test.ts apps/runtime/test/world-mcp-server.postgres.test.ts apps/runtime/test/world-mcp-operations.postgres.test.ts apps/runtime/test/world-mcp-admission.postgres.test.ts
```

`world-mcp-public.postgres.test.ts` drives test-issuer tokens and a real SDK client through the
production Worker, native owners and PostgreSQL. It covers foreign-scope and private-data attacks,
current grants, attribution, Why and revocation.

### Human effect controls

POST `/v1/runtime/effects/<action>` with a verified token. Each action rechecks scoped grants.
Fixture staging permits only `uncertain` (inspect without `sessionId`), `resolve` and `retry` via `clockgrove_runtime`
with `runtime:world-operate`. Locally, `approvals`, `approval`, `decide`, `revoke` and session-scoped
`uncertain` also accept `runtime:world-observe`.

- Inspect the exact arguments before `decide` (`approved` or `denied`) or `revoke`. Missing artifacts
  or mismatched hashes refuse approval; denial and revocation still work.
- `resolve` takes full scope, effect and attempt IDs, and `done` or `failed`. It never resends the
  call.
- `retry` needs declared idempotency and a fresh exact approval under new identities
  ([governed writes](../protocols/mcp/writes.md#governed-writes-and-human-controls)).

**Approver.** `WORLD_APPROVER` (the world's `runtime.json` `approver`) names who approves
protected writes routed to an operator, such as an actor's proactive call: `{"principal":"<id>"}` or
`{"role":"<role>"}`.

- The approval goes to that principal, or the one current operator holding the role
  (`runtime:world-operate`, `conversation` category). With none, the call is refused
  `approval_revoked`.
- Absent, or a role two operators hold: refused `approver_unconfigured`. Any other value refuses the
  composition.
- A member holding the capability's grant approves their own call.

Approvals expire after 600 s by default. A pending call that loses its grant, installation, binding or
membership is refused canonically; restore nothing to approve it.
