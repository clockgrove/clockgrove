# Model gateway

`@clockgrove/model-gateway` is the one path from Clockgrove cognition to a language model. Callers name
an alias, such as `actor.conversation`; the alias pins the provider routes, bounds, timeouts and
fallback. The gateway reserves budget and checks breakers before sending a prompt and validates
structured output. It returns every provider failure as an outcome and never throws one, so a model
outage degrades cognition while the world keeps running.

[word-budget]: # (70)

## Usage

Import from `@clockgrove/model-gateway` (entry `src/index.ts`).

- `createModelGateway` builds a `ModelGateway` from aliases, adapters, a budget port and an accounting
  sink.
- `ModelGateway.stream` streams text deltas, `generateObject` returns Zod-validated data, `decide` asks a
  bounded question, and `inspect` reports each route's breaker.
- `PRODUCTION_ALIASES` holds the production aliases, `actor.conversation` and `actor.pilot`. Each routes
  first to Vercel AI Gateway and falls back to Anthropic directly, both serving the same model.
- `AiSdkRouteAdapter` serves both providers through the Vercel AI SDK, the only code that imports
  provider SDKs.
- `ScriptedModelProvider` is the deterministic provider for tests, CI and evals.

[word-budget]: # (97)

## Tests

- `pnpm test` runs the offline suites. They need no key and no network; a local HTTP server stands in
  for the provider.
- `CLOCKGROVE_MODEL_LIVE=1 pnpm --filter @clockgrove/model-gateway test:live` sends one bounded request
  through a production alias and prints its accounting record. It needs `VERCEL_AI_GATEWAY_API_KEY` or
  `ANTHROPIC_API_KEY` and skips without one. CI never sets `CLOCKGROVE_MODEL_LIVE`.

[word-budget]: # (57)

## Subsystem contracts

Each subsystem's contract is a file in [docs](docs/), named by subject.

[word-budget]: # (14)
