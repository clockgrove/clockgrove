# Writes

## Protected-write admission

Protected-write admission (`packages/persistence/src/postgres-mcp-write-admission.ts`) reloads the
installation, reviewed schema and effect pin, binding and session member grant. It validates
normalized arguments and the encrypted argument reference. Then, in one transaction, it consumes the
approval, reserves capacity and creates the effect and outbox. Writes share the read kill switches,
turn budgets and live-timeline fence.

Every call needs its own approval:

| Proposal | Approver |
| --- | --- |
| Session [turn](../../world-and-play.md#words-with-no-special-meaning) | The session person, within their grants |
| Operator retry of their own uncertain call | That operator |
| Proactive (actor-initiated) | `WORLD_APPROVER` ([runtime runbook](../../runbooks/runtime.md)); refused `approver_unconfigured` when unset |

Recovery returns the recorded outcome without consuming approval, capacity or outbox again. The
read adapter cannot execute a write admission. Proof:
`apps/runtime/test/mcp-write-admission.postgres.test.ts`.

[word-budget]: # (130)

## Uncertainty resolution

`PostgreSqlEffectResolutions` stores one immutable operator finding (`done` or `failed`) per settled
uncertain intent for the world's lifetime. Authenticate and authorize the operator after provider
verification. Bind the full address, space, terminal uncertain attempt and resolver. PostgreSQL timestamps
it. Exclude responses, arguments, free text and credentials.

Identical submissions return the record; changes conflict. Intent and attempt stay uncertain with
unknown cost; nothing is enqueued or retried. Proofs:
`apps/runtime/test/effect-resolutions.postgres.test.ts` and `tests/database/effect-resolutions.sql`.

[word-budget]: # (72)

## Governed writes and human controls

| Effect class | Approval |
| --- | --- |
| `read` | None |
| `network` | Per the binding's approval policy |
| `external-write`, `destructive`, `cost` | Always |

Approval never creates a missing grant; there are no standing approvals, and changed arguments need
a new one. Membership, pin, binding, kill switch, budget and live timeline are rechecked at
reservation and dispatch; repeated clicks authorize nothing more.

With the trusted host hook, the actor checkpoints a call in `approval_waiting` with its encrypted
proposal and identity. Recovery reads approval state; no model authorizes the call. Denied, expired
and revoked approvals become recorded tool refusals; a missing approval dependency fails closed.

`apps/runtime/src/effect-controls.ts` rechecks scoped authority. Encrypted argument previews must match
the argument hash. POST full scope and command identity to `/v1/runtime/effects/` with a verified
human bearer. No cross-origin browser or model access. See `@clockgrove/client` decoders in
`packages/contracts/src/owner-controls.ts`.

Fixture staging exposes only `uncertain` without `sessionId`, `resolve` and `retry` through `clockgrove_runtime`, all
requiring `runtime:world-operate`. Only scoped operator controls can append resolutions. The executor
cannot access resolutions or update `decided_by`. Local controls follow this table.

| Action | Who |
| --- | --- |
| `approvals`, `approval` | The designated approver; `approval` returns the exact argument preview |
| `decide` (approved or denied), `revoke` | The designated approver |
| `uncertain` with `sessionId` | A current session participant with conversation privacy; that session's proposals only |
| `uncertain` without `sessionId`, `resolve`, `retry` | `runtime:world-operate` and conversation privacy |

`RemoteHttpMcpWriteAdapter` shares the read adapter's credential handling and bounds and sends one
`tools/call`, never retried. A failure before sending is `failed`; a missing, malformed, rejected or
unpersisted reply after a possible send is `uncertain`. Redelivery, preview and replay never resend.
Credential canaries are screened before a result is stored or shown to a model.

Retry of an uncertain write is a new call with fresh approval and admission; the old record stays.
The binding's `idempotency` decides whether retry is allowed:

| Value | Meaning |
| --- | --- |
| `none` (default) | Never retry an uncertain write. |
| `application` | The same normalized arguments are safe to repeat. |
| `provider` | The provider honors a stable `Idempotency-Key` header on `tools/call` (a provider contract, not MCP). |

Models and tool results cannot set this or decide approval or resolution. The conversation shows
pending approvals with their preview and the session's unresolved uncertainty, even if the model
fails; the operator view shows routed approvals and uncertainty. The actor's reply cites its tool
call, uncertain or not.

[word-budget]: # (431)
