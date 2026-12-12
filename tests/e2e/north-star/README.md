# North-star fixture journeys

Run `pnpm test:e2e:north-star` with the [local PostgreSQL toolchain](../../../docs/runbooks/database.md). The command runs the native scripted and model-off journeys and the seeded scenario tests without a browser. For an interactive starting point use `pnpm dev:world --scenario showcase`.

Set `NORTH_STAR_TRACE_DIR` to a private directory outside the checkout to keep `scripted.json` and `model-off.json`. These files contain inspector evidence from disposable timelines. IDs refer to the worlds created during that invocation. Validation happens during the run even when no files are retained.

| Route | Evidence |
| --- | --- |
| scripted | Captured weather, scripted model responses and a captured MCP receipt, with a paired no-teaching control. |
| model-off | Provider transport disabled. The keeper responds to captured rain, Why explains the routine decision, and perception creates an episode and belief. The trace declares abstentions for activities requiring model participation or its output. |
| production-demo | Declared only. Live providers, the observation feed and live MCP lookup await hosted qualification in #951. The local suite permits zero live requests. |

## Reading a trace

The scripted trace uses the companion as teacher and the keeper as learner. The two histories run in separate copies of the same seeded timeline. Resolve a decision by its history (learner or control), command ID and draft index. Each history records its own captured observation ID. The weather report is stamped on submission, so IDs and wall times vary across launches.

The search lists causal-chain results for the weather, lessons, later learner choice and selected training event. The preview barrier must still be at that event when the fork is taken. Diagnostic replay checks the parent and branch hashes from birth. The agreeing shadow belongs to the covered evaluation. The novel evaluation abstains and hands off to a scripted model attempt.

Both routes run a deterministic counterfactual on a preview. Run inspection spans the proposal and completion of a research turn. The world system verifies private guide references under PostgreSQL row security. Ordinary readers can see the public decision Why but cannot retrieve inspector evidence.

The nightly `north-star` model-off journey connects two SDK clients to the native owner, discards one client and its recovery cursor while the captured-rain chain runs, and verifies its replacement reaches the same authorized projection. It also runs the model-off inspector and memory assertions. Other frozen failure points remain separate qualification work.

The same prepared model-off world also interrupts the canonical PostgreSQL writer before commit, retries the identical command, drops the SpaceDO delivery ledger while retaining native socket attachments (the local ledger-loss boundary), and delivers a consumed rain-chain message again beside an inconsistent message that must reach the native dead-letter queue. Each boundary retains the original inspector evidence, attributed keeper memory and membership identity, verifies model transport remains unused, and converges both SDK clients. This is local boundary qualification; a cross-version hosted deployment remains pending. Full platform hibernation, Workflow retry and the other frozen faults remain later parts of this Objective.

The scripted learning world qualifies the storage-preserving restart already needed to enable captured research. It preserves the taught choice, settled canonical history and state, membership and memory attribution, original keeper session and transcript, effect rows and immutable Why traces. Two SDK clients reconnect and converge at the canonical revision. The original skill-authoring session then accepts another Talk turn, and a one-millisecond physical advance commits while the keeper’s model transport is disabled, with no additional model attempt or external effect. The research provider’s independent `/count` remains unchanged across restart and continuation, including calls that might lack durable attempt rows. Providers remain scripted for the surrounding chain, including the subsequent compiled-policy decisions. Full platform hibernation and hosted deployment remain unqualified.

During that restart proof the second SDK client uses the distinct existing outsider identity with a temporary `public_scene` ceiling and unchanged grants. Both clients reach the canonical revision before restart, after reconnect, and after the committed model-off advance. Their physical projections agree, while the narrow client has no private cognition and sees Talk disabled with `conversation_not_permitted`. Conversation listing succeeds for the full client and returns `403 authorization_refused` for the narrow client at each boundary. The fixture restores the outsider ceiling before the later policy decisions.

The same connected clients also observe a model stream interrupted after its first visible delta in the original keeper session. The reply is already durable when that delta is emitted, but the interrupted stream has no final receipt. Resending the same message recovers the committed caretaker/reply pair, reports `completed`, and replays the same receipt on another resend without another reply. Canonical history, memories, membership and effect attribution, Why traces and the independent research call count remain unchanged across failure and recovery; the subsequent physical advance still commits with model transport disabled. This local actor checkpoint injection qualifies stream interruption, not a hosted provider outage.

## Per-failure results

The same invocation writes `model-off-faults.json` and `scripted-faults.json` to `NORTH_STAR_TRACE_DIR`. Each artifact carries its route and disposable world scope. Its `failurePoints` entries use the Wave 8 entry schema's item format (`id`, `status`, and the actual injection test's `file` and `test`); the frozen declaration and earlier fault matrices are unchanged. Validation and exact boundary-list assertions also run when no output directory is set.

`new` records only an injection whose native assertions completed: SDK context loss/reconnect, PostgreSQL interruption, local socket delivery-ledger loss, Queue duplicate/DLQ, storage-preserving owner restart, and model stream failure. The ledger-loss boundary is not full platform hibernation. A separate `Worker/DO deploy` entry stays `hosted-pending`: replacing the local owner does not qualify a deployment across runtime versions. `clientScope: ["asset failure"]` reserves asset failure for downstream clients; it is not an engine pass.

These artifacts are partial qualification input, not a declaration that all fourteen failure points passed. Remaining cognition, isolation, storm, summary, full-hibernation and Workflow faults remain the later Objective parts. Their results must be added only after their real injections and assertions succeed. Each route file is overwritten by that route's next successful recording; use a fresh private directory for each invocation and retain it with that invocation's terminal command receipt. A failed invocation cannot qualify a stale artifact from an earlier run.
