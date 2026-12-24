# Governed research

`apps/runtime/src/research.ts` composes admission, the effect ledger, encrypted artifacts and the
queue consumer. Order for each call:

1. Resolve installation, reviewed pin, binding and member grant (or the installing owner for a
   proactive turn).
2. Normalize arguments and run network preflight.
3. Reserve capacity and write the effect with its encrypted argument artifact. The outbox publishes
   only an effect reference on `external-effects`.
4. Before execution, recheck revocation and kill switches.
5. The adapter resolves credentials through the installation owner.

Only one attempt sends; redelivery reads the stored result. The executor heartbeats every 15
seconds. An attempt whose last heartbeat (or start) is over 60 seconds old is lost: reconciliation
uses a sealed result or records uncertainty, rechecking the lease under the intent lock so a
concurrent heartbeat keeps it started. A late completion cannot overwrite a terminal disposition. A
completed call wakes the same [turn](../../world-and-play.md#words-with-no-special-meaning) through `tool_completed`.

A labelled, bounded
excerpt enters model context; the full sanitized result stays protected. `[tool:<callId>]` citations
and run steps link message, turn, run, call, grant, effect and result. See
[turn recovery](../conversation-fibers.md#governed-research-turns),
[run evidence](../runs.md#research-evidence) and the
[operator procedure](../../runbooks/runtime.md#external-effects-recovery). CI and local proofs
use scripted models only.

[word-budget]: # (193)
