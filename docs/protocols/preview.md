# Preview effects

## Delivery receipts

A delivery keeps the tenant, world, timeline, space, actor, recipient and session that admitted it. An accepted branch delivery writes a receipt to the preview sink. Its content reference points to the encrypted conversation artifact. Live deliveries use the fake sink. Retrying the same delivery or replaying recorded history leaves the sink counts unchanged. [Governed delivery](channels.md#governed-outbound-delivery)

A recipient with `runtime:world-observe` and conversation access reads one branch session with `POST /v1/runtime/deliveries/preview-inbox`. Send version 1, the browser scope, `actorId`, `sessionId` and `after`. Start with `after: null`. The response contains up to 32 receipts ordered by deduplication key. Continue with the returned `nextAfter` until it is null. The read checks the committed branch membership and the participant’s current channel binding. It returns receipts recorded for that recipient in that branch session. [Channels](channels.md)

## Usage callbacks

Registering a usage webhook or admission hook on a preview returns its normal registration ID and a null signing secret. The webhook sweep sends the pending usage page to a local fixture. Its latest receipt records the normal webhook message ID and the ordered usage event IDs in that branch's existing webhook row. The receipt and cursor advance together, so a second sweep cannot repeat the page. A preview model or tool uses the existing local admission decision. Live registrations retain their signed HTTP delivery.

## External effect records

A non-live timeline can record a blocked or simulated effect. A blocked record keeps the request identity and `preview_blocked` outcome. A declared external write on a branch completes with that outcome before it can request human approval. It has no attempt. Retrying the request returns the recorded disposition. Dispatch and remote attempts require a live timeline. [Effects schema](../../db/schema/11_effects.sql)

## Installation credentials

The credential-backed MCP installation owner checks installation authority and the timeline recorded in PostgreSQL before opening its provider. An authorized owner on a preview receives `preview_credential_denied`. The committed inspector audit records the tenant, principal, world, timeline, space and denial code under `installation-credential`. Each authorization denial also writes a distinct receipt for that owner and branch space. It records the installation digest, an available operation digest, a server-issued receipt ID and the decision time. Each scope retains its latest 300 receipts for up to 90 days or until branch retirement. A retained owner rechecks the same policy before use. [MCP installation ownership](mcp/installations.md#owned-credential-backed-discovery)

A funded preview Talk uses the scripted actor route. The actor owner checks its recorded timeline before opening model provider bindings for Talk or its shadow judges. When a live binding is configured, the preview records the denial atomically with its model reservation. Each receipt identifies the participant, session, message, optional run and branch reservation number. The original participant can read it while they have conversation access in the space. The receipt stays with its turn fiber. The fork’s lifetime model grant bounds the count. An exact completed Talk retry keeps its original receipt. A newly charged dispatch receives its own receipt. The ordinarily rate-limited inspector audit also records the denial. A live Talk keeps its configured model route and fallback.

## Stopping preview simulation

An operator posts to `/v1/runtime/previews/activity` with version 1, the live browser scope,
a unique `commandId`, a `branchTimelineId` and a boolean `stopped`. Use `null` for the branch
to control every preview of that world, including future forks. A preview can run when both
its own control and the world control permit it. The command requires the live membership's
inspect and operate grants and operator evidence. The response records the command ID, branch
and requested state. Retrying the same command returns its original receipt. Reusing its ID for
a different command returns `preview_control_conflict`.

A stop prevents first materialization, fresh physical commands, rule-pass writes, new private sessions, new Talk inputs and new governed deliveries. Bound threads and recorded delivery receipts remain readable; an exact delivery retry returns its receipt without recording the retry, as it does after the branch is retired. Delayed deliveries keep their reservations until a resume permits settlement. Fresh Talk content and captured tool results recheck the shared activity gate inside each durable write transaction; a stop waits for an admitted transaction and prevents subsequent writes. Already committed turn receipts retain their exact retry behavior. A stopped preview refuses a waiting captured read before it writes new evidence. Pending
rule work remains available after resumption. Historical commands keep their original receipts.
When a running branch’s alarm finds a stop and pending work, it schedules a control recheck
one minute later.
While stopped, the [clock](../world-and-play.md#time) retains its admitted horizon and queued work. On resume it applies its
existing clock policy. Operator receipts and audits are separate from the live simulation journal.

## Model admission

A fork starts with zero model calls unless its author grants a nonnegative safe integer `modelCallLimit`. The lifetime limit covers every actor and session. Each new dispatch, including a shadow or fallback, reserves one call. Interrupted attempts stay charged. An exhausted branch returns `model_unavailable`. An operator stop refuses a new reservation with `branch_stopped`. The grant balance is preserved, and a completed turn still returns its original receipt. Resuming the fork makes its remaining calls available.

## Local verification

Run `pnpm test:preview-security` to check recipient reads, sink isolation, consent, live approvals, blocked preview effects, model budgets and operator controls in the local runtime and PostgreSQL.
