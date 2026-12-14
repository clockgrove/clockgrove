# Model gateway

Every cognitive feature reaches a language model through the `ModelGateway` port in `src/port.ts`. No
provider SDK type crosses that port. The production adapter, `src/ai-sdk.ts`, is the only module that
imports the Vercel AI SDK.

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
`generateObject` also takes a Zod `schema`. See [`decide`](#decide).
Attribution names tenant, world and actor, with optional session, run, principal and persona.
Shared consolidation uses `actorId: null`, a family, space or world `audience`, and the world system principal.

Each call resolves to one outcome: `completed` with the value, or `failed` with a `code` and a
`retryable` flag. Every outcome carries the call's accounting record. Provider faults are never thrown.
Caller errors, such as an unknown alias, are thrown. A route whose provider has no adapter is refused when
the gateway is created.

| Code | When |
| --- | --- |
| `unavailable` | Every route failed: missing credential, open breaker, HTTP error, connection error. |
| `timeout` | The last route tried timed out. |
| `rate_limited` | The last route tried answered 429. |
| `request_rejected` | The provider rejected the request with a 4xx other than 401, 402, 403, 408 and 429 (a refused schema, an over-long prompt). |
| `refused` | The model declined (`content-filter` finish). |
| `invalid_output` | Structured output was not JSON or failed the schema. |
| `input_too_large` | The measured input exceeds the alias's `maxInputTokens`; no route was called. The outcome carries `inputTokens` and `maxInputTokens`. |
| `budget_exceeded` | The reservation was refused and no route was called, or `admitFallback` did not admit the next route. |
| `cancelled` | The caller's signal aborted the call. |

## Aliases and routes

An alias (`ModelAliasDefinition`, `src/aliases.ts`) pins:

- `policyVersion`;
- its ordered routes;
- `maxInputTokens` (the most input every route accepts) and `maxOutputTokens`;
- timeouts: `firstByteMs` until the first text, `idleMs` between later text, `totalMs` per route attempt.

A route pins its provider (`scripted`, `vercel-ai-gateway` or `anthropic`), the provider's model name, a
credential reference and its price in USD per million tokens (equal to microdollars per token). Callers
never see provider or model names.

Aliases are world configuration passed to `createModelGateway`. `productionAliases(conversationAlias,
pilotAlias)` builds the production route policy; `PRODUCTION_ALIASES` names them `actor.conversation` and
`actor.pilot`. Both aliases have two routes serving Claude Opus 5.5 at $4 input and $20 output per
million tokens, so a fallback never changes policy or eval identity:

1. `vercel-ai-gateway/claude-opus-5.5`: Vercel AI Gateway, model `anthropic/claude-opus-5.5`, credential
   `VERCEL_AI_GATEWAY_API_KEY`.
2. `anthropic/claude-opus-5-5`: Anthropic directly, model `claude-opus-5-5`, credential
   `ANTHROPIC_API_KEY`.

Production bounds:

- **Tokens.** Input is at most 998,976 tokens: the 1M-token context less the 1,024-token output cap.
  Context assembly sizes its budget from this limit and keeps turns small
  ([context assembly](../../../docs/protocols/context-assembly.md#decided-limits-and-retention)). The
  runtime refuses a world model configuration whose actor alias has `maxInputTokens` below 311,944: the
  actor request's fixed parts (311,920) plus one token of context. The error names the alias, its limit,
  the fixed parts and the minimum.
- **Timeouts.** First text within 15 s, then at most 10 s of silence, and 60 s per route attempt. A turn
  that falls back after a first-byte timeout lasts at most 15 s + 60 s.

A reply cut at the output cap completes with `finishReason` `length`. A structured reply cut there fails
as `invalid_output`.

## Routing, fallback and breakers

Routes are tried in order. The next route is tried only when the current one sent no text and ended
`skipped_breaker_open`, `credential_missing`, `timeout_before_first_byte`, `rate_limited` or
`unavailable`. There is no fallback after:

- **Any outcome after first bytes**, including a timeout or a mid-stream error such as Anthropic's
  `overloaded_error`. The caller already has text; a second route would duplicate it.
- **A rejected request** (`request_rejected`). It would fail on every route, so the call ends at once,
  not retryable, and the breaker is not charged. 401, 402 and 403 concern the route's credential or
  account, and 408 and 429 are transient, so they stay `unavailable` or `rate_limited`.
- **Refusal or invalid output.** The model answered; another route would be a silent switch.
- **Cancellation.**

The SDK makes no retries (`maxRetries: 0`); every retry or fallback is the gateway's and is recorded.

**`admitFallback`.** A caller with its own spending cap can pass `admitFallback` on the request. Before
each fallback route the gateway asks it with that route's worst case (`routeCostCeilingMicrousd`:
measured input × input price + `maxOutputTokens` × output price). If it answers false, the call ends
`budget_exceeded` (not retryable), decision `budget_refused`, with the attempts already made. If it
rejects, the gateway records the attempts (decision `exhausted`) and rethrows, so a caller's error is
never reported as a spent budget.

**Breakers** (`src/breaker.ts`), one per route, in memory:

- Timeouts (before or after first bytes), `rate_limited` and `unavailable` count as failures.
- Three consecutive failures open the breaker. Calls then skip the route as `skipped_breaker_open`.
- After 30 s the breaker is half-open and admits one trial call. Success closes it; failure, or an end
  without a verdict, reopens it. A call admitted before the breaker opened that then succeeds closes it.
- `inspect(alias)` reports each route's state and consecutive failures. It says `half_open` once the
  cooldown has elapsed, but the recorded state moves only when a call changes it.

The call that changes a breaker reports `breakerTransitions` (`routeId`, `from`, `to`,
`consecutiveFailures`, `at`), absent when nothing changed. They are on the `RouteAttempt` for `stream` and
`generateObject` and on the `DecisionCallRecord` for `decide`. The runtime stores actor model calls on
their run ([runs](../../../docs/protocols/runs.md)). So a record always fits that table, the gateway
refuses at creation an alias of more than 8 routes (`MAX_ALIAS_ROUTES`) and an alias name or route id
over 256 bytes (`MAX_ROUTE_NAME_BYTES`). A call reports at most 16 transitions.
The runtime builds its wake-triage and moderation gateways per turn, so each has a fresh breaker and
reports only that turn's transitions.

## Budget

The gateway first measures the input (`inputTokenBound`, exported): the UTF-8 length of the system text,
messages and JSON schema, plus 8 tokens per message and 16 for framing. One token is at least one UTF-8
byte, so the measure is never below the real input. A measure above `maxInputTokens` ends the call
`input_too_large`, decision `input_refused`, before any reservation or provider call. Context assembly
sizes prompts from the same measure and limit (retrieved memories included), so its prompts are never
refused for size.

The gateway then reserves the call's ceiling against the scope `<tenantId>/<worldId>` through
`ModelBudgetPort` (`requestCostCeilingMicrousd`): the highest, over the alias's routes, of measured
input × input price + `maxOutputTokens` × output price. For example, a 20,000-token measure on a
production alias reserves 100,480 microdollars. `costCeilingMicrousd(alias)` is the same at the input
limit.

A refused reservation ends the call `budget_exceeded` before any provider call. Afterwards the
reservation is settled with the summed cost of the attempts. A route that streamed text and ended without
usage (timeout, cancellation, mid-stream error) billed an unknown amount: `costMicrousd` is `null` and
the whole reservation stays spent. Nothing in a prompt can change a reservation or a breaker.
`InMemoryModelBudget` is the in-memory ledger.

## Accounting

Every call, completed, failed or refused, writes one `ModelCallRecord` to the `ModelAccountingSink`:

- `callId`, `alias`, `policyVersion` and the caller's `attribution`;
- `decision`: `primary` (the first route ended the call), `fallback` (a later route did), `exhausted`
  (every route failed in a way that falls back), `input_refused`, or `budget_refused` (reservation
  refused, or `admitFallback` refused the next route);
- one attempt per route tried: route, provider, pinned model, `responseModel` (what the provider reported
  serving), outcome, HTTP status, latency, time to first text, input and output tokens, cost in
  microdollars, the gateway-reported cost in USD when given, and the finish reason;
- `reservedMicrousd` and `costMicrousd`;
- `requestSha256` and `outputSha256`, hashes of the canonical request and the output text. The texts stay
  out of the record.

`null` means unknown, not zero. A completed attempt costs `inputTokens × input price + outputTokens ×
output price`, from the route's pinned price.

## Credentials

A route names a credential reference, never a value. `AiSdkRouteAdapter` resolves it through its
`CredentialResolver` at call time; `environmentCredentials` reads the process environment. The key goes
only into the provider request's authentication header: `x-api-key` for Anthropic, `Authorization` for
Vercel AI Gateway. It never enters a prompt, request body, outcome, record or error. The adapter replaces
the SDK's error logger with a no-op, and a provider fault keeps only its class and HTTP status. A route
with a missing credential records `credential_missing` and is skipped without a network call.

## Safety identifier

Vendors get only contentless pseudonymous metadata about who caused a call (issue 270). When
`ModelGatewayOptions.safetyIdentifier` is set and a `stream`, `generateObject` or `decide` request's
attribution names a `principalId`, the gateway resolves the identifier once per call and hands the same
value to every route it tries, as `safetyIdentifier` on `RouteCall` and `DecisionCall`. Without a
principal or without the option, nothing is sent. A resolver that throws is a composition fault and the
call rejects. The composition root supplies a keyed HMAC that stays stable per principal; the principal
ID itself never reaches a vendor, and the identifier enters no record.

The AI SDK adapters send it as provider options. On Vercel AI Gateway routes (text and decisions):
`gateway.user`, `openai.safetyIdentifier` and `anthropic.metadata.userId`, which the gateway passes to
the provider it routes to. On direct Anthropic routes: `anthropic.metadata.userId`.

A provider block (`refused`) is never routed around: it is not a fallback outcome and is not retryable.

## Decide

`decide(request, signal?)` asks a bounded Choice, Score or Boolean question: the caller lists the options
(or score levels, or the yes/no question) and the model answers one label with a probability. It goes
through Vercel AI Gateway's decisions endpoint (`AiSdkDecisionAdapter`, AI SDK `experimental_decide`),
with no streaming, structured output or fallback chain.

- **Aliases.** `decisionAlias({ alias, model, ... })` maps a name to one route. Defaults: 8 KiB of input,
  a 5 s timeout, a 1000-microdollar ceiling, credential `VERCEL_AI_GATEWAY_API_KEY`. The model is
  configuration, never code.
- **Named questions.** `questions` adds named questions about the same state in the same call. A name
  matches `^[a-z][a-z0-9_]{0,63}$` and is never `q`, the primary question's name. A `completed` outcome
  carries their `answers` by name. A reply that leaves one unanswered fails `unavailable`, priced like an
  answered call. Their bytes count toward the input bound and the request hash covers them.
- **Order of checks.** Input byte bound, cancellation, breaker, then the budget reservation. A timeout
  settles the whole reservation and records a null cost.
- **Failed-call cost.** `ProviderFailure.billing` says what a failure may have billed. A call the provider
  answered before failing (a model refusal, an answer the SDK rejects) is priced from its reported usage,
  or recorded unknown. Cost 0, releasing the reservation, is recorded only when nothing was billed: a
  missing credential, an HTTP 401, 402, 403 or 429, or an HTTP 400, 404 or 413. Any other failure (408,
  5xx, an unknown status, cancellation) records a null cost and settles the whole reservation.
- **Outcome.** `completed` carries `{ type, label, confidence }` (Score adds `score`); `failed` carries a
  `ModelFailureCode`, `retryable` and the record. `confidence` is the model's probability for its label,
  or `null`. Correct answers have shown confidences of 0.5 to 0.8, so set thresholds per decision.
- **Record.** Every call writes a `DecisionCallRecord` through `ModelAccountingSink.recordDecision`: model,
  response model, outcome, label, confidence, latency, cost in microdollars, `reservedMicrousd` (0 when
  refused before reserving), the request hash, `providerCalled`, and the reported `inputTokens` and
  `outputTokens` (0 when not called, null when unknown). Cost is the reported cost, else tokens × the
  configured price, else null. `decisionAlias` has no price unless `priceUsdPerMTok` is given; an explicit
  zero price is zero. Unknown cost settles the full ceiling.
- **Scripted decider.** `ScriptedDecider` answers from a per-route script of `answer`, `http` or `refusal`
  steps. Script exhaustion returns `unavailable` with zero cost.
  See the [offline compiler route](../../../docs/protocols/authoring-workflow.md#offline-compiler-route).

Runtime consumers of `decide`, each configured with its own alias and model: the decision shadow tier,
wake triage (`WAKE_TRIAGE_CONFIG`) and moderation and prompt-injection judging
([decision shadow](../../../docs/protocols/decision-shadow.md)). Operating them is in the
[runtime runbook](../../../docs/runbooks/runtime.md#wake-triage-shadow-report).

## Tests

`pnpm test` runs `test/model-gateway.journey.test.ts` and `test/decide.journey.test.ts` offline. They
drive the real `AiSdkRouteAdapter` against a local HTTP server speaking the Anthropic Messages streaming
protocol, and the `ScriptedModelProvider`. They cover streaming with accounting, structured output with
the adapter's JSON schema, timeouts before and after first bytes, no fallback after a mid-stream
overload, breaker trips, fallback, input and budget refusals, every route down, and the key appearing
only in the request header.

`test/production-route.journey.test.ts` sends one bounded request through a production alias and prints
its accounting record. When Vercel AI Gateway reports its charge, the pinned price must agree within 10%.
It runs only with `CLOCKGROVE_MODEL_LIVE=1` and a provider key, through
`pnpm --filter @clockgrove/model-gateway test:live`. Turbo's strict environment mode strips both from
`pnpm test`, so it always skips there.

## Transcription

`TranscriptionPort` accepts bounded Ogg Opus or MP4 AAC bytes and returns project-owned words with
integral start/end milliseconds, model ID and adapter version. `AiSdkTranscriptionAdapter` uses the
official pinned SDK `transcribe` and `createGateway().transcription("elevenlabs/scribe-v2")`, resolving
`VERCEL_AI_GATEWAY_API_KEY` exactly as decision routes do. The SDK detects the media type from bytes.

Gateway 4.0.160 does not forward shared `timestampGranularities`; the adapter instead sends the
official ElevenLabs option `timestampsGranularity: "word"` in `providerOptions.elevenlabs`.
It disables diarization and audio event tagging. SDK retries are zero; ingestion's Workflow owns
retries. A call is bounded to 240 seconds so an unavailable provider cannot leave a step waiting
indefinitely. This is an operational bound, below the platform's default step timeout.

`ScriptedTranscriber` consumes a finite list of recorded replies or unavailable outcomes. Exhaustion
fails; it never invents another reply. Runtime composition with no model credential supplies a fixed,
explicitly named scripted demonstration transcript. Ingestion records the completed word result in
PostgreSQL before chunking, so replay reads evidence and never invokes the provider again.

## Embedding route

`memory.embedding` selects `google/gemini-embedding-001` with `VERCEL_AI_GATEWAY_API_KEY`, otherwise `scripted/word-count-sha256-v1` (lowercase word counts in SHA-256 buckets). Versions identify the model, 1536 dimensions, truncation and L2 normalization. Callers control cancellation. Gateway failure records `vector_unavailable` and retrieves lexically.
