# Preview effects

## Delivery receipts

A delivery keeps the tenant, world, timeline, space, actor, recipient and session that admitted it. An accepted branch delivery writes a receipt to the preview sink. Its content reference points to the encrypted conversation artifact. Live deliveries use the fake sink. Retrying the same delivery or replaying recorded history leaves the sink counts unchanged. [Governed delivery](channels.md#governed-outbound-delivery)

A recipient with `runtime:world-observe` and conversation access reads one branch session with `POST /v1/runtime/deliveries/preview-inbox`. Send version 1, the browser scope, `actorId`, `sessionId` and `after`. Start with `after: null`. The response contains up to 32 receipts ordered by deduplication key. Continue with the returned `nextAfter` until it is null. The read checks the committed branch membership and the participant’s current channel binding. It returns receipts recorded for that recipient in that branch session. [Channels](channels.md)

## External effect records

A non-live timeline can record a blocked or simulated effect. A blocked record keeps the request identity and `preview_blocked` outcome. A declared external write on a branch completes with that outcome before it can request human approval. It has no attempt. Retrying the request returns the recorded disposition. Dispatch and remote attempts require a live timeline. [Effects schema](../../db/schema/11_effects.sql)

## Local verification

Run `pnpm test:preview-security` to exercise the recipient HTTP read, fake and preview sink separation, consent, live approvals and idempotent blocked writes against the local runtime and PostgreSQL fixtures.
