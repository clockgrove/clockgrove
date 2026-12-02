# Model gateway

Wave 5 §10, RW-0504, local path (issue 16). Every cognitive feature reaches a language model
through the `ModelGateway` port in `src/port.ts`. No provider SDK type crosses that port. The
production adapter, `src/ai-sdk.ts`, is the only module that imports the Vercel AI SDK.

## Port

```ts
interface ModelGateway {
  stream(request: ModelRequest, signal?: AbortSignal, onText?: (delta: string) => void): Promise<ModelOutcome<string>>;
  generateObject<T>(request: StructuredModelRequest<T>, signal?: AbortSignal): Promise<ModelOutcome<T>>;
  inspect(alias: string): ModelRouteStatus;
}
```

A request names an `alias` and gives a caller-chosen `callId`, its `attribution` (tenant, world,
actor, and optionally session, run, and the player the call is for: `principalId` and `personaId`),
a `system` text and `messages`. `generateObject` also takes
a Zod `schema`.

Each call resolves to exactly one outcome. It is either `completed`, with the value, or `failed`,
with a `code` and a `retryable` flag. Every outcome carries the call's accounting record. Provider
faults are never thrown. A caller error, such as an unknown alias, is thrown. A route whose
provider has no adapter is refused when the gateway is created, before any call.

| Code | When |
| --- | --- |
| `unavailable` | every route failed: missing credential, open breaker, HTTP error, connection error |
| `timeout` | the last route tried timed out |
| `rate_limited` | the last route tried answered 429 |
| `request_rejected` | the provider rejected the request itself with a 4xx other than 401, 402, 403, 408 and 429 (a refused schema, an over-long prompt) |
| `refused` | the model declined (`content-filter` finish) |
| `invalid_output` | structured output was not JSON or failed the schema |
| `input_too_large` | the request's measured input exceeds the alias's `maxInputTokens`; no route was called. The outcome names both (`inputTokens`, `maxInputTokens`) |
| `budget_exceeded` | the reservation was refused and no route was called, or the caller's `admitFallback` did not admit the next route |
| `cancelled` | the caller's signal aborted the call |

## Aliases and routes

An alias (`ModelAliasDefinition`, `src/aliases.ts`) pins:

- `policyVersion`;
- its ordered routes;
- `maxInputTokens`, the most input every route accepts, and `maxOutputTokens`;
- three timeouts: `firstByteMs` until the first text, `idleMs` between text after that, and
  `totalMs` for the whole route attempt.

A route pins its provider (`scripted`, `vercel-ai-gateway` or `anthropic`), the provider's model
name, a credential reference and its price in USD per million tokens. That price is also
microdollars per token. Callers never see provider or model names.

Aliases are world configuration supplied to `createModelGateway`; the platform exports
`productionAliases(conversationAlias, pilotAlias)` for the existing bounded route policy.
`PRODUCTION_ALIASES` uses neutral `actor.conversation` and `actor.pilot` defaults.
The world may supply its original aliases without changing the route or policy version.

The original world's conversation alias is configured in its runtime input. The owner decided this on 2026-11-07 (issue 16):

1. `vercel-ai-gateway/claude-opus-5.5`: Vercel AI Gateway, model `anthropic/claude-opus-5.5`,
   credential `AI_GATEWAY_API_KEY`. The same gateway is the routing layer for generation models
   (issue 27).
2. `anthropic/claude-opus-5-5`: Anthropic directly, model `claude-opus-5-5`, credential
   `ANTHROPIC_API_KEY`.

Both routes serve Claude Opus 5.5 at $4 input and $20 output per million tokens (Anthropic pricing,
2026-10-06). A fallback therefore never changes policy or eval identity. Cloudflare AI Gateway is not
used.

The input bound is the route's limit; the others are decisions:

