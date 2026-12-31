# Owner events

Authenticated `2026-07-28` SDK Events (`io.modelcontextprotocol/events`, SEP-3415)
support `events/list`, `events/stream` (push), `events/poll`. Start live or resume
with identical inputs and cursor. For [player reports](player-reports.md), subscribe to `moderation.reported` with review authority. For inspection events, polls, stream checks, subscriptions, renewals and
deliveries repeat audited reads (`runtime:world-inspect`, `operator_evidence`).
Streams/webhooks check every 15s (recommended poll interval). Checks spend an
allowance of their own (3,000 an hour), never the inspector limit on your own reads.

Webhooks require `MCP_OPERATOR_DO` and `MCP_EVENT_WEBHOOK_URL` (approved HTTPS receiver). No credentials/query/fragment, redirects or retries.
The SDK verifies destinations and signs POSTs. Renew via `events/subscribe` before
`refreshBefore` (≤1h). Cancel via `events/unsubscribe`.
Per-principal objects retain timers/leases/secrets in memory.
Renewal replaces that lease's credential. Resubscribe after expiry/restart.

Each event check respects the caller’s [world](../../world-and-play.md#world) scope and tool limits.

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

- Town owners with inspection rights in every space can follow `private.started`,
  `private.won` (a human winner), `private.ended` (other outcomes) or `private.idle`
  (also pass positive integer `idleMs`). Supply shared world scope. Each occurrence gives
  the child scope and original time, including elapsed idle periods between checks.
  Advance the SDK iterator after processing a batch before saving its cursor.
  Resume with identical arguments. Undo preserves occurrences until world expiry.
