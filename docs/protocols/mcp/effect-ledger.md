# Effect ledger

`effect_intents` and `effect_attempts` (`db/schema/11_effects.sql`) record every remote call. The
base runtime role has read-only ledger access with scoped MCP installation authority and the
`operator_evidence` ceiling. Fixture staging adds scoped operator recovery grants. Installation
and binding authority alone never authorize a call.

- Intent identity and its idempotency key last for the world's lifetime.
- Each intent allows one attempt. An interrupted call is never resent under that identity.
- Attempts end in an explicit disposition, including uncertain; uncertainty is never guessed.
- Success requires an encrypted result. Arguments and results live in encrypted artifacts.
- Unknown cost stays distinct from zero.
- Non-live timelines cannot enqueue external calls
  ([preview effect policy](../../runbooks/database.md#preview-effect-policy)).

[word-budget]: # (114)

## Attempt persistence

`PostgreSqlEffects` (`packages/persistence/src/postgres-effects.ts`, ledger-write authority) runs
the attempt lifecycle. Claiming locks the full effect identity; only the transaction moving an intent
from pending to started gets the attempt, and duplicates read state. An attempt stays started until
an outcome settles it and its intent together; recovery settles a started intent from its terminal
attempt. Known and unknown cost are counted apart.

An operator retry of an uncertain effect opens a new session in the voice of the effect's session
(`clockgrove.conversation-mode`). An effect with no session for its actor retries in the `cognitive`
voice.

[word-budget]: # (95)

## Read-execution transport

`RemoteHttpMcpReadAdapter` (`packages/application/src/mcp-execution.ts`) initializes, acknowledges
and sends one `tools/call`, with no retry. It refuses every redirect on `tools/call` and records
uncertainty. It gets the credential through the vault callback; callers pass only the opaque
reference. It returns `McpReadEvidence` with `trust: untrusted_evidence`, a success or tool-error
status, text and unknown cost. `McpReadFailure` codes are `not_sent`, `uncertain` and
`result_refused`; none means a resend is safe.

| Limit (`MCP_READ_LIMITS`) | Value |
| --- | --- |
| Normalized arguments | 64 KiB |
| Output text | 64 KiB (configurable lower) |
| Text blocks | 32 |
| Nesting depth | 16 |
| JSON nodes | 16,384 |

Only bounded text crosses the boundary: control and bidirectional override characters are replaced,
and metadata and annotations are dropped. Unsupported, malformed or oversized
results are refused before the model sees them. Echo screening uses the exact Authorization token
sent. Results are untrusted evidence and never reach policy, catalog or grants.

[word-budget]: # (160)

## Intent and outbox persistence

`PostgreSqlEffects.reserve` atomically writes admitted intents and `external-effects` outbox rows.
Each executable call needs its own conversation event in scope, supplying the partition
(one dispatch per event). Blocked, simulated and refused intents record a reason without dispatch.

Identical retries return recorded effects. Changed hashes, identities, attribution, reservations
or dispatches fail closed. Missing or inconsistent dispatches stay unrepaired to avoid requeuing old work.

[word-budget]: # (66)

## Queue execution boundary

`apps/runtime/src/external-effects.ts` consumes `external-effects` with `TypedQueueConsumer`. The
payload carries identity only; the consumer checks it against canonical event and intent metadata.
Scope, source event, correlation, partition and privacy must agree. The argument hash is
rechecked: lowercase SHA-256 of UTF-8 JSON with recursively sorted keys. Non-JSON values are refused.

The consumer claims the attempt before calling the adapter; only the winner executes. A terminal
duplicate reconciles without a call; a started one fails visibly. Results are encrypted artifacts
before success is recorded; failures record fixed codes. A storage failure retries recovery, never
the call. Dead-letter and exhausted-publication diagnostics settle unsent effects and resume turns.

[word-budget]: # (106)

## Canonical read admission

`PostgreSqlMcpReadAdmission` (`packages/persistence/src/postgres-mcp-read-admission.ts`) reloads the
installation and exact reviewed read pin, resolves bindings through the capability registry, and
normalizes arguments through the pin's schema. A member turn also needs the exact versioned MCP
capability in its current membership grants; a binding cannot supply it. A proactive turn uses the
installing owner's current authority.

Capacity belongs to the [turn](../../world-and-play.md#words-with-no-special-meaning) across retries and run segments. One transaction reserves call, time,
output and cost with the intent and outbox; identical retries reserve nothing more. A conflicting
retry writes an immutable refusal receipt (`arguments_changed` or `retry_conflict`) without its
arguments. Reservations stay when actual cost is unknown, and are not price observations.

`MCP_READ_TURN_DEFAULTS` (`packages/persistence/src/postgres-mcp-admission.ts`):

| Bound | Default |
| --- | --- |
| Tool calls | 3 |
| Model steps | 4 |
| Cost | 250,000 microusd |
| Time | 135 s (45 s a call: three 15-second requests) |
| Output | 192 KiB (64 KiB a call) |

Less remaining capacity refuses a new call. Global, world and installation kill switches are checked
at reservation and before execution; a revocation or switch refuses the next admission, never a
call already sent. Switches need a privileged operator connection, with no actor capability or
HTTP endpoint.

[word-budget]: # (209)
