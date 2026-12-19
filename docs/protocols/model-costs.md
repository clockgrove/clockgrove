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
time or the [private client call](private-games.md#client-calls) completion time.

Each total includes `calls`, `knownCostMicrousd`, `unknownCalls`, `lowerBound`,
`inputTokens`, `cachedInputTokens`, `cacheWriteInputTokens`, `outputTokens` and
`reasoningTokens`. Quantities above the safe JSON integer range use decimal strings.
Count each settled Talk or background call once, summing available token counts
across its attempts. If a completed Talk model step reports provider calls but
no call settled during that step, count the step once at its end time, using
its cost and available token totals. Add only known microdollar costs. A null cost increments
`unknownCalls` and makes `lowerBound` true. Reservations, run summaries and
decision text receipts never contribute. Usage events remain separate.

## Daily reconciliation

Run `node packages/model-gateway/reconcile.mjs YYYY-MM-DD` from the repository
root after installing dependencies. The scheduled job runs at 06:17 UTC for the
previous UTC date. Set these repository variables and secrets for that job.

- `CLOCKGROVE_RUNTIME_ORIGIN` is the hosted HTTPS origin. `CLOCKGROVE_SCOPES`
  is a JSON array of distinct objects with `tenantId`, `worldId`, `timelineId`
  and `spaceId`. Include every space billed to the reporting accounts once.
- `CLOCKGROVE_READ_TOKEN` is a bearer secret with `runtime:world-inspect` and
  `operator_evidence` in each scope. The other secrets are
  `VERCEL_AI_GATEWAY_API_KEY` with paid [Gateway reporting](https://vercel.com/changelog/custom-reporting-ai-gateway)
  and `ANTHROPIC_ADMIN_API_KEY` for the [usage and cost reports](https://platform.claude.com/docs/en/manage-claude/usage-cost-api).

The command pages through [recorded calls](runs.md#inspector-api) for that UTC
day. It excludes routes skipped because credentials were missing or the circuit
breaker was open. Each remaining Talk or background attempt contributes input plus
output tokens and known microdollars under its provider and requested model.
Cache and reasoning counts are already included in engine totals. Use dedicated
accounts without overlapping BYOK charges, since reports include unrelated
account traffic too.

Once per timeline, the command checks settled calls across all configured spaces
against the daily totals above. A difference in call counts, unknown costs,
input or output tokens, or known cost adds an `unattributed` row marked `UNKNOWN`.
It shows daily totals minus settled evidence in tokens and known microdollars.
This includes completed Talk steps without settled evidence, whose model is unknown.

The table includes models seen on either side. Missing totals count as zero.
`DRIFT` means tokens or cost differ by more than 10% of the provider total,
including a positive engine total against zero. `UNKNOWN` marks incomplete
attempts or unattributed usage and displays known sums only. Both return exit 1.
A clean comparison returns 0. Invalid configuration, an inspector rate limit or a report failure
returns 2. No model is called, and the report never updates the ledger.
