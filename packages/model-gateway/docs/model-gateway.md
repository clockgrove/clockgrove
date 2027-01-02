# Model gateway

All cognitive features use the provider-neutral `ModelGateway` port (`src/port.ts`).
Only `src/ai-sdk.ts` imports provider SDKs.

## Port

```ts
interface ModelGateway {
  stream(request: ModelRequest, signal?: AbortSignal, onText?: (delta: string) => void): Promise<ModelOutcome<string>>;
  generateObject<T>(request: StructuredModelRequest<T>, signal?: AbortSignal): Promise<ModelOutcome<T>>;
  decide(request: DecisionRequest, signal?: AbortSignal): Promise<DecisionOutcome>;
  inspect(alias: string): ModelRouteStatus;
}
```

Requests supply `alias`, `callId`, `attribution`, `system` and `messages`.
Local decision adapters receive runtime attribution including `traceId` and, for commands, `commandId`.
Provider payloads, request hashes and returned records exclude both IDs.
Accounting sinks receive them separately, plus decision route ID, provider and available failure
HTTP status. Sink errors propagate.
Talk uses `accounting: "settle-with-turn"` because `sendActorStep` persists returned records.
With decision aliases, `createModelGateway` requires callable `accounting.recordDecision`,
rejecting `"settle-with-turn"`.
`generateObject` also takes a Zod `schema`. See [`decide`](#decide).
Attribution names tenant, world and actor, with optional session, run, principal and persona.
Shared consolidation uses `actorId: null`, a family, space or world `audience`, and the world system principal.

Outcomes carry accounting plus a `completed` value or `failed` code and `retryable` flag.
Provider faults resolve. Unknown aliases and missing adapters throw at call and creation respectively.

| Code | When |
| --- | --- |
| `unavailable` | All routes failed (credentials, breakers, HTTP, connectivity). |
| `timeout` | Final route timed out. |
| `rate_limited` | Final route returned 429. |
| `request_rejected` | 4xx except 401, 402, 403, 408 and 429. |
| `refused` | Model declined (`content-filter`). |
| `invalid_output` | Invalid JSON or schema mismatch. |
| `input_too_large` | Returned `inputTokens` exceeds `maxInputTokens`. No attempt. |
| `budget_exceeded` | Reservation or `admitFallback` denied. |
| `cancelled` | Caller aborted. |

## Aliases and routes

An alias (`ModelAliasDefinition`, `src/aliases.ts`) pins:

- `policyVersion`;
- its ordered routes;
- `maxInputTokens` (the most input every route accepts) and `maxOutputTokens`;
- timeouts: `firstByteMs` until the first text, `idleMs` between later text, `totalMs` per route attempt.

A route pins its provider (`scripted`, `vercel-ai-gateway`, `openrouter` or `anthropic`), the provider's model name, a
credential reference and its price in USD per million tokens (equal to microdollars per token). Callers
never see provider or model names.

Aliases are world configuration passed to `createModelGateway`. `productionAliases(conversationAlias,
pilotAlias)` builds the production route policy; `PRODUCTION_ALIASES` names them `actor.conversation` and
`actor.pilot`. Both aliases have two routes serving Claude Opus 5.5 at $4 input and $20 output per
million tokens, so a fallback never changes policy or eval identity:

1. `vercel-ai-gateway/claude-opus-5.5`: model `anthropic/claude-opus-5.5`, credential
   `VERCEL_AI_GATEWAY_API_KEY`.
2. `anthropic/claude-opus-5-5`: Anthropic directly, model `claude-opus-5-5`, credential
   `ANTHROPIC_API_KEY`.

Production bounds:

- **Tokens.** Input is at most 998,976 tokens: the 1M-token context less the 1,024-token output cap.
  Context assembly sizes its budget from this limit and keeps turns small
  ([context assembly](../../../docs/protocols/context-assembly.md#decided-limits-and-retention)). The
  runtime refuses a world model configuration whose actor alias has `maxInputTokens` below 311,944: the
  actor request's fixed parts (311,920) plus one token of context. The error names alias, limit, fixed
  parts and minimum.
- **Timeouts.** First text within 15 s, then at most 10 s of silence, and 60 s per route attempt. A [turn](../../../docs/world-and-play.md#words-with-no-special-meaning)
  that falls back after a first-byte timeout lasts at most 15 s + 60 s.

A reply cut at the output cap completes with `finishReason` `length`; a structured one fails
`invalid_output`.

## Gateways

`MODEL_GATEWAYS` (`src/gateways.ts`): `vercel` (provider `vercel-ai-gateway`, `VERCEL_AI_GATEWAY_API_KEY`)
and `openrouter` (`OPENROUTER_API_KEY`). `modelGatewayName` maps unset or blank to `vercel`; an unknown
name throws. Both name models `vendor/model`, so ids pass through. `openrouter`
routes stream through `createOpenRouter().chat(model)` (`@openrouter/ai-sdk-provider`) and report
cost from `usage.cost`.

`aliasesThroughGateway(aliases, name)` moves each `vercel-ai-gateway` route to the gateway (same model
and price; the gateway's id prefix and credential; no `baseURL`), keeps `scripted` routes and the
gateway's own, and drops others (the `anthropic` fallback), so no call or key leaves it. `decisionAliasThroughGateway` does the same.
Budgets, records, costs and replay are provider-neutral. A new gateway is one registry entry and an
adapter branch. The `dev:world` spend host forwards only to the selected gateway (Vercel by default,
or OpenRouter with `--environment` and `modelGateway: "openrouter"`).

## Routing, fallback and breakers

Routes are tried in order; the next only when the current one sent no text and ended
`skipped_breaker_open`, `credential_missing`, `timeout_before_first_byte`, `rate_limited` or
`unavailable`. There is no fallback after:

- **Any outcome after first bytes** (timeout, mid-stream `overloaded_error`): a second route would
  duplicate text.
- **A rejected request** (`request_rejected`): it would fail everywhere, so it ends at once, not
  retryable, without charging the breaker. 401-403 (credential or account) and 408, 429 (transient) stay
  `unavailable` or `rate_limited`.
- **Refusal or invalid output.** The model answered; another route would be a silent switch.
- **Cancellation.**

The SDK makes no retries (`maxRetries: 0`); every retry or fallback is the gateway's, recorded.

**`admitFallback`**, from a caller with its own cap, is asked before each fallback route with that
route's worst case, including a cold cache write through any mark (`routeCostCeilingMicrousd`).
False ends the call `budget_exceeded` (not retryable), decision `budget_refused`, keeping
prior attempts. A rejection records the attempts (decision `exhausted`), passes the record to optional
`onAdmissionError` and rethrows the original error even if that observer fails.

**Breakers** (`src/breaker.ts`), one per route, in memory:

- Timeouts (before or after first bytes), `rate_limited` and `unavailable` count as failures.
- Three consecutive failures open the breaker; calls then skip the route (`skipped_breaker_open`).
- After 30 s it is half-open and admits one trial call: success closes it; failure or no verdict
  reopens it. A success admitted before it opened also closes it.
- `inspect(alias)` reports each route's state and consecutive failures; it shows `half_open` after the
  cooldown, though the recorded state moves only on a call.

The call that changes a breaker reports `breakerTransitions` (`routeId`, `from`, `to`,
`consecutiveFailures`, `at`), absent when nothing changed, on the `RouteAttempt` (`stream`,
`generateObject`) or `DecisionCallRecord` (`decide`). The runtime stores actor model calls on
their run ([runs](../../../docs/protocols/runs.md)). To fit that table, creation refuses
aliases over 8 routes (`MAX_ALIAS_ROUTES`) and alias names or route ids over 256 bytes
(`MAX_ROUTE_NAME_BYTES`). A call reports at most 16 transitions.
Runtime wake-triage and moderation gateways are built per turn, each with a fresh breaker reporting
only that turn's transitions.

## Budget

The gateway first measures the input (`inputTokenBound`, exported): UTF-8 bytes of system text as sent,
messages and JSON schema, plus 8 tokens per message and 16 for framing, never below the real input (a
token is at least one byte). A measure above `maxInputTokens` ends the call `input_too_large`, decision
`input_refused`, before any reservation or provider call. Context assembly sizes prompts, memories
included, by the same measure and limit, so they are never refused for size.

The gateway then reserves the call's ceiling against the scope `<tenantId>/<worldId>` through
`ModelBudgetPort` (`requestCostCeilingMicrousd`): the maximum over routes of measured
input × input price + `maxOutputTokens` × output price plus any cache write premium
through the mark (including system and schema). An unmarked 20,000-token measure on a
production alias reserves 100,480 microdollars. `costCeilingMicrousd(alias)` assumes the whole input limit can be written.

A refused reservation ends the call `budget_exceeded` before any provider call. Afterwards the
attempts' summed cost settles it; if a route streams text, completes or refuses without full usage
(even textless), `costMicrousd` is `null` and the whole reservation stays spent. Nothing in a prompt can change a reservation or a breaker.
`InMemoryModelBudget` is the in-memory ledger.

## Accounting

Every call writes one `ModelCallRecord` to the `ModelAccountingSink`:

- `callId`, `alias`, `policyVersion` and the caller's `attribution`;
- `decision`: `primary` (the first route ended the call), `fallback` (a later route did), `exhausted`
  (every route failed over), `input_refused`, or `budget_refused` (reservation
  or `admitFallback` refused);
- one attempt per route tried: route, provider, pinned model, `responseModel` (as
  reported), outcome, HTTP status, latency, time to first text, input and output tokens, cost in
  microdollars, the gateway-reported cost in USD when given, and the finish reason;
- `reservedMicrousd` and `costMicrousd`;
- `requestSha256` and `outputSha256`, hashes of the canonical request and the output text (never the
  texts).

`null` means unknown, not zero. Charge output and ordinary input at pinned prices. For [Opus 5.5](https://platform.claude.com/docs/en/models/opus-5-5/overview),
subtract reported cache reads and writes from total input and charge them at $0.20 and $5 per million respectively.
Talk records `cachePrefix` slice offsets before the scene in system text and after the untrusted catalog in user text.
The provider receives standing instructions including the personal details rule, then the catalog.
The SDK requests five-minute ephemeral caching through that block on both gateways. Scene, memory policy,
assembled context and current speech follow. Every step still generates a fresh answer.

## Credentials

A route names a credential reference, never a value. `AiSdkRouteAdapter` resolves it through its
`CredentialResolver` at call time; `environmentCredentials` reads the process environment. The key goes
only into the authentication header: `x-api-key` for Anthropic, `Authorization` for
Vercel AI Gateway and OpenRouter. The key never enters a prompt, request body, outcome, record or error.
The adapter replaces the SDK's error logger with a no-op, and a provider fault keeps only its class and
HTTP status. A route with a missing credential records `credential_missing`, skipped without a network
call.

## Personal details

`stream` and `generateObject` append `PERSONAL_DETAILS_RULE` to the system text they send
(`withPersonalDetailsRule`, idempotent): no real person's personal details. `decide` (labels) gets
none. `inputTokenBound` counts the rule; `requestSha256` covers the caller's request.
See [personal details](../../../docs/protocols/personal-details.md).

## Safety identifier

`ModelGatewayOptions.safetyIdentifier` resolves, once per `stream`, `generateObject` or `decide` call
whose attribution names a `principalId`, a pseudonymous per-principal identifier. Every
route tried gets it; nothing is sent without one; it enters no record. Vercel AI Gateway routes
send `gateway.user`, `openai.safetyIdentifier` and `anthropic.metadata.userId`; direct Anthropic
routes only the last; OpenRouter routes only `user`. Vercel embedding and transcription
requests send it as `gateway.user`. A throwing
resolver rejects the call. A provider block (`refused`) is never retried.

## Visitor referee

`proposeVisitorReferee(gateway,request,signal?)` calls `generateObject` once without fallback.
Attribute alias/callId, authenticated tenant/world/principal/persona, space audience, null actor.
Send action/tool/target, conditional facts and exact offers. Conditional schemas allow offers or none.
Recognized rejected proposals remain `invalid_output` and only explain refusals.
Kernel checks `value.proposal` against pack policy. Destroy/kill require visitor confirmation.
Explain refusals. Retain failure receipts/nullable costs.

`visitorRefereeDecision(menu)` fits one Choice with an option per offer plus `none`.
In typed play the runtime adds a closed question to the same call for the
start of a second act, with masked word labels or `none`. A constrained strike
can carry the same choice as `next` beside its proposal.
Typed play reserves another label, `which`, for ambiguous requests. It carries the
previous act and words in masked state. For clarification, a nomination question
picks a remaining match or `none` without offering `which` again.
`proposal(label)` maps back (else `undefined`). Player text stays in `state`.
`visitorRefereePages(menu, alias)` partitions in order under the alias's `maxOptions`
and `maxInputBytes`. It shortens descriptions before splitting for size and yields
`undefined` if one offer cannot fit. `privateRefereeAlias()` supplies the default limits.
It allows 12 s per decision so the provider can wake after a quiet spell.

`planVisitorRefereeCall(gateway,alias,request)` returns `undefined` on missing primary, alias mismatch
or oversize. Before one `send(signal?)`, commit primary
`ceilingMicrousd=max(1,ceil(cost(input+schema,maxReply)))`.

## Decide

`decide(request, signal?)` asks a bounded Choice, Score or Boolean question: the caller lists the options
(or score levels, or the yes/no question) and the model answers one label with a probability. It uses
Vercel AI Gateway's decisions endpoint (`AiSdkDecisionAdapter`, AI SDK `experimental_decide`) or, on
`openrouter`, OpenRouter's Decisions API (`evaluationModel`; uncapped, so `maxOutputTokens` fails
`request_rejected` unsent),
with no streaming, structured output or fallback chain. The crisis judge explicitly opts into
OpenRouter structured chat for capped choice calls. It uses a chat model with a token limit,
a model-reported confidence and probabilities for named boolean questions. The same request
byte limit, deadline and accounting apply.

- **Aliases.** `decisionAlias({ alias, model, ... })` maps a name to one route. Defaults: 8 KiB of input,
  a 5 s timeout, a 1000-microdollar ceiling, credential `VERCEL_AI_GATEWAY_API_KEY` (on `openrouter`,
  `OPENROUTER_API_KEY`). The model is configuration, never code.
- **Named questions.** `questions` adds named questions about the same state. A name
  matches `^[a-z][a-z0-9_]{0,63}$` and is never `q`, the primary question's name. A `completed` outcome
  carries their `answers` by name. A reply that leaves one unanswered fails `unavailable`, priced like an
  answered call. Their bytes count toward the input bound and hash.
- **Order of checks.** Input byte bound, cancellation, breaker, then budget reservation. A timeout
  settles the whole reservation and records a null cost.
- **Failed-call cost.** `ProviderFailure.billing` says what a failure may have billed. A call answered
  before failing (refusal, an answer the SDK rejects) is priced from reported usage, or unknown. Only
  unbilled failures (missing credential, HTTP 400-404, 413, 429) cost zero and release the reservation;
  others (408, 5xx, unknown status, cancellation) record null cost and settle it all.
- **Outcome.** `completed` carries `{ type, label, confidence }` (Score adds `score`); `failed` carries a
  `ModelFailureCode`, `retryable` and the record. `confidence` is the model's probability for its label,
  or `null`. Correct answers have shown confidences of 0.5 to 0.8, so set thresholds per decision.
- **Record.** Every call writes a `DecisionCallRecord` through `ModelAccountingSink.recordDecision`: model,
  response model, outcome, label, confidence, latency, cost in microdollars, `reservedMicrousd` (0 when
  refused before reserving), the request hash, `providerCalled`, and the reported `inputTokens` and
  `outputTokens` (0 when not called, null when unknown). Cost uses reported cost, then tokens × configured price, then null.
  `decisionAlias` without `priceUsdPerMTok` is unpriced; explicit zero is priced. Unknown cost settles the full ceiling.
- **Request evidence.** `decisionRequestText` serializes [decision inputs](../../../docs/protocols/runs.md)
  as JSON [alias, policy version, state, question, optional named questions, optional versioned
  prompt name]. The gateway hashes its UTF-8 bytes.
- **Scripted decider.** `ScriptedDecider` answers from a per-route script of `answer`, `http` or `refusal`
  steps. Script exhaustion returns `unavailable` with zero cost.
  See the [offline compiler route](../../../docs/protocols/authoring-workflow.md#offline-compiler-route).

The [decision shadow](../../../docs/protocols/decision-shadow.md) tier, wake triage
(`WAKE_TRIAGE_CONFIG`), moderation and prompt-injection judging each configure their own
`decide` alias and model. See the [runtime runbook](../../../docs/runbooks/runtime.md#wake-triage-shadow-report).

## Tests

Offline `pnpm test` journeys run the SDK against local Anthropic Messages HTTP
and scripted routes: accounting, streaming, structured output, referee attribution,
timeouts, fallback, breakers, refusals, credential isolation.
`test/openrouter.journey.test.ts` replays recorded OpenRouter answers.

`pnpm --filter @clockgrove/model-gateway test:live` requires `CLOCKGROVE_MODEL_LIVE=1`
and a provider key (Turbo strips both from `pnpm test`).
`test/production-route.journey.test.ts` prints one production call's receipt; pricing must match
the gateway's charge within 10%. Runtime `test:live` sends the actor's request and each output schema.

## Transcription

`TranscriptionPort` accepts bounded Ogg Opus or MP4 AAC bytes and returns project-owned words with
integral start/end milliseconds, model ID and adapter version. `AiSdkTranscriptionAdapter` uses the
official pinned SDK `transcribe` and `createGateway().transcription("elevenlabs/scribe-v2")`, resolving
`VERCEL_AI_GATEWAY_API_KEY` as decision routes do; `openrouter` uses `@openrouter/sdk`'s
`sttCreateTranscription`.

Gateway 4.0.160 does not forward shared `timestampGranularities`, so the adapter sends
ElevenLabs' `timestampsGranularity: "word"` in `providerOptions.elevenlabs`.
It disables diarization and audio event tagging. SDK retries are zero; ingestion's Workflow owns
retries. A call is bounded to 240 s, below the platform's default step timeout.

`ScriptedTranscriber` replays a finite list of recorded replies or unavailable outcomes; exhaustion
fails. Without a credential, the runtime supplies a named scripted demonstration
transcript. Ingestion stores the word result in PostgreSQL before chunking, so replay never calls the
provider.

## Embedding route

`memory.embedding` selects `google/gemini-embedding-001` with `VERCEL_AI_GATEWAY_API_KEY`, otherwise `scripted/word-count-sha256-v1` (lowercase word counts in SHA-256 buckets). Versions identify model, 1536 dimensions, truncation, L2 normalization and production inputs (labels and event sentences). Callers control cancellation. Gateway failure records `vector_unavailable` and retrieves lexically.
Under `openrouter` it uses OpenRouter's `textEmbeddingModel` and `OPENROUTER_API_KEY`.