- **Tokens.** Input is at most 998,976 tokens: Claude Opus 5.5 accepts a 1M-token context
  (Anthropic's model notes for Opus 5.5), and input plus the requested output must fit in it. Output
  is at most 1,024 tokens, one conversational reply (decision). Context assembly, not this bound,
  keeps a turn small (issue 349): its budget is sized from this limit
  ([context assembly](../../../docs/protocols/context-assembly.md#decided-limits-and-retention)).
  Before issue 349 the production aliases carried 7,000 (`actor.pilot`) and 16,000
  (`actor.conversation`) under a different measure; those were cost envelopes, not route limits.
  Clockgrove is before 1.0, so this is a breaking change for a world's configuration: the runtime
  refuses, when it reads a `WORLD_MODEL_CONFIG` (or a pack's `runtime.json` serialized into it), an
  actor alias whose `maxInputTokens` is below 311,944, the actor request's fixed parts (311,920)
  plus room for one estimated token of context. The error names the alias, its limit, the fixed
  parts and the minimum, for example `world model alias actor.pilot maxInputTokens 7000 leaves no
  context room beside the actor request's fixed parts (311920); the minimum is 311944`. Raise the
  limit to the route's real input limit (998,976 for Claude Opus 5.5) to fix it (owner decision,
  2026-11-15).
- **Timeouts.** The first text must arrive within 15 s, which leaves room for model thinking. After
  that, 10 s of silence means a stalled stream. A route attempt lasts at most 60 s. The bound is
  per route, so a turn that falls back after a first-byte timeout lasts at most 15 s + 60 s.

A reply cut at the output cap completes; its attempt's `finishReason` is `length`. A structured
reply cut at the cap fails as `invalid_output`.

## Routing, fallback and breakers

Routes are tried in order. The next route is tried only when the route sent no text and ended
with one of these outcomes:

- `skipped_breaker_open`;
- `credential_missing`;
- `timeout_before_first_byte`;
- `rate_limited`;
- `unavailable`.

The gateway does not fall back after any other outcome:

- **Any outcome after first bytes**, including a timeout and a mid-stream provider error such as
  Anthropic's `overloaded_error`. The caller already received text, and a second route would
  duplicate it. The call ends with that route's outcome and decision `primary` (or `fallback`).
- **A rejected request.** A 4xx the provider gave the request itself (`request_rejected`) would
  fail on every route, and says nothing about this route. The call ends at once, retryable false,
  and the breaker is not charged. 401, 402 and 403 are the route's credential or account, and 408
  and 429 are transient, so they stay `unavailable` or `rate_limited`.
- **Refusal or invalid output.** The model answered, so moving to another route would be a silent
  switch.
- **Cancellation.** The caller stopped the call.

The SDK makes no retries of its own (`maxRetries: 0`). Every retry or fallback is the gateway's,
and it is recorded.

A caller that holds its own spending cap can pass `admitFallback` on the request. Before each
fallback route, the gateway asks it with that route's own worst case for the measured request
(`routeCostCeilingMicrousd`: measured input × input price + `maxOutputTokens` × output price). If
it answers false, the route is not tried and the call ends `budget_exceeded` (not retryable),
decision `budget_refused`, with the attempts already made and their cost. If `admitFallback`
rejects (the caller could not decide, for example its store failed), the route is not tried
either: the gateway settles and records the attempts already made (decision `exhausted`) and
then rethrows that rejection, so a caller's error is never reported as a spent budget. The
actor's research turn uses this to reserve one route at a time against its turn cap (issue 349).

Each route has a breaker (`src/breaker.ts`). These outcomes count against it:

- timeouts before or after first bytes;
- `rate_limited`;
- `unavailable`.

Three consecutive failures open the breaker. One or two failures are ordinary provider noise.
While the breaker is open, calls skip the route and record `skipped_breaker_open`. After 30 s the
breaker is half-open and lets one trial call through. A success closes it; a failure opens it again.
`inspect(alias)` reports each route's breaker state and consecutive failures. Breaker state is
in-memory execution state, one entry per route. Its recorded state is `half_open` only while the
one admitted trial is in flight: once the cooldown has elapsed `inspect` says `half_open`, but the
record moves only when a call changes it. Each change (`closed` to `open` at the third consecutive
failure, `open` to `half_open` when the trial is admitted, then `half_open` to `closed` on the
trial's success, or back to `open` when it fails or ends without a verdict, and `open` to `closed`
when a call admitted before the breaker opened succeeds) is reported by the call that caused it as
`breakerTransitions` (`routeId`, `from`, `to`, `consecutiveFailures`, `at`), absent when it changed
nothing: on the `RouteAttempt` for `generateObject` and `stream`, and on the `DecisionCallRecord`
for `decide`, so each `open>half_open` is answered by the same trial's end. The runtime records the
actor's model calls durably on their run (issue 374): see [runs](../../../docs/protocols/runs.md).
Its decision gateways (wake triage, moderation shadows) are built for one turn and so carry a fresh
breaker each time; their records report what changed within that turn. So that a call's record
always fits the durable table, a gateway refuses an alias of more than 8 routes
(`MAX_ALIAS_ROUTES`) and an alias name or route id over 256 bytes (`MAX_ROUTE_NAME_BYTES`) when
it is composed: a call tries each route once and one attempt moves the breaker at most twice, so a
call reports at most 16 transitions.

## Budget

Before any reservation, the gateway measures the request's input (`inputTokenBound`, exported):
one token is at least one UTF-8 byte, so the UTF-8 length of the system text, the messages and the
JSON schema, plus 8 tokens per message and 16 for framing, is never below its real input tokens. A
request whose measure exceeds `maxInputTokens` ends as `input_too_large`, decision `input_refused`,
before any reservation or provider call; the outcome carries the measure as `inputTokens` and the
limit as `maxInputTokens`. Since the limit is the route's own, a request is refused only when it may
really not fit. Context assembly sizes its budget from the same measure and limit, so the prompt it
builds is never refused. Retrieved memories (issue 486) are part of that context budget, estimated
like any other context source, so the input measure and the fixed parts (`ACTOR_FIXED_INPUT_TOKENS`)
are unchanged and a prompt with retrieved items is never refused for size either.

The gateway then reserves the call's cost ceiling against the scope `<tenantId>/<worldId>`
through `ModelBudgetPort` (`requestCostCeilingMicrousd`). The ceiling is the highest, over the
alias's routes, of `measured input × input price + maxOutputTokens × output price`: the most the
call can cost, since its real input tokens never exceed the measure. A 20,000-token measure on a
production alias reserves 100,480 microdollars. `costCeilingMicrousd(alias)` is the same at the
limit.

A refused reservation ends the call as `budget_exceeded` before any provider is contacted. After
the call, the reservation is settled with the summed cost of its attempts. A route that streamed
text and ended without usage (a timeout, a cancellation or a mid-stream error) has billed tokens of
unknown count: the call's `costMicrousd` is then `null` and the whole reservation stays spent. Nothing in a prompt can
change a reservation or a breaker.

`InMemoryModelBudget` is the local ledger. A durable ledger is Wave 9's resource ledger (RW-0903). This
gateway owns model spend only; world commands have no quota yet (Wave 3 audit).

## Accounting

Every call, whether completed, failed or refused, writes one `ModelCallRecord` to the
`ModelAccountingSink`:

- `callId`, `alias`, `policyVersion` and the caller's `attribution`, unchanged;
- `decision`:
  - `primary`: the first route ended the call;
  - `fallback`: a later route ended it;
  - `exhausted`: every route failed in a way that falls back;
  - `input_refused`: the request exceeds the input bound; no route was called;
  - `budget_refused`: the reservation was refused and no route was called, or `admitFallback`
    refused the next route after the attempts listed;
- one attempt per route tried. Each attempt has the route, provider and pinned model, the model the
  provider reported serving (`responseModel`), its outcome, its
  HTTP status, latency and time to first text, its input and output tokens, and its cost in
  microdollars. It also has the cost the gateway reported in USD, when it reported one, and the
  finish reason. `null` means unknown, not zero;
- `reservedMicrousd` and `costMicrousd` (`null` when unknown, as above);
- `requestSha256` and `outputSha256`. These are hashes of the canonical request and of the output
  text. The texts themselves stay out of the record.

Cost is computed from the route's pinned price, so it is deterministic. A completed attempt's cost
is `inputTokens × input price + outputTokens × output price`.

## Credentials

A route names a credential reference, never a value. `AiSdkRouteAdapter` resolves the reference
through its `CredentialResolver` at call time. `environmentCredentials` reads the process
environment. The key goes only into the provider request's authentication header:

- `x-api-key` for Anthropic;
- `Authorization` for Vercel AI Gateway.

It is never placed in a prompt, a request body, an outcome, an accounting record or an error. The
adapter replaces the SDK's error logger with a no-op, and a provider fault keeps only its class and
HTTP status. A route whose credential is missing records `credential_missing` and is skipped
without a network call.

## Decide

`ModelGateway.decide(request, signal?)` is a bounded Choice, Score or Boolean request: the caller lists the
options (or score levels, or the yes/no question) and the model answers with one label and a probability.
It goes through Vercel AI Gateway's decisions endpoint (`AiSdkDecisionAdapter`, AI SDK `experimental_decide`).
It is not a generation call: no streaming, no structured output, no fallback chain.

- **Aliases.** A decision alias (`decisionAlias({alias, model})`) maps a name to a route and bounds: 8 KiB of
  input, a 5 s timeout and a 1000 microusd ceiling by default. The model is configuration, never code (the free
  tier reached only some models; the paid tier reaches all four measured in factory#2504). Suggested default
  `pplx-decider-v1.2`, alternate `gpt-6-luna-decisions`. `google/gemini-decision-1` is also a measured candidate.
  It accepts images, costs about 5 to 10 times `pplx-decider-v1.2` per call, and the decisions endpoint exposes no
  effort setting for it.
- **Named questions.** A request may add `questions`, further named questions asked against the
  same state in the same decisions call (issue 271). A name matches `^[a-z][a-z0-9_]{0,63}$` and is
  never `q`, the primary question's name. A `completed` outcome carries their `answers` by name. A
  reply that leaves one unanswered fails the call as `unavailable`, priced like any answered call.
  Their bytes count toward the input bound, and the request hash covers them.
- **Order of checks.** Input byte bound, cancellation, circuit breaker, then the budget reservation. A timeout
  settles the whole reservation and records a null cost.
- **Cost of a failed call.** The adapter's `ProviderFailure.billing` says what a failure may have billed. A call
  the provider answered before it failed (a model refusal, an answer the SDK rejects) is priced from the usage
  that answer reported, like a completed call, or recorded as unknown. Only a call that provably billed nothing
  records 0 and settles 0, releasing its reservation: a missing credential (no request sent), an HTTP 401, 402,
  403 or 429 refusal (the gateway refused before routing to a model) and an HTTP 400, 404 or 413 (the request
  itself was rejected before any model ran: a malformed request, an unknown model, a body over the limit;
  issue 366). Any other failure (a 408, a 5xx, a status without a known meaning, a cancellation) records a null
  cost and settles the whole reservation.
- **Outcome.** `completed` carries `{type, label, confidence}`; `failed` carries a `ModelFailureCode`,
  `retryable` and the call record. Confidence is the model's probability for its label, `null` when absent.
  Observed confidences run 0.5 to 0.8 even when correct, so callers set a threshold per decision, not a global one.
- **Record.** Every call records `DecisionCallRecord` through `ModelAccountingSink.recordDecision`: model,
  response model, outcome, label, confidence, latency, cost in microusd (reported cost, else tokens times price,
  else null), the reserved ceiling (`reservedMicrousd`, 0 when refused before reserving), the request hash,
  `providerCalled` (false for a refusal before the provider: input too large, breaker open, budget, cancelled first)
  and the provider's reported `inputTokens` and `outputTokens` (0 when not called, null when unknown). Null means unknown, not zero. `decisionAlias` leaves price
  unconfigured unless `priceUsdPerMTok` is supplied: token usage alone then cannot establish cost.
  An explicitly configured zero price is zero. Reported cost takes precedence over configured pricing.
  Unknown cost settles the full reserved ceiling; it is never treated as free budget.
- **Scripted decider.** `ScriptedDecider` answers from a per-route finite script of `answer`, `http` or `refusal`
  (a model refusal with an optional reported cost) steps and refuses with `unavailable`, billing nothing, when it
  runs out. Tests and replays use it; replay never calls a model.

The runtime's shadow tier consumes it ([decision shadow](../../../docs/protocols/decision-shadow.md)).
The [offline shadow command](../../../docs/runbooks/runtime.md#offline-decision-shadow-day) sends
actor state and candidate features, each with its unit and range, without utility scores or
ranking. Reports separate utility agreement by a classification margin kept apart from sampling
from labelled fixture-reference accuracy, and count unknown costs beside known spend. It remains observational until the owner reads the numbers.

Wake triage (issue 111) uses this same `decide` port and a configured decision alias; it does not
route through generation. Runtime composition reads the optional `WAKE_TRIAGE_CONFIG` JSON binding.
Its default alias is `wake.triage`, backed by `perplexity/pplx-decider-v1.2`; operators can measure
`openai/gpt-6-luna-decisions`, `baseten/mammoth-1` or `google/gemini-decision-1` by changing the configured model. These are the
owner's candidate models, not a model selection made by the actor. The runtime durably reserves
the per-call ceiling against a shared world/day budget before asking the gateway, in addition to
this gateway's own bounds. The full ceiling stays reserved even when actual cost is lower or
unknown, so a crash or concurrent actor cannot create unaccounted decision opportunities.

The labels `suppress`, `compiled_routine`, `full_turn` and `cant_tell` are shadow evidence only.
Unknown labels, absent or low confidence, unavailable credentials and provider failures retain
today's full-turn path. Actual decision cost remains nullable in the report: a reserved ceiling
is not measured spend. See [the runtime procedure](../../../docs/runbooks/runtime.md#wake-triage-shadow-report)
for configuration, report access and the maintainer's real-model measurement step.

Moderation and prompt-injection judging (issue 162) also uses `decide` through a configured
alias/model, with one combined judgement for each inbound actor message. Its five route-changing
harm codes are named questions in that same call (issue 271). Committed actor replies are judged
the same way for a narrow severe set when `ACTOR_REPLY_SHADOW_CONFIG` is bound. The request contains
only that message under its own authorization, never the actor's assembled prompt or another
participant's private content. The disposition and injection classification are shadow evidence:
messages are delivered and turns run even when the judge says `block`, abstains, fails or is
disabled. Evidence remains subject to conversation privacy. Reports keep labelled accuracy apart
from agreement between models, count `cant_tell` apart from low confidence, and preserve null cost
as unknown. See the [moderation contract](../../../docs/protocols/decision-shadow.md#moderation-and-prompt-injection)
and [operator report procedure](../../../docs/runbooks/runtime.md#moderation-shadow-report).
Tool-result screening is deferred until MCP execution lands.

## Tests

The offline suite (`test/model-gateway.journey.test.ts`) runs in `pnpm test`. It drives the
gateway through the real `AiSdkRouteAdapter`, against a local HTTP server that speaks the Anthropic
Messages streaming protocol. It also drives the `ScriptedModelProvider`. It shows:

- a scripted reply streamed with its accounting;
- structured-output validation, with the JSON schema the real adapter sends;
- timeouts before and after first bytes, and no fallback after a mid-stream overload;
- a breaker trip and routing around it;
- fallback;
- input-bound and budget refusal;
- every route down, as a recoverable outcome.

It also checks that the key appears only in the outbound request's header.

The live check (`test/production-route.journey.test.ts`) sends one bounded request through
`resident.conversation` and prints its accounting record: the model the provider reported, the tokens
and the cost. When Vercel AI Gateway reports its charge, the pinned price must agree with it
within 10%. It runs
only with `CLOCKGROVE_MODEL_LIVE=1` and a provider key, through
`pnpm --filter @clockgrove/model-gateway test:live`. `pnpm test` runs under Turbo's strict
environment mode, which strips both variables, so it always skips there.

The Actions half of the owner's key decision is not wired yet. That half is a manual
(`workflow_dispatch`) qualification run with a repository secret. Wiring it is a `.github/`
change, which belongs to the owner.
