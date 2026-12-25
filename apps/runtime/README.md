# Runtime entry

`@clockgrove/runtime` is the world runtime for Cloudflare Workers. The
[runtime runbook](../../docs/runbooks/runtime.md) covers operation, provisioning and recovery.

[word-budget]: # (19)

## Entries

- `@clockgrove/runtime` exports the portable shells.
- `@clockgrove/runtime/cloudflare` (`src/cloudflare-entry.ts`) exports the default Worker handler, the
  `WorldDO`, `SpaceDO` and `ActorAgentDO` Durable Objects and nine Workflow adapter classes. Keeping it
  separate keeps the `cloudflare:workers` dependency out of portable consumers.
- For account-free local play, use the [private game protocol](../../docs/protocols/private-games.md).

[word-budget]: # (49)

## World commands

`POST /v1/runtime/commands` accepts a strict version-1 envelope: the four `RuntimeScope` ids,
decimal-string `routingEpoch` and `authorityEpoch`, and `command: encodeCanonicalNode(CommandEnvelope)`.
It returns the canonical-node `WorldCommandResult`:

| Status | Meaning |
| --- | --- |
| 200 | committed |
| 409 | kernel refusal, or `world_not_ready` for a tenant member before readiness |
| 403 | authorization refusal |
| 401 | authentication refusal |

- Physical commands need committed world participation and `runtime:world-command`. Clock controls need
  `runtime:world-clock`; surface repair and `object.restore` need `runtime:world-repair`. Workspace administration and
  `runtime:no-op` cannot substitute.
- Unauthenticated callers and tenant outsiders learn nothing about readiness.
- Forking a world (`runtime:world-author`) is a separate service: see
  [timelines](../../docs/protocols/timelines.md).
- When retrying, keep the accepted bytes and authenticated metadata. An exact retry of a decided command
  returns the stored outcome, even after epoch changes. Changed bytes under the same command id are
  refused.
- `complete: false` keeps continuation semantics: trusted owner work resumes the stored continuation,
  and public commands cannot choose trusted chunk ids.

The [world-command protocol](../../docs/protocols/runtime-world-commands.md) covers retry identity,
fencing and recovery.

[word-budget]: # (177)

## Clock controls

[World time](../../docs/world-and-play.md#time) is controlled here. The same endpoint accepts `PauseWorld`, `ResumeWorld` and `SetClockPolicy` and returns the committed
`clockPolicy`. Ready worlds start paused at genesis speed with an activation cap of 86,400,000
simulation milliseconds. `ResumeWorld` anchors trusted server wall time; it differs from continuation
resume, which runs one bounded command chunk. Pauses exclude elapsed wall time; speed changes and capped
activations keep earned backlog.

Resume schedules the partition owner's alarm without any client present. Each activation admits at most
the cap in new earned horizon and starts at most four command attempts within 250 ms
(`OWNER_ACTIVATION_BUDGET`). Unused admissions and backlog stay in PostgreSQL. See
[timeline clock operation](../../docs/runbooks/runtime.md#timeline-clock-operation).

[word-budget]: # (109)

## Composition

- Worker and owner isolates compose PostgreSQL services from scalar bindings, including
  `HYPERDRIVE.connectionString`, and authenticate tokens from `TRUSTED_ISSUERS`.
- `injectRuntimeComposition(factory)` is the local and test override. It can supply authentication and
  queue consumers; fully supplied journal and canonical services take precedence.
- There is no fallback identity or store: missing composition or a missing database binding fails closed.
- The Hyperdrive adapter uses the pinned `pg` driver with `nodejs_compat`. Each operation reserves one
  connection for its reads and journal transaction and always closes it, so transaction-local
  authorization never outlives the operation.

[word-budget]: # (93)

## Bindings and queues

`runtimeBindingManifest` lists every binding the Worker needs (Hyperdrive, Analytics Engine, R2,
Durable Objects, Workflows, Queues and dead-letter queues, secrets, variables) and the Cron Triggers. Queue-name variables must match the physical queue names delivered as `batch.queue` and be
distinct.

- World-command commits publish `world-reactions` dispatches through the Queue binding. Consumption
  verifies the committed batch durably, once per tenant and message id. Publication and consumption
  status are separate.
- `external-effects` is consumed only when research is composed. `cognitive-indexing` refuses delivery.
- The scheduled handler recovers lost hints and expired leases without client traffic.

See the [Queue runbook](../../docs/runbooks/runtime.md#world-reactions-queue-lifecycle) for retry, DLQ,
recovery and retention.

[word-budget]: # (105)

## Routing

- The Worker authenticates before routing and passes trusted context only through internal Durable
  Object RPC. Namespace types describe public RPC methods.
- Names created with `idFromName` are read from the native state id and checked by the portable shell
  against the canonical scope ([named IDs](https://developers.cloudflare.com/durable-objects/api/id/)).
  Unnamed routes fail closed.
- Owner constructors do no canonical reads or writes; initialization restores only reconstructible local
  storage. World commands use an invocation-owned PostgreSQL journal, so PostgreSQL keeps mutation
  authority. The portable Worker owns HTTP error mapping.
- `scripts/check-boundaries.mjs` keeps provider types out of portable modules and every package.
  Provider declarations live only in the entry, the adapter implementation and its declaration companion.

[word-budget]: # (112)

## Local authentication fixtures

`authenticationFixture(undefined, role)` in `test/auth-fixture.ts` returns a fixture for a named role.
Pass its `event.credential` to `authenticationRequest({}, event.credential)`, then call
`authenticator.identify(request)` and `authenticator.authorize(identified, undefined,
"runtime:world-observe")`. `authenticationFixture()` with no role gives a `valid` session with
`runtime:no-op`.

| Role | Principal / external identity | World grants | Privacy ceiling |
| --- | --- | --- | --- |
| observer | `principal-observer` / `identity-observer` | `runtime:world-observe` | `public_scene` |
| operator | `principal-operator` / `identity-operator` | `runtime:world-observe`, `runtime:world-inspect` | `public_scene`, `operator_evidence` |

Both are scoped to `tenant-runtime` / `world-runtime` / `timeline-runtime` / `space-runtime`. Neither
grants operate, command, clock or no-op authority; only the operator can inspect
(`runtime:world-inspect`). `local/test-auth.ts` exports `LOCAL_TEST_PRINCIPALS`, `LocalTestRole` and
`DeterministicTestAuthProvider.createRoleSession(role, { revision, expiresAt })`. The provider maps
identities and verifies sessions; the fixture supplies the `WorldAuthorization` records. Its clock reads
100 and sessions expire at 200. These are test fixtures, never production identities.

[word-budget]: # (149)

## Tests

- The native journey in `test:runtime` runs the entry in workerd. Other local tests alias only the
  built-in base classes.
- `pnpm run test:db` runs the Hyperdrive adapter's journal test on a disposable PostgreSQL cluster over a
  Unix socket. It checks duplicate command bytes, canonical counts, rollback, authority cleanup and
  connection cleanup after a failed operation.

[word-budget]: # (58)
