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

[Preview calls](runs.md#preview-a-recorded-model-call) appear as `rerun` in
the world's `byFeature` breakdown. They have no game ID and contribute to
neither game costs nor daily play totals. Their world-level spending limit
is independent of play. The runtime reserves the batch before dispatch and
returns unused funds after settlement.
