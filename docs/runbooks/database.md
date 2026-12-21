# Database lifecycle and verification

PostgreSQL journal events are canonical; runtime actors, queues, caches, indexes, snapshots and artifact references are never authorities.

## Schema changes and upgrades

[`db/schema/`](../../db/schema) is the baseline that creates a fresh database, one file per area; an object depending on a later area goes there. Deployed databases upgrade in place ([ADR](../adr/clockgrove-adr-schema-upgrades.md)); only `staging` (and environments marked disposable, #1747) recreates.

A schema change edits the owning baseline file (a new column goes last: column order is compared) and adds the next forward-only upgrade, `db/upgrades/NNNN-slug.sql` ([rules](../../db/upgrades/README.md)). It runs as `clockgrove_migrator`, in its own transaction unless its first line is `-- clockgrove:upgrade no-transaction`.

A schema's version counts its upgrades. `db/released/` holds a snapshot per released version (`schema-NNNN.sql`) and the versions and upgrade digests (`release.json`); `pnpm db:release-schema` appends, once `pnpm check` passes ([release](release.md)).

`pnpm check` refuses a bad upgrade name or gap, an edited or missing released upgrade, a baseline change without an upgrade, a bad `release.json`, and any change to an entry released at the base commit. `pnpm run test:db` upgrades the release before this build's version and compares it with a fresh baseline: `pg_dump --schema-only` text, database and parameter grants, and clockgrove roles.

The migrator-only ledger `clockgrove_schema.upgrades` holds a `baseline` row, then one per upgrade, each with its digest, the writing build's version (`target`) and `finished_at`; the highest `version` is the database's.

## Local prerequisites and isolation

Local and CI require PostgreSQL 18 (any minor) and pgvector 1.0.x or 0.8.6+, or commands stop saying how to install it.

The fixture finds `initdb`, `pg_ctl`, `postgres`, `psql`, `pg_config`, `pg_dump` and `pg_restore` on `PATH`, else in `pg_config --bindir` or `/usr/lib/postgresql/18/bin` (PGDG). Each must report PostgreSQL 18.

`scripts/ci/toolchain.sh` sets up the toolchain:

- It installs `postgresql-18`, `postgresql-client-18` and `postgresql-server-dev-18` without a fixed package version from PGDG's signed Ubuntu 26.04 repository. CI skips `postgresql-server-dev-18` when it reuses a verified pgvector build.
- It builds [pgvector 1.0.0](https://github.com/pgvector/pgvector/tree/v1.0.0) from commit `5ffa949c3f286ec8fe3b37ec4c17dd24d2522afc`. It verifies the archive's SHA-256 (`da29e434fa3eca443878bd6f7995b1ed9479130185a83d5e8dd7214e940dc247`) and `vector.control` before `make`.
- It records the commit and the source and `vector.so` digests, so a later run verifies the build rather than rebuilding.

`pnpm run test:db` and `pnpm run db:verify` each create a uniquely named cluster under the OS temporary directory on a free port, and always stop it and remove only its root. They contact no pre-existing, Docker or cloud database and drop an inherited `PGPASSWORD`.

### One shared server per test run

A `vitest.runtime.config.ts` run (`test:runtime`, the files `test:db` names, every `test:*` script on that config) starts one cluster in its global setup (`packages/testkit/src/postgres.mjs`). It applies the baseline once as database `clockgrove_baseline` and passes the address to workers in `CLOCKGROVE_TEST_DATABASE_SERVER`. Each `withDisposableDatabase` call then gets:

- **its own database**, `clockgrove_<pid>_<n>`, a `CREATE DATABASE … TEMPLATE` copy dropped with every `clockgrove_<pid>_<n>_…` database when the call ends. `applyMigrations` claims it at once; a second call is refused. The fixture's `database` and `environment.PGDATABASE` name it; no test names a fixed database.
- **a template of its own state**, when it passes `template: { name, build }`. The first caller to create `clockgrove_template_<digest>_build` builds it and renames it `clockgrove_template_<digest>`; later callers wait for that name and copy it. The native harness keeps one per pack.

Roles, `pg_stat_activity`, `pg_locks`, server lifetime, database names and transaction IDs are shared. A write open in another file holds back `pg_snapshot_xmin` in every copy, so tests await activation events with `expect.poll`.

A file that stops the server, changes or counts roles' sessions, reads `pg_locks` by relation or names databases calls `needsOwnDatabaseServer("<why>")` at top level and gets its own cluster, as does a call passing server `settings` or outside such a run (plain Node scripts, long-run and load-curve configs). A developer command a test spawns (`pnpm dev:world`, `pnpm playground`) drops `CLOCKGROVE_TEST_DATABASE_SERVER` and builds its own cluster.

The shared cluster allows 500 connections and runs with `fsync`, `synchronous_commit` and `full_page_writes` off.

### Fixture transport: `socket` or `loopback`

`databaseTransport` in `scripts/database/lib.mjs` picks the transport:

1. A non-empty `CLOCKGROVE_TEST_DB_TRANSPORT` wins. Only `socket` and `loopback` are valid; anything else fails the run.
2. Otherwise `socket` if the process can listen on a Linux abstract Unix socket (`abstractUnixSocketAvailable`).
3. Otherwise `loopback`.

| | `socket` | `loopback` |
| --- | --- | --- |
| Listener | A uniquely named Linux abstract Unix socket, under the 107-byte limit; no TCP | `127.0.0.1` at the allocated port; empty `unix_socket_directories` |
| Authentication | Trust, on that socket only | `--auth-host=scram-sha-256`, `--auth-local=reject` |
| Why | Default | Sandboxes refuse every `AF_UNIX` socket with `EPERM` (owner decision, 2026-11-07) |

In `loopback` mode each run draws a fresh 256-bit password. `initdb` reads it from a `0600` file deleted afterwards; login roles get a SCRAM verifier computed in the helper, so no SQL, error or log carries it. It travels only as `PGPASSWORD`, in `CLOCKGROVE_TEST_DATABASE_SERVER` and in URLs built from them.

## Schema ownership and roles

| Role | Purpose |
| --- | --- |
| `clockgrove_admin` | Initializes the cluster and enables pgvector |
| `clockgrove_migrator` | Owns the schema and applies the baseline; has RLS bypass, never granted to runtime |
| `clockgrove_runtime` | Application traffic; not a superuser, no RLS bypass, cannot inherit the migrator |
| `clockgrove_support`, `clockgrove_backup` | Read-only deployment duties |
| `clockgrove_management_reader` | Reads scoped Management identities, principals and workspaces. Only `clockgrove_management.link_identity` (`SECURITY DEFINER`) writes, linking identities to live principals with attribution and timestamp |
| `clockgrove_world_reader` | Reads committed World participation through forced RLS: live memberships, and revoked ones only when banned |
| `clockgrove_mcp_secrets` | See [MCP secret provider prerequisite](#mcp-secret-provider-prerequisite) |
| `clockgrove_research_executor` | Fixture staging [grants](../../scripts/database/research-grants.sql) cover turn/policy lookup, encrypted conversation artifacts, admissions, effect attempts and external-effect dispatches. The partition clock view excludes event payloads. Runtime retains journal commands, dispatch leases and retry conversations. No self-approval, provider credentials or role inheritance. |

`applyMigrations(tools, environment, options)` in `scripts/database/lib.mjs`:

1. checks locale and pgvector, and creates `vector` as the admin;
2. without a `clockgrove` schema, applies `db/schema/*.sql` in name order and the ledger's baseline row in one transaction as `clockgrove_migrator` (`created`), or claims a shared-server copy;
3. returns `unchanged` when the ledger matches this build;
4. when every ledger row is released or this build's and finished, applies pending upgrades in order in one locked `psql` session (`upgraded`). A failed upgrade rolls back and the next deploy resumes; a failed no-transaction one is refused until [repaired](infrastructure.md#when-a-deploy-fails);
5. otherwise refuses, naming the version found (newer, unfinished, unreleased or unknown). `staging` (`recreateOtherSchema`) drops every `clockgrove` schema and recreates.

`pnpm db:migrate` (`scripts/database/migrate.mjs`, also run by `scripts/ci/deploy.mjs`), `pnpm db:verify` and `pnpm test:db` use it. Operators give `pnpm run db:migrate` an administrative connection through `PGHOST`, `PGPORT`, `PGDATABASE` and `PGUSER`; the command holds no credentials.

Query-facing tables are declared in `packages/persistence/src/schema.ts`. The SQL baseline owns extensions, constraints, triggers, grants and RLS.

On Neon only `clockgrove_migrator` is an API role; the deploy creates the restricted roles with [`deployment-grants.sql`](../../scripts/database/deployment-grants.sql) ([Database roles](infrastructure.md#database-roles)). `pnpm run test:db` runs that SQL in a Neon-shaped disposable cluster.

### Text search locale

Text search depends on locale, so every engine-created or restored database gets production's: Neon's PostgreSQL 18 builtin `C.UTF-8` (`databaseCreateOptions`). The in-page host splits alike; `applyMigrations` refuses another.

### Authentication and World participation

The engine stores no sign-in, session or credential; it verifies tokens from the world's trusted issuers. Migrator-owned `clockgrove_management` (`db/schema/02_authority.sql`) holds (issuer, subject) links to identities, principals and workspace membership. `clockgrove.world_memberships` (`db/schema/01_tenancy.sql`) holds committed membership, persona, scope, roles, grants and privacy ceiling.

- Event identity is scoped to `(tenant_id, event_id)`, so one tenant cannot probe another's event IDs.
- Readers use short read-only transactions, never runtime or migrator credentials before authentication.
- Unknown, uncommitted, revoked, malformed or mismatched facts refuse; each `world_memberships` read has `clockgrove.membership_in_force` as a top-level AND conjunct of its own WHERE, ON or policy (`scripts/check-membership-in-force.mjs`). A ban is also a revocation (CHECK `world_memberships_ban_revokes`); the reader returns a banned row without roles or grants.
- The baseline seeds no participation or ready world.

### Connections

The Hyperdrive adapter uses `pg` 8.23.1, one connection per operation, closed in `finally` after rolling back unfinished transactions. A connection error during cleanup fails the operation.

Closing a connection can hide an unread server termination: `pg-cloudflare` 1.4.1 drops undelivered data on Workers, and `pg` ignores the Terminate write's EPIPE on a Unix socket. So authority reads (`authenticationRead`, `apps/runtime/src/cloudflare-entry.ts`) then run `SELECT 1` on the same connection; a termination fails it and refuses the read (SQLSTATE 08006 without a server error). Canonical state and journal reads skip it: a later termination only causes a retry.

In `socket` mode the test URL's `host` carries the NUL-prefixed abstract socket address, reached through pg's `stream` option.

## Transaction-local runtime authorization

Every application database operation runs a short transaction that installs request authority transaction-locally:

```sql
BEGIN;
SELECT set_config('app.tenant_id', :tenant_id, true),
       set_config('app.principal_id', :principal_id, true),
       set_config('app.privacy_ceiling', :privacy_ceiling, true);
-- authorized statements
COMMIT;
```

The privacy value is `{"version":1,"allowedCategories":[...]}`. Categories are exactly `public_scene`, `private_cognition`, `conversation`, `credential` and `operator_evidence`, a set, not an ordering; duplicates or unknowns fail closed. Privacy never grants tenant, world, timeline, actor, session or principal authority. No session-level `SET` is used.

RLS is enabled and forced on every runtime tenant-owned table. Policies require tenant and principal membership; privacy-bearing rows also require the category.

`tests/database/authorization.sql` is the attack suite. It runs as the runtime role over `seed.sql` and `hostile-fixture.sql` and proves:

- cross-tenant UPDATE and DELETE reach no rows, with or without `WHERE`, and no row moves to another tenant;
- UPDATE and DELETE on `events`, `event_dispatches` and `authority_decisions`, and DELETE on `command_receipts`, fail with `insufficient_privilege`;
- hostile context values never match another tenant or widen a ceiling;
- errors carry no other tenant's identifiers; a foreign identifier is refused exactly like an unknown one; hidden rows are never evaluated;
- tables the runtime cannot touch (`world_memberships`, `inspector_accesses`, `runtime_operator_actions`, `clockgrove_management.*`) and the `clockgrove_birth` tables refuse cross-tenant access;
- `record_inspector_access`, `record_runtime_operator_action` and `repair_world_reaction_publication` take tenant and principal only from the installed context.

The suite's `attack_surface` must list every RLS table in `clockgrove`, `clockgrove_management` and `clockgrove_birth`; a completeness check names any missing, and `test:db` proves it fails on an unexercised one. **A new RLS table needs** a row in `attack_surface`, fixture rows in `seed.sql` and `hostile-fixture.sql`, and its attacks in `authorization.sql`.

`tests/database/journal-immutability.sql` proves the receipt rules for the admin, migrator and runtime roles. `apps/runtime/test/journal-isolation.postgres.test.ts` proves no authority or rows leak between transactions on one connection.

### One transaction per client

Concurrent transactions on one `PostgreSqlClient` mix authorization settings.

- Use one client per request (`withHyperdrivePostgreSqlClient`).
- Adapters use `withClientTransaction` (`packages/persistence/src/postgres-transaction.ts`). It rejects concurrent and nested transactions with `ConcurrentClientTransactionError` before SQL. Never send `BEGIN` directly.

Live owners call `configureReferee` per world (default off). Before inference, `reserveRefereeModelCall` permanently debits the gateway ceiling (microdollars) from `referee_budgets`; reconfiguring keeps the spend.

## Journal tables

The ordering and crash contract is in the [journal runbook](journal-replay.md).

| Table (schema file) | Rules |
| --- | --- |
| `command_receipts` (`03_journal.sql`) | `provenance` is `attributed` or `legacy-wave0`; a `legacy-wave0` receipt has no attribution, ActionId or decision. CHECKs require an attributed receipt's attribution, ActionId (= `attribution.causalRootActionId`), correlation, expected values, and a decision once not pending. `committed_at` is set exactly for `committed`/`rejected`, `failed_at` for `failed`. |
| `authority_decisions` (`02_authority.sql`) | One immutable allow or deny per `(tenant_id, command_id)`; `reason_code` exactly for deny. Forced tenant RLS. |
| `partition_states` (`04_partitions.sql`) | One hashed state document per partition with `revision`, `covered_head_sequence`, `document_hash` and `state_hash`; `document_version` is 2. `continuation`, `continuation_hash` and `continuation_command_id` are all set or all null. Revision and covered head never move back. |
| `partition_schedules` (`04_partitions.sql`) | One row per occurrence `(schedule_id, idempotency_key)`, `pending` or `done`. `partition_schedules_due_idx` serves the due and next-deadline queries in queue order (`tie_break_key` in `COLLATE "C"`). A `done` row completed over 90 days ago is retired, up to 100 per partition per completing statement. |

Receipt transitions (trigger `command_receipts_guard_transition`, SQLSTATE `CG006`): `pending -> committed | rejected | failed`. Terminal receipts never change, receipt identity is immutable, and receipts are never deleted or truncated. Decisions refuse UPDATE, DELETE and TRUNCATE; partition states refuse DELETE (`partition_states_guard`). These triggers apply to every role, owner and superuser included.

Runtime grants: `SELECT, INSERT` on `authority_decisions`, `events` and `event_dispatches`; `SELECT, INSERT, UPDATE` on `command_receipts`, `partition_states` and `partition_schedules`. Dispatch rows change only through the functions in [Dispatch claims and leases](#dispatch-claims-and-leases). Only the runtime may execute `begin_command`, `append_command` and `execute_journal`.

`append_command` raises `CG010` for an existing or repeated event ID and `CG011` for a `done` schedule naming no pending row.

Lock order: heads before `partition_states`; fence state only through `clockgrove.lock_partition_states`.

### Critical lookup plans

[`tests/database/journal-plans.mjs`](../../tests/database/journal-plans.mjs) checks `append_command` collision, dispatch and `begin_command` partition-head lookups. Run `node tests/database/journal-plans.mjs` (also in `pnpm run test:db`).

To add a lookup, seed representative rows and run its production SQL under `EXPLAIN (FORMAT JSON)` as `clockgrove_runtime` with RLS and transaction-local context. Assert node type, index name and index condition, never costs. Mutate the predicate to check the diagnostics. Dispatch selection omits only `FOR UPDATE` (production locks inside SECURITY DEFINER).

### Private cognition records

Actors' scripted cognition stays out of `public_scene` partition state (`db/schema/08_cognition.sql`):

- `clockgrove.partition_cognition` (one row per partition) and `clockgrove.snapshot_cognition` (one per snapshot) are `private_cognition` rows under forced RLS, `SELECT` and `INSERT` only.
- A `partition_cognition` row names the session principal, command and an allowing authority decision recorded by the same transaction (check `partition_cognition_writer_recorded`). A `snapshot_cognition` row is written by its snapshot's transaction. Both policies compare the cited row's `xmin` with the current transaction.
- A snapshot's record goes with its snapshot through a cascading foreign key.
- Cognition still embedded in a partition state moves out at its next command; until then it is not snapshotted (`legacyHeads`; a direct call throws `SnapshotLegacyStateError`).
- `clockgrove.decision_cognition_reads` holds one `private_cognition` row per committed routine decision that read a belief or memory, with the same RLS, grants and immutability. Replay reads none of it.

`inspector_accesses` subject `decision-cognition` records each `POST /v1/runtime/decision-cognition` access; an access without `private_cognition` is answered and recorded with reason `withheld`.

## Dispatch claims and leases

Migrator-owned `SECURITY DEFINER` functions (`db/schema/03_journal.sql`) own every `event_dispatches` transition; the runtime has no UPDATE or DELETE. They filter with `clockgrove.runtime_can_access`, reaching only the installed tenant within its ceiling.

| Function | Effect |
| --- | --- |
| `claim_dispatches(channel, limit, lease_owner, lease_ms)` | Leases due rows (`pending`, or `leased` with an expired lease) oldest first with `FOR UPDATE SKIP LOCKED`. Sets `leased`, increments `attempts`, stores the lease expiry in `next_attempt_at`. Returns each row's `backlog_age_ms` on the database clock. |
| `settle_dispatch(dispatch_id, attempt, outcome, error_class, retry_after_ms)` | Settles `delivered` or `failed` (terminal, with `settled_at`) or `retry` (back to `pending` after the delay). The attempt number fences: unless the row is `leased` at that attempt it returns false and changes nothing. |

The adapter is `PostgreSqlDispatchStore`; `apps/runtime/test/dispatch-claims.postgres.test.ts` runs in `test:db`.

### World-reactions consumption and recovery

`status = delivered` means the Queue accepted the message; a non-null `event_dispatches.consumed_at` means a consumer verified and committed the batch as the world's `system:world:<world_id>` principal (`consumed_principal_id`).

- `PostgreSqlDispatchStore.consumeWorldReaction` calls `consume_world_reaction` (`db/schema/07_actors.sql`). It checks the envelope against the committed events, records one disposition, and returns `duplicate` on redelivery or `invalid` for inconsistent input. Database errors propagate for transport retry.
- `due_world_reaction_principals` lets scheduled reconciliation find due work after a lost hint. Autonomous claims and settles require the principal's world to match the dispatch's.
- `consumed_at` overrides `status`; only `failed`, unconsumed rows need republication.
- Operators recover dispatches through the runtime's operator actions, not a database role ([runtime.md](runtime.md#world-reactions-queue-lifecycle)). Do not log payloads.
- `repair_world_reaction_publication(world, timeline, space, message)` returns a `failed`, unconsumed row to `pending`, due now; `attempts` keeps counting. It writes its audit row in the same transaction.
- `clockgrove.runtime_operator_actions` audits every repair and replay, written only through `record_runtime_operator_action` (300 rows per principal per tenant an hour, retired after 90 days).
- `record_world_reaction_dead_letter(tenant, message, class)` sets `dead_letter_class` and `dead_lettered_at` when a consumer's last attempt fails.

Dispatches are not retired; retiring them first requires that Queue and DLQ redelivery is impossible.

`clockgrove.inspector_accesses` records each inspector access with its `subject` (CHECK `inspector_accesses_subject_check`) through `record_inspector_access`.

`observable_world_readiness(tenant, world, timeline, space)` (`db/schema/01_tenancy.sql`) answers `ready`, `provisioning`, `failed` or nothing, keyed on `app.principal_id`.

`clockgrove.snapshot_due_partitions(compatibility, interval, limit)` (`db/schema/04_partitions.sql`) feeds the snapshot sweep. It returns ready partitions without an open continuation whose head is `interval` events past their snapshot under the current compatibility and pack hash, or have none, least recently attempted first. It writes only `partition_states.snapshot_attempted_at`.

## Artifact store

`db/schema/06_artifacts.sql` holds the artifact schema.

- `artifact_references` stores either `inline_content` (at most 131072 bytes) or a `storage_key` `<retention_class>/<tenant hex>/sha256/<hex>`. `content_hash` is `sha256:<hex>` of the stored bytes. R2 expires the `ephemeral/` prefix.
- Every class but `public_scene` is stored as AES-256-GCM ciphertext (`encryption = 'aes-256-gcm-v1'`) under a recorded `data_key_version`. `credential` is refused. No plaintext hash is stored.
- `artifact_data_keys` holds one KEK-wrapped data key per tenant, world, private class and version. The KEK never reaches PostgreSQL. RLS uses the privacy ceiling.
- The runtime may only append artifacts. On data keys it may insert and update `kek_id` and `wrapped_key`, never delete. Support and backup have no privilege.

The adapter is `PostgreSqlArtifactStore` (port `ArtifactStore`). It reauthorizes in short transactions, never inside a journal transaction.

- **Reads:** another tenant, a ceiling without the class, an altered scope and a missing ID all give `ArtifactNotFoundError`. Bytes return only after length and SHA-256 match.
- **Inline:** public JSON and `text/*` up to 128 KiB.
- **Sealed:** private classes use their (tenant, world, class) data key, created on first use and wrapped by the `keyring` option (`WebCryptoKeyring.fromJson(ARTIFACT_KEYRING)`). No keyring or an unknown KEK fails with `ArtifactKeyUnavailableError`; a failed unwrap or tag is `ArtifactIntegrityError('decrypt')`.
- **Spill:** larger or binary artifacts go to the `bucket` option (`R2BucketLike`), written before any SQL. A get takes the key from the authorized row. A missing, truncated or altered object is `ArtifactIntegrityError` (`missing`, `size`, `hash`); no bucket gives `ArtifactBlobStorageUnavailableError`. `MemoryR2Bucket` is the local fake.
- **Tombstones:** `clockgrove.artifact_tombstones` holds one immutable row per ended ingestion source, written through `tombstone_ingestion_artifact`. A read or put at a tombstoned ID is `ArtifactTombstonedError`. Only the ingestion store (`ingestionArtifactStore`) gets an `eraser` (`R2ObjectEraser`), which deletes only tombstoned objects ([context ingestion](../protocols/context-ingestion.md#ends)).

The runtime's `composeArtifactStore` (`apps/runtime/src/cloudflare-entry.ts`) uses the `ARTIFACTS_BUCKET` binding through `workersR2Bucket` and no keyring, so it stores `public_scene` only. Private conversations and ingestion use their own `ARTIFACT_KEYRING` stores. Every Wrangler file binds `ARTIFACTS_BUCKET` to that environment's `resources.buckets.artifacts`; `pnpm check` (`infra/check-configuration.mjs`) refuses another bucket.


### Artifact key rotation

- **Data key:** `rotateDataKey(authorization, { tenantId, worldId, privacyClass })` adds version N+1 under the current KEK. New puts use the highest version; old artifacts keep theirs. Nothing is re-encrypted.
- **KEK** (the `ARTIFACT_KEYRING` secret, a reviewed dual-key transition):
  1. Deploy a keyring holding the old and new KEK, with `current` set to the new one.
  2. For each tenant, run `rewrapDataKeys(authorization, { fromKekId: "<old>" })` with a principal whose ceiling holds every private class. It rewrites only `kek_id` and `wrapped_key` and is idempotent. For each world with moderation case keys, its operator runs `PostgreSqlModerationReview.rewrapCaseKeys(authorization, tenantId, worldId, "<old>")` the same way, held evidence included.
  3. When `SELECT count(*) FROM clockgrove.artifact_data_keys WHERE kek_id = '<old>'` and the same count on `clockgrove.moderation_case_keys` both return 0 (as the migrator), deploy a keyring without the old KEK.
- Removing a KEK that rows still reference makes their artifacts unreadable and refuses puts in their scope. Restore the KEK and finish the rewrap.

## Table reference

All tables force RLS. See `db/retention.json` for bounds and linked protocols for contracts.

| Tables (schema file) | Key rules | Contract |
| --- | --- | --- |
| `conversation_sessions`, `conversation_participants`, `conversation_messages`, `conversation_turns` (`10_conversations.sql`) | `participant_isolation` requires the `conversation` ceiling and session participation. Messages and titles are `conversation` artifacts. Guards `guard_conversation_session`, `guard_conversation_participant` (`CG020`, `CG021`). | [conversations](../protocols/conversations.md) |
| `agent_runs`, `run_steps` (`07_actors.sql`) | Policies `run_reader`, `run_writer`, `run_closer`. Guards `guard_agent_run`, `guard_run_step` (`CG020`, `CG021`). Payloads are `conversation`-class artifacts. Audited as `agent-runs`. | [runs](../protocols/runs.md) |
| `actor_documents`, `actor_document_versions`, `document_change_sets`, `context_manifests` | Guards `guard_actor_document_version` (`CG023`, `CG024`) and `guard_actor_document` (`CG022`). `actor_context_candidates` returns metadata only. | [context assembly](../protocols/context-assembly.md) |
| `conversation_turns.model` | `conversation_turns_model_check` admits `^[a-z0-9][a-z0-9._-]{0,127}$`. | [capabilities](../protocols/capabilities.md) |
| `pilot_world_budgets`, `pilot_turn_budgets` (`08_cognition.sql`) | `reserve_pilot_model_call` permanently charges each attempt’s ceiling before dispatch, including fallbacks. Only database recreation resets counters. | #1411, #19 ($0.05/turn, $5/world). |
| `conversation_turn_fibers` (`10_conversations.sql`), `actor_processes`, `actor_process_segments` (`07_actors.sql`) | `guard_turn_fiber` moves phases forward only; one open turn per session. `append_actor_process_segment` checks the current lease (`CG022`) and budget (`CG025`). | [turn fibers](../protocols/conversation-fibers.md) |
| `moderation_cases`, `moderation_case_grants`, `moderation_case_widenings`, `moderation_case_audit`, `moderation_eval_label_settings`, `moderation_eval_labels`, `principal_sanctions`, `principal_sanction_journal`, `principal_sanction_statements`, `moderation_case_keys`, `moderation_case_evidence`, `moderation_legal_holds` (`10_conversations.sql`) | Readers: `runtime_moderation_case_reader`, `runtime_moderation_reviewer`, `runtime_moderation_operator`; only `open_moderation_case`, review (`CG062`), sanction (`CG063`) and retention (`CG064`) functions write. Cases record `closed_at`, `closed_reason` (`dismissed`, `expired`), `evidence_shredded_at`; evidence is sealed under a per-case key and shredded by `retire_moderation_records`. One open case per world/principal/kind; audits refuse UPDATE/DELETE. | [cases](../protocols/decision-shadow.md#cases), [review](../protocols/decision-shadow.md#review), [retention](../protocols/decision-shadow.md#retention) |
| `fork_manifests` (`03_journal.sql`), branch rows in `timelines` | A branch needs a parent, a `runtime:world-author` decision and a manifest in the same transaction. A ninth non-archived branch is refused (`CG026`). | [timelines](../protocols/timelines.md) |
| `graph_nodes`, `graph_edges`, `graph_evidence` (`09_graph.sql`) | Written only by the world's system principal. `traverse_world_graph` is `SECURITY INVOKER` and refuses over its node cap (`CG028`) or bounds (`CG029`). | [world graph](../protocols/world-graph.md) |
| `effect_intents`, `effect_attempts` (`11_effects.sql`); `mcp_read_turn_budgets`, `mcp_read_admissions`, `mcp_read_switches`, `mcp_read_retry_refusals` (`12_mcp.sql`) | No ordinary runtime access. Kept for the world's lifetime. Arguments and results are encrypted artifact references; never store credentials or remote error bodies. Unknown cost is NULL. | [MCP effect ledger](../protocols/mcp.md#effect-ledger) |

## Actor activation event cursors

`clockgrove.actor_activation_policies` (`db/schema/07_actors.sql`) holds one row per actor ([proactive activation](../protocols/conversation-fibers.md#proactive-activation)). Its event cursor must not skip events when partitions commit out of journal order:

- The `events_transaction_stamp` trigger sets `events.transaction_id` (`xid8`) to `pg_current_xact_id()` on every insert.
- The cursor is `(event_cursor_transaction, event_cursor)`. A check reads later events in `(transaction_id, journal_position)` order (`events_commit_order_idx`). It takes an event only when `transaction_id` is below `pg_snapshot_xmin(pg_current_snapshot())`, so no later commit can land behind the cursor.
- Acknowledgement moves the cursor forward only. A new policy starts at its statement's `pg_snapshot_xmax`, position 0.
- The wait is bounded by the oldest open writing transaction in the cluster. A long write delays wakes and loses none.
- Checks `events_transaction_not_ahead` and `actor_activation_policies_cursor_not_ahead` refuse a stored ID ahead of the storing transaction.

### Restoring into another cluster

The target cluster’s transaction counter must exceed all stored event and cursor transaction IDs. Otherwise restored cursors skip new events.

- PITR, branches, physical replicas and `pg_upgrade` preserve the counter. Same-cluster logical restores are safe.
- A logical restore (`pg_dump`, `pg_restore`, logical replication) into a lagging cluster fails at COPY on the first `*_not_ahead` violation.
- **Rebase before dumping.** Stop the runtime. As migrator or administrator, run `SELECT clockgrove.rebase_activation_order();` on the source in a read committed transaction. Then dump and restore.
- The repair locks all three tables, briefly disables the member cursor monotonicity guard, and per timeline renumbers event transactions, activation cursors and member-feed checkpoints together, preserving each cursor's read set, member identity and simulated time.
- **Only a dump left:** restore it into a disposable cluster advanced past it (stopped, `pg_resetwal --epoch=<above the dump's>`; epoch = ID / 2^32), rebase, dump and restore that.
- **A rebased dump is still refused** when the target's counter is below a timeline's number of distinct cursors. Run that many short transactions on the target first (`SELECT pg_current_xact_id();` each) and retry.

## Snapshots

`clockgrove.snapshots` (`db/schema/04_partitions.sql`):

- A row indexes one artifact of its own scope and privacy class through `snapshots_artifact_target`.
- `covered_partition_sequence` is the covered partition head; `covered_sequence`, the route stream's sequence there, may not exceed it. `snapshots_partition_head` allows one snapshot per covered head.
- `state_hash` is 64 lowercase hex characters; `compatibility` is a JSON object.
- The runtime may only append. Support and backup have no privilege.

## Preview effect policy

Trigger `event_dispatches_preview_effect_policy` (BEFORE INSERT on `clockgrove.event_dispatches`, `db/schema/11_effects.sql`) refuses an `external-effects` dispatch unless its timeline is `live`. It raises `CG012` (`JournalPreviewEffectRefusedError`), so the whole command writes nothing. A timeline the inserting role cannot see counts as not live. The effect ledger does not relax this gate. A non-live timeline may record a blocked read intent without a dispatch. `apps/runtime/test/journal-isolation.postgres.test.ts` covers branch refusal and live commit.

## World birth tables and provisioning cases

Schema `clockgrove_birth` (`db/schema/05_birth.sql`) holds world birth; the runtime has `USAGE`. Every table carries `tenant_id` with forced RLS policy `tenant_isolation`, and composite foreign keys keep references inside one scope.

`provisioning_cases` is the only birth table the runtime may update. The other nine (packs, installations, birth state, schedules, random streams, cognitive seed refs) reject UPDATE, DELETE and TRUNCATE for every role (`reject_mutation`, `CG006`).

Case transitions (`guard_case_transition`, `CG006`): `requested -> seeding | failed`, `seeding -> verified | failed`, `verified -> ready | failed`. A case becomes `ready` only when its world is. Reusing a case identity with a different request raises `ProvisioningCaseConflictError`. A new case for an installed `packId`/`version` with another `contentHash` raises `PackVersionConflictError`.

A world is `ready` only after `WorldReady` commits, once the stored birth rows reproduce the pack's `expectedSeedProjectionHash`. `PostgreSqlWorldProvisioningStore` takes test-only fault points (`genesis`, `seed-command-<n>`, `projection-verified`, `ready`, before or after commit); a retry resumes at the first uncommitted stage.

The `scoped_authority_read` policy on `world_memberships` applies `clockgrove.membership_in_force` with bans and `clockgrove.world_is_ready(tenant_id, world_id)`. Runtime entry (`PostgreSqlCanonicalRuntimeStateSource`) also filters on `lifecycle_status = 'ready'`.

## Committed timeline clock policy

`partition_states.clock_policy` is a nullable canonical node. When missing, the latest `ClockPolicyChanged` event rebuilds it, else paused genesis defaults. Every command reads that event under the partition lock through the partial index `events_clock_policy_idx`, which grows with clock changes only.

A definer trigger gives every world one `tenant_principals` row `system:world:<world_id>` with `system_world_id` set. Member and Management principal IDs cannot start with `system:`. The system principal has no identity link or membership. The runtime-only `resolve_ready_clock_principal` resolves it for a ready world and active scope and creates nothing. Payload bounds are in the [command protocol](../protocols/runtime-world-commands.md#timeline-clock-controls).

## Fixtures and exact commands

`db/fixtures/current-schema.sql` is representative data for the current schema.

From the repository root, after `pnpm install --frozen-lockfile --ignore-scripts`:

| Command | Proves |
| --- | --- |
| `pnpm run test:db` | RLS, roles, receipt immutability, atomic append, concurrency, retry, fault injection, decisions, the runtime gateway and upgrade equivalence |
| `pnpm run test:replay` | The accepted goldens and deterministic state evidence |
| `pnpm run db:verify` | The schema on an empty database and with the fixture: pgvector, tables, roles, grants, forced RLS, triggers, named CHECKs, cosine behavior |

## Owned local backup/restore integrity

The disposable cluster runs one custom-format `pg_dump`/`pg_restore` roundtrip into `<database>_restore`, after verifying cluster-global roles, which dumps cannot recreate. Every canonical row is compared exactly, then ownership, runtime isolation, forced RLS and pgvector. Dumps stay below the cluster root and are removed in `finally`.

## Native Workers fixture transport

Only the active fixture from `withDisposableDatabase` exposes `withLoopbackTransport`.

- **`socket` mode:** a bridge (`scripts/database/native-transport.mjs`) on `127.0.0.1` pipes bytes to the fixture's abstract socket; `reuseSessions` reuses reset sessions ([ADR](../adr/clockgrove-adr-test-session-reuse.md)). It allows 16 connections, idle at most 35 s (over the 30 s kernel bound), closed before the server stops.
- **`loopback` mode:** no bridge; the callback gets PostgreSQL's port and the run's password, bounded by `max_connections`.

Database subprocesses share the process-group runner in `scripts/lib/subprocess.mjs`:

| Bound | Value |
| --- | --- |
| Tool deadline | 30 s |
| Fixture owner deadline | 5 minutes |
| Cleanup after cancellation | 12 s |
| CI command deadline | 30 minutes, then 30 s for cooperative cleanup |

A postmaster not confirmed stopped keeps its directory and fails the operation. A timeout never passes.

## Deploying a kernel registry change

A snapshot records its kernel registry hash, and `requireSnapshotCompatibility` refuses any other, so a registry change (a command or event version added or retired) voids every snapshot and exported replay bundle. Re-export replay bundles after the deploy (`exportReplayBundle`).

The new runtime skips old snapshots (`isSnapshotCompatible`) and every partition becomes due. The [scheduled sweep](runtime.md#scheduled-snapshots-and-verification-replay) snapshots up to four every 5 minutes, least recently attempted first, each after a verification replay from birth (`replay_events_per_second`, label `birth`). New snapshots get new artifacts: the ID carries the compatibility hash.

## MCP secret provider prerequisite

Before `db/schema/12_mcp.sql`, test bootstrap or hosted [migration SQL](../../scripts/database/deployment-grants.sql) creates `clockgrove_mcp_secrets`. The local migrator stays `NOCREATEROLE`.

```sql
CREATE ROLE clockgrove_mcp_secrets
  NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
```

Fixture staging alone enables LOGIN with a dedicated generated password. Elsewhere enforce NOLOGIN and clear passwords. Only SELECT/INSERT/UPDATE on sealed `clockgrove_mcp.credentials` envelopes under forced installation/owner RLS. No plaintext, keyring, canonical access or membership for runtime, support, backup, readers or actors.

Hold an exclusive session lock. Reconnect after loss/restart. Successors fence prior references, including pending OAuth connections. Prohibit transaction pooling, transparent reconnects and per-request adapters. Retain revocation tombstones for the installation’s lifetime.
