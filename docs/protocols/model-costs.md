# Model costs

Send `POST /v1/runtime/model-costs/query` with `version: 1`, `tenantId`, `worldId`,
`timelineId`, `spaceId`, `fromMs` (inclusive), `toMs` (exclusive) and `groupBy`
(`world` or `day`). The nonempty window uses Unix milliseconds. The read spans the
world's timeline and requires `runtime:world-inspect` and `operator_evidence` in
every space. It uses the [run inspector](runs.md#inspector-api)'s rate limit and `agent-runs` audit.

World results contain `total`, `byActor` and `byFeature`. The two arrays contain
totals with an added `actorId` (null for unattributed calls) or `feature`.
Daily results contain `days`, one such breakdown per populated UTC date in
ascending order with `day` as YYYY-MM-DD. The source time is the call's recording
time or the private client call completion time.

When the window contains [living app receipts](runs.md#living-client-reports),
`clientReports` contains the app subset of the totals with the same grouping. Each reported
call counts once under its feature at receipt time, with no actor. Round each known
USD price to the nearest microdollar, rounding ties up. App receipts count in owner totals and leave engine admission unchanged.
The owner world list includes the same subset under `cost.clientReports`.
After commit, OTLP exports per-world model cost and call counts split by known
or unknown cost, without report text or model names.

Each total includes `calls`, `knownCostMicrousd`, `unknownCalls`, `lowerBound`,
`inputTokens`, `cachedInputTokens`, `cacheWriteInputTokens`, `outputTokens` and
`reasoningTokens`. Quantities above the safe JSON integer range use decimal strings.
A paid media job counts each provider call it made, under one cost. Count each settled Talk or background call once, summing available token counts
across its attempts. If a completed Talk model step reports provider calls but
no call settled during that step, count the step once at its end time, using
its cost and available token totals. Add only known microdollar costs. A null cost increments
`unknownCalls` and makes `lowerBound` true. Reservations, run summaries and
decision text receipts never contribute. Usage events remain separate.

Living worlds report each interpretation of a player's words (including operand questions)
as `visitor-words`, each attempt ruling as `visitor-referee` and each model hint screen
as `hint-check`. Each asks for space admission under `private_referee` as the player.
The referee allowance keeps the ceiling for unknown usage and releases unused funds
for measured or unsent calls. Local worlds log one `model-call` line per consultation,
personal-details check or resident model choice, with a hashed call ID, outcome and cost.
If accounting or settlement still fails after one retry, the runtime logs the feature,
operation, call ID, cost and usage without the text.

[Preview calls](#preview-a-recorded-model-call) appear as `rerun` in
the world's `byFeature` breakdown. They have no game ID and contribute to
neither game costs nor daily play totals. Their world-level spending limit
is independent of play. The runtime reserves the batch before dispatch and
returns unused funds after settlement.

## Preview a recorded model call

Use the [inspector scope](runs.md#inspector-api) for both POST requests. Each body is limited to 64 KiB.
A world owner sets the world's cumulative preview limit with
`/v1/runtime/model-calls/rerun-budget` and a nonnegative integer `limitMicrousd`.
Updating the limit keeps previous spend. Zero disables further calls.
SDK: `ModelRerunClient.setBudget(scope, limitMicrousd, credential)`.

For decisions, operators set the Worker binding `RERUN_DECISION_CEILINGS` to a
JSON object mapping model IDs to provider-guaranteed maximum microdollars per
call, including all questions. Omit models without a guaranteed bound. Those
routes return `unavailable`. Each batch reserves the full bound per sample.
A provider violating its bound stops the batch and leaves the reservation held.

Send `/v1/runtime/model-calls/rerun` with `feature` (`talk` or `decision`), the
recorded `callId` and an integer `count` from 1 through 20. Omit overrides to
reuse the recorded request. Optional `alias` selects another model route.
Optional `system` replaces Talk's system text or the primary decision question's
instructions. This operation requires `conversation`, session participation when
applicable and `private_cognition` for private prompts. The inspector audits access
before dispatch. Missing rights return HTTP 403.
SDK: `ModelRerunClient.rerun(scope, { feature, callId, count, variants }, credential)`
sends one request per variant (`alias`, `system`, `pack`; none reuses the recorded
request) and returns each variant with its decoded answer. Refusals carry a typed `code`
(`MODEL_RERUN_REFUSAL_CODES`), including `authorization_refused` and an oversized
pack's HTTP 413 `invalid_inspection_request`; `invalid_pack` keeps the refusal's
`path` and `message` beside its `pack` code.

To try a changed pack on a recorded Talk or decision call, include `pack: { artifact, source }`.
Use the artifact reference from the build and encode its source with
`encodeProvisioningSource(source)` (inline bytes). The JSON request may be up to
8 MiB to accommodate these byte arrays. Other fields together retain the 64 KiB
limit. The candidate must seed the same world id (pack id and version). It is
never installed. Talk reassembles the retained context using the candidate actor's
communication style, disclosure rules and crisis referral policy, keeping the
recorded scene and catalog.

Decisions keep the recorded state, questions and limits. Consolidation evidence
uses the candidate consolidation policy's model alias. Other decision prompts
keep their recorded route. Explicit `alias` and `system` overrides apply last.
A successful pack preview includes `requestDiff` with `before` and `after` for each
changed field (`alias`, `system`, `messages`). For decisions, `system` shows the
primary question's instructions. The same text permissions and rerun budget apply.

The result has `status`:

- `invalid_pack` returns `refusal.code` from validation or `PACK_ID_MISMATCH` for
  a different world, before any budget reservation or model dispatch.

- `ok` returns `original` and ordered `reruns` with answer, model, tokens, cost
  in microdollars and latency in milliseconds. Decisions include confidence and
  primary label counts in `frequencies` and counts by question and label in
  `namedFrequencies`, both across fresh samples.
- `unavailable` covers requests whose source was retired or cannot be recovered.
- `budget_refused` means no preview funds were available for the batch. Without
  a configured limit the runtime calls no provider.

Retained Talk inputs and answers are encrypted and retire with the session.
Preview responses never execute commands or tools. Only inspection, budget and
model cost records change.

## Daily reconciliation

Run `node packages/model-gateway/reconcile.mjs YYYY-MM-DD` from the repository
root after installing dependencies. The scheduled job runs at 06:17 UTC for the
previous UTC date. Set these repository variables and secrets for that job.

- `CLOCKGROVE_RUNTIME_ORIGIN` is the hosted HTTPS origin; without it the job is
  skipped. `CLOCKGROVE_SCOPES` is a JSON array of distinct objects with `tenantId`, `worldId`, `timelineId`
  and `spaceId`. Include every space billed to the reporting accounts once.
- `CLOCKGROVE_READ_TOKEN` is a bearer secret with `runtime:world-inspect` and
  `operator_evidence` in each scope. The other secrets are
  `VERCEL_AI_GATEWAY_API_KEY` with paid [Gateway reporting](https://vercel.com/changelog/custom-reporting-ai-gateway)
  and `ANTHROPIC_ADMIN_API_KEY` for the [usage and cost reports](https://platform.claude.com/docs/en/manage-claude/usage-cost-api).

The command pages through [recorded calls](runs.md#inspector-api) for that UTC
day. It excludes routes skipped because credentials were missing or the circuit
breaker was open. Each remaining attempt, including preview reruns, contributes
input plus output tokens and known microdollars under its provider and requested model.
Cache and reasoning counts are already included in engine totals. Use dedicated
accounts without overlapping BYOK charges, since reports include unrelated
account traffic too.

Once per timeline, the command checks settled play calls across all configured
spaces against the daily totals above after subtracting the `clientReports` subset. Both sides exclude preview reruns.
A difference in call counts, unknown costs,
input or output tokens, or known cost adds an `unattributed` row marked `UNKNOWN`.
It shows daily totals minus settled evidence in tokens and known microdollars.
This includes completed Talk steps without settled evidence, whose model is unknown.

The table includes models seen on either side. Missing totals count as zero.
`DRIFT` means tokens or cost differ by more than 10% of the provider total,
including a positive engine total against zero. `UNKNOWN` marks incomplete
attempts or unattributed usage and displays known sums only. Both return exit 1.
A clean comparison returns 0. Invalid configuration, an inspector rate limit or a report failure
returns 2. No model is called, and the report never updates the ledger.
