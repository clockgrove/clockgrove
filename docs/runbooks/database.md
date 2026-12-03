# Database lifecycle and verification

Clockgrove uses PostgreSQL as canonical durable world history. Runtime actors, queues, caches,
indexes, snapshots, and artifact references do not become alternate authorities. Snapshots and
artifact references are acceleration metadata; journal events remain canonical.

## Schema changes before 1.0

The schema is one baseline in [`db/schema/`](../../db/schema): fourteen SQL files split by area
(`01_tenancy` … `14_ingestion`). An object belongs to the file of its area; a constraint, trigger or
policy that needs an object of a later area is placed in that later file.

Before 1.0 a schema change edits the baseline in place, in the file that owns the object. Nothing
preserves earlier schemas or stored data: there are no migrations, backfills, upcasters or
compatibility tests. A deployed database is recreated from the baseline; `pnpm db:migrate` refuses a
database that already holds the `clockgrove` schema. `pnpm check` (`scripts/check-boundaries.mjs`)
refuses, naming it, any file under `db/migrations/`.

## Local prerequisites and isolation

The supported database policy is exactly PostgreSQL 18.6 with pgvector 0.8.7 for local and CI. Hosted Neon PostgreSQL 18 ships pgvector 0.8.6, which schema creation also accepts: 0.8.7 only fixes an IVFFlat index-build overflow and the vector `avg` aggregate over no rows, and Clockgrove uses neither. The former
pgvector 0.8.1 and 0.8.6 versions are rejected. No other PostgreSQL minor or pgvector version is
implicitly compatible. The fixture looks for `initdb`, `pg_ctl`, `postgres`, `psql`, `pg_config`,
`pg_dump`, and `pg_restore` on `PATH` first. A tool missing there is taken from `pg_config --bindir`,
or from `/usr/lib/postgresql/18/bin` when `pg_config` is not on `PATH` either: PGDG's Debian/Ubuntu
packages put `initdb`, `pg_ctl`, and `postgres` there and not on `PATH`. A missing tool's error names
`PATH` and the fallback directory searched. Wherever it comes from,
every PostgreSQL executable must report 18.6. Schema creation checks both the available default and
installed extension versions before applying the baseline.

`scripts/ci/toolchain.sh` installs `postgresql-18`, `postgresql-client-18`, and `postgresql-server-dev-18` from
PGDG's signed Ubuntu 26.04 repository (CI skips `postgresql-server-dev-18`, which only compiles pgvector, when it reuses a verified staged build), each at `18.6-1.pgdg26.04+2`, and verifies their installed
package identities and `pg_config` version. It builds the [official stable pgvector 0.8.7 source](https://github.com/pgvector/pgvector/releases/tag/v0.8.7)
from commit `f37c13f68b57d2c3472b2214fbcff699d6d34876`. The archive at
`https://codeload.github.com/pgvector/pgvector/tar.gz/f37c13f68b57d2c3472b2214fbcff699d6d34876`
has SHA-256 `83d673c3b287cddbf3879f86215f043f2c2b56c69d37b2a77504910db1ed6e56`,
verified against the official tag on 2026-10-06 UTC. The script verifies this digest and `vector.control`
before `make` and `make install`, explicitly selecting `/usr/lib/postgresql/18/bin/pg_config`
and `OPTFLAGS=""` for both operations. No guessed pgvector Debian package pin is used. It then
records the commit, source digest and installed `vector.so` digest, so a later run verifies the
installed build instead of rebuilding it. Package versions and that record are checked on every run.
An isolated database preflight checks the available default version, creates the extension,
and checks the installed version before database qualification. The same fail-closed checks
run wherever the schema is created.

`pnpm run test:db` and `pnpm run db:verify` each create a uniquely named, owned cluster below the
operating system's temporary directory and allocate an available local port. The data and log paths
may therefore follow either a short or long `TMPDIR`. Clients reach the cluster through one of two
transports. The focused lifecycle regression starts a real server, queries it, waits for it to stop,
and proves resource removal once with ordinary `/tmp` and once with a deliberately long `TMPDIR`;
the long-path case deliberately fails after its query to exercise the same unconditional cleanup
path.

### One shared server per test run

A `vitest.runtime.config.ts` run (`test:runtime`, the files `test:db` names, every named `test:*`
script on that config) starts one cluster in its global setup (`@clockgrove/testkit/postgres`,
`packages/testkit/src/postgres.mjs`, issue 586), applies the schema baseline to it once as the
database `clockgrove_baseline`, and serves copies of it to the run's workers through
`CLOCKGROVE_TEST_DATABASE_SERVER`. Each `withDisposableDatabase` call then gets:

- **its own database**, `clockgrove_<n>`, made by `CREATE DATABASE … TEMPLATE` and dropped with
  every `clockgrove_<n>_…` database beside it when the call ends. `applyMigrations` on that fresh
  copy claims the baseline already in it (the server marks the copy with a database comment) and
  returns; a second call is refused, as on any database that holds the schema.
- **its own endpoint**, an abstract Unix socket (`socket`) or a loopback TCP port (`loopback`) in
  the run's main process. The endpoint reads only the startup packet and renames its database
  `clockgrove` to the copy, so a test that names `clockgrove` reaches its copy; every other name, and
  every byte after the startup packet, passes unchanged. `fixture.database` is the copy's name on
  the server.
- **a template of its own state**, when it passes `template: { name, build }`: the first caller in
  the run builds it from a fresh copy and the server keeps it as `clockgrove_template_<n>`; later
  callers wait for it and copy it. The native harness keeps one per pack, holding the provisioned
  world, its readers and outsider identity.

Server-wide state is shared: roles, `pg_stat_activity`, `pg_locks`, the server's lifetime,
database names, and transaction ids with the snapshot horizon. A write transaction another file
holds open keeps `pg_snapshot_xmin` back in every copy, so an activation event it overlaps reads as
unsettled until it ends; the owner checks again a second later and tests wait with `expect.poll`.
Copies are kept apart by name, not by the endpoint: it passes every name but `clockgrove` through,
so test support names each database it makes after its copy (`<copy>_…`). A developer command a
test spawns (`pnpm dev:world`, `pnpm playground`) drops `CLOCKGROVE_TEST_DATABASE_SERVER` from its
session's environment and builds and removes its own cluster. A test file that stops or restarts the server, changes or counts roles' sessions,
reads `pg_locks` by relation or creates databases by fixed names calls
`needsOwnDatabaseServer("<why>")` once at its top level; every database it asks for then comes from
a cluster started for that call, as does every call that passes server `settings` and every call
outside such a run (plain Node scripts, the long-run and load-curve configs). The shared cluster
allows 500 connections and runs with `fsync`, `synchronous_commit` and `full_page_writes` off,
since nothing in it outlives the run.

### Fixture transport: `socket` or `loopback`

The helper (`databaseTransport` in `scripts/database/lib.mjs`) picks the transport in this order:

1. `CLOCKGROVE_TEST_DB_TRANSPORT`, when set and non-empty, wins. Its only values are `socket` and `loopback`; any
   other value fails the run with an error naming the variable.
2. Otherwise `PENDULUM_LOCAL=1` selects `loopback`. Pendulum's local mode sets it in every child
   process and passes commands only an allow-list of environment variables, so a workflow-level
   switch would not reach the fixture.
3. Otherwise `socket`. CI and ordinary local runs keep this default.

`socket` (default). Clients connect through a uniquely named Linux abstract Unix socket. That short
abstract name stays below Linux's 107-byte socket-address limit regardless of the host
temporary-directory length. Trust authentication applies only to that socket; `listen_addresses`
is empty, so there is no TCP listener.

`loopback`. Pendulum's local sandboxes refuse every `AF_UNIX` socket, abstract and filesystem
alike, with `EPERM`; the owner decided on 2026-11-07, after a security review, that the sandboxes stay
that way and the fixture listens on loopback TCP instead. PostgreSQL listens on `127.0.0.1` at the
allocated port with an empty `unix_socket_directories`; any socket directory makes PostgreSQL
create a Unix socket, which the sandbox refuses. Loopback TCP is reachable by every local process
on a shared host (CI runners, development machines outside a sandbox), so this mode trusts no
connection: `initdb` sets `--auth-host=scram-sha-256` and `--auth-local=reject`. Each run draws
a fresh 256-bit password from `crypto.randomBytes`. The admin password reaches `initdb` through a
`0600` file in the run's owner-private temporary root, deleted as soon as `initdb` returns; every
login role gets the same password as a SCRAM verifier computed in the helper, so no SQL statement,
error or server log carries it. The fixture hands it out only as `PGPASSWORD` in its
`environment`, in the shared server's `CLOCKGROVE_TEST_DATABASE_SERVER` and in the URLs built from it (`connectionString` in
`apps/runtime/test/world-fixture.ts`, the native harness's Hyperdrive bindings); it is never
logged or written elsewhere. Inside a Pendulum sandbox the loopback listener is also confined to
the sandbox's own network namespace.

In both modes the helper never discovers or contacts a pre-existing database, and it drops an
inherited `PGPASSWORD`. Every success or operation failure passes through `finally`: the helper
immediately stops its owned server, waits for shutdown, and recursively removes only its unique
cluster root. It uses no Docker service, cloud database, production credential, persistent server,
or hard-coded PostgreSQL executable path.

## Schema ownership and roles

The disposable cluster and a hosted deploy use these roles:

- `clockgrove_admin` initializes the cluster/database and enables the pgvector extension;
- `clockgrove_migrator` owns the database schema and applies the baseline;
- `clockgrove_runtime` is the ordinary login used by canonical application traffic;
- `clockgrove_support` and `clockgrove_backup` retain their read-only deployment obligations;
- `clockgrove_management_reader` reads scoped Management identity/principal and optional workspace
  facts, and makes one write: it executes `clockgrove_management.link_identity`, a `SECURITY DEFINER`
  function that inserts a new identity link (never an update or delete, never a re-pointed pair) to a
  live principal and records who linked it (`linked_by_issuer`, `linked_by_subject`) and when
  (`linked_at`). It holds no direct `INSERT`, `UPDATE` or `DELETE` on `identity_links`;
- `clockgrove_world_reader` reads only exact scoped committed World participation through forced RLS:
  live memberships, and revoked ones only when they are banned (`banned_at` set), so the runtime can
  refuse a ban as a ban. A ban is also a revocation: the `world_memberships_ban_revokes` CHECK refuses
  a `banned_at` without a `revoked_at`. The runtime's reader returns a banned row without its roles
  or grants.

`applyMigrations(tools, environment)` in `scripts/database/lib.mjs` creates the schema. It checks the
available pgvector version, refuses a database that already holds the `clockgrove` schema, creates
the `vector` extension as the admin and verifies its installed version, then applies every
`db/schema/*.sql` file in file-name order in one `psql` invocation, in one transaction, as
`clockgrove_migrator`. A failure rolls the whole baseline back. `pnpm db:migrate`
(`scripts/database/migrate.mjs`, also the deploy path `scripts/ci/deploy.mjs`), `pnpm db:verify`
and `pnpm test:db` all go through it. Production operators give `pnpm run db:migrate` a PostgreSQL
administrative connection through the ordinary `PGHOST`, `PGPORT`, `PGDATABASE`, and `PGUSER`
variables; the command does not contain or discover credentials.

The runtime role is neither a superuser nor an RLS bypass role and cannot inherit the migrator's
authority. The migrator has explicit RLS-bypass authority; it is never granted to runtime.
Query-facing core tables are declared in `packages/persistence/src/schema.ts`. The SQL baseline owns
extension enablement, constraints, triggers, grants, and RLS because those need PostgreSQL-specific
semantics.

Hosted environments create the same roles differently. Neon has no superuser connection, and every
role made through its API is a member of `neon_superuser`, which reads and writes all data. So only
`clockgrove_migrator` is a Neon API role (with Neon's CREATEROLE, CREATEDB and BYPASSRLS); the
deploy runs [`deployment-grants.sql`](../../scripts/database/deployment-grants.sql) as it to create
the six restricted roles and `clockgrove_mcp_secrets` with SQL, with the attributes above and
OpenTofu-generated passwords, and refuses by name any of them that is a member of another role. See
[Database roles](infrastructure.md#database-roles). `pnpm run test:db` runs that SQL in a disposable
cluster shaped like Neon (a CREATEROLE `clockgrove_migrator` that is a `neon_superuser` member, no
restricted role yet), with `pg_stat_statements` and `passwordcheck` preloaded and DDL and
failed-statement logging on. It checks each stored SCRAM verifier against its generated password,
applies the baseline and passes the deploy's isolation query. It proves the SQL normalizes
drifted attributes, refuses by name a role it did not create, a `neon_superuser` member and a
password the server's policy rejects, and that no generated password reaches `pg_stat_statements`
or the server log. The disposable fixture takes extra server settings through
`withDisposableDatabase(operation, { settings })`.

### Authentication, Management and World participation

The engine stores no sign-in, session or credential (issue 669): it verifies tokens from the
world's trusted issuers. Migrator-owned `clockgrove_management` holds (issuer, subject) links to opaque
identities, principals and administrative workspace membership (`db/schema/02_authority.sql`).
The runtime uses it for verification only, with no provider write or enrollment connection.
Runtime-owned `clockgrove.world_memberships` (`db/schema/01_tenancy.sql`) records already committed
membership/persona, exact tenant/world/timeline/space, roles, explicit grants and privacy ceiling.
Event identity is scoped to `(tenant_id, event_id)`: a global key would let one tenant probe or squat
another tenant's event IDs. Management administration and provider sessions never create World
authority. Readers use short read-only transactions and scoped transaction-local settings, always
rollback/close on failure, and never use runtime/migrator credentials for pre-authentication lookup.
Unknown, revoked, malformed or mismatched facts refuse. Controlled fixture rows are restricted to
disposable tests; the baseline seeds no participation or ready-world state.

The schema also owns the atomic `clockgrove.execute_journal` function used by the persistence
adapter. It stores exact command bytes and their PostgreSQL-computed SHA-256, locks receipt and head
rows, verifies expected values, allocates sequences, appends immutable event bytes, writes dispatch
intent, and stores the stable result in one caller-controlled transaction. See
`docs/runbooks/journal-replay.md` for the complete ordering and crash contract.

### Connections

The Hyperdrive adapter uses `pg` 8.23.1 with one connection owned by each operation,
opened from its binding connection string and closed in `finally`. Cleanup rolls back
unfinished transactions. The operation-owned Client error listener retains connection
failures through cleanup so they cannot produce a successful result. Ending a connection can
discard a termination the operation has not read yet: on Workers, `pg-cloudflare`
1.4.1 `CloudflareSocket.close()` drops data its read loop has not delivered and reports no
error; on a Unix socket (local and CI) `pg` ignores its Terminate write's EPIPE while ending.
Node over TCP, with or without TLS, reads the termination before the socket closes. So the
authentication and authorization reads (`authenticationRead` in
`apps/runtime/src/cloudflare-entry.ts`) confirm their session: once the read succeeds, one
`SELECT 1` on the same connection, which a termination fails on every transport, refuses
the read. A failure the confirmation sees without the server's error carries SQLSTATE 08006
(connection failure). It costs one round trip per successful authority read. What decides it
is the rule for authority: an authentication or authorization read that observes
a termination refuses. Canonical state and journal results stay valid after a later
termination, which would only turn them into a retry, so they do not confirm, and on Workers
and a Unix socket a termination after their last reply is not observed. That includes the
canonical state read whose `authorityEpoch` the scene-join assertion signs: the request's
authority was already decided by confirmed reads, and the epoch is a value the server returned. Nor is one that reaches any connection
only while it closes, after every read. Serialized JSON strings and `Uint8Array`
bytes retain their existing meanings. In `socket` mode the disposable test encodes a NUL-prefixed
full abstract socket address in the URL's `host` parameter; the adapter uses pg's declared
`stream` configuration and a real Node socket for that address. Ordinary Hyperdrive URLs, and
`loopback` mode's `127.0.0.1` URLs with their per-run password, retain default transport.

## Transaction-local runtime authorization

Every application database operation starts a short transaction and installs all request authority
with transaction-local configuration:

```sql
BEGIN;
SELECT set_config('app.tenant_id', :tenant_id, true);
SELECT set_config('app.principal_id', :principal_id, true);
SELECT set_config('app.privacy_ceiling', :privacy_ceiling, true);
-- authorized statements
COMMIT;
```

The privacy value is JSON in the accepted version-1 shape
`{"version":1,"allowedCategories":[...]}`. Categories are exactly `public_scene`,
`private_cognition`, `conversation`, `credential`, and `operator_evidence`. This is a set, not a
scalar ordering. Duplicate or unknown categories fail closed, and privacy never grants tenant,
world, timeline, actor, session, or principal authority. No connection-session `SET` state is used.

RLS is enabled and forced on every runtime tenant-owned table. Its policies require a matching
tenant/principal membership, and privacy-bearing rows additionally require explicit category
membership. The real PostgreSQL test reuses one connection across transactions and proves that
tenant, principal, and privacy authority disappear after commit; it also proves cross-tenant reads
and writes fail.

`tests/database/authorization.sql` is the attack suite, run as the runtime role over the seeded
tenants plus the hostile-looking tenants in `hostile-fixture.sql`. It proves that:

- cross-tenant UPDATE and DELETE reach no rows, with and without a `WHERE` clause (a bare
  statement needs no SELECT rights, so only the write policies decide), and moving a row into
  another tenant is refused;
- UPDATE and DELETE of `events`, `event_dispatches` and `authority_decisions`, and DELETE of
  `command_receipts`, fail with `insufficient_privilege` in every context (immutability lives in
  the database), and an UPDATE that
  reaches a terminal receipt is refused by its guard;
- SQL metacharacters, LIKE wildcards, case and whitespace variants, confusable or invisible Unicode,
  and oversized values in tenant, principal and privacy-ceiling context never match another
  tenant or widen a ceiling;
- errors and refusals carry no other tenant's identifiers, a refusal for an existing foreign
  identifier equals one for an unknown identifier, and hidden rows are never evaluated (no
  error, no leaky function call);
- tables the runtime role has no privilege on (`world_memberships`, `inspector_accesses`,
  `runtime_operator_actions`, `clockgrove_management.principals`, `identity_links` and
  `workspace_memberships`) hold fixture
  rows that the runtime role can neither read nor write, and the world birth tables in
  `clockgrove_birth` accept no cross-tenant read, UPDATE, DELETE, INSERT or tenant-moving UPDATE;
- `record_inspector_access` records an allow only for a tenant member and a deny for any installed
  principal under an existing tenant (a deny naming no stored tenant writes nothing), takes tenant and principal only from the installed context, and refuses a missing
  principal, an invalid decision or reason, and an oversized ID;
- `record_runtime_operator_action` follows the same rules, and `repair_world_reaction_publication`
  needs a tenant member, reaches only a failed world-reactions row of that tenant in the named
  scope, and changes only its status and lease fields.

The attack suite covers every RLS table. It carries its own explicit list of exercised tables
(`attack_surface`), and each attack block iterates that list. A completeness check compares the list
with every RLS-enabled table in the `clockgrove`, `clockgrove_management` and
`clockgrove_birth` schemas and fails, naming the table, on any RLS table the suite does not exercise.
`pnpm run test:db` also runs the suite against a disposable database holding an extra RLS table the
suite does not exercise, and fails unless the suite fails there and names that table. A new RLS
table therefore needs a row in `attack_surface`, fixture rows in `seed.sql` and `hostile-fixture.sql`,
and its attacks in `authorization.sql`.

`tests/database/journal-immutability.sql` runs in `test:db` as `clockgrove_admin`,
`clockgrove_migrator` and `clockgrove_runtime` and proves the receipt state machine and the
immutability rules of the next section for each role.

`apps/runtime/test/journal-isolation.postgres.test.ts` runs in `test:db` and drives
`PostgreSqlJournal` and its event reader on one reused `pg` connection. It alternates tenants and
privacy ceilings, injects failures at the first and last server-side stage and after COMMIT, and
sends hostile identifiers and payloads. After each step the connection holds no authority and sees
no rows.

### One transaction per client

A `PostgreSqlClient` is one connection, and a connection runs one transaction at a time. If two
calls shared a client at once, one call's authorization settings and statements would land inside
the other's transaction. Some adapters also await non-database work (WebCrypto) while their
transaction is open, so the overlap is easy to hit.

- Wave 3 composition gives each request its own client (one connection per request), as
  `withHyperdrivePostgreSqlClient` does. Never share a client across concurrent calls.
- Every adapter opens its transaction through `withClientTransaction` in
  `packages/persistence/src/postgres-transaction.ts`. It refuses a second transaction on a client
  that already has one in flight with `ConcurrentClientTransactionError`, before sending any
  statement, so a mis-composed caller fails closed instead of crossing authorization contexts.
  Nesting one adapter call inside another's transaction on the same client fails the same way.
- New adapters use the same helper; no adapter sends `BEGIN` itself.

`journal-isolation.postgres.test.ts` starts two tenants' reads on one client at once and proves
that the first returns only its own rows, the second is refused, and the connection stays clean.

## Attributed receipts and authority decisions

`clockgrove.command_receipts` (`db/schema/03_journal.sql`) carries `provenance` (`attributed` or
`legacy-wave0`), `attribution`, `action_id`, `correlation_id`, `causation_id`, `expected`,
`authority_decision_id` and `failed_at`, and its status set includes `failed`. A `legacy-wave0`
receipt has no attribution, ActionId or decision. CHECK constraints require an attributed receipt to
carry attribution, an ActionId equal to `attribution.causalRootActionId`, correlation and expected
values, and a decision reference exactly when it is not pending; `committed_at` is set exactly for
`committed` and `rejected`, `failed_at` exactly for `failed`.

`clockgrove.authority_decisions` (`db/schema/02_authority.sql`) holds one immutable allow or deny
decision per `(tenant_id, command_id)`, keyed by `(tenant_id, authority_decision_id)`: outcome, world,
timeline, ActionId, attribution, inputs, `reason_code` (present exactly for deny) and `decided_at`. It
references its receipt and its timeline; the receipt references its decision through `(tenant_id,
authority_decision_id, command_id)`. No foreign key points from events to decision rows. It has forced
tenant RLS (`tenant_isolation`, no privacy class) and is part of the attack suite.

Receipt state machine (trigger `command_receipts_guard_transition`, SQLSTATE `CG006`):
`pending -> committed | rejected | failed`; terminal receipts never change ("command receipt is
terminal"). Tenant, command ID, request hash, bytes, target, provenance, attribution, ActionId,
correlation, causation, expected revisions, `created_at` and, once set, the decision reference never
change ("command receipt identity is immutable"), and receipts are never deleted. Triggers apply to
every role, owner and superuser included:

- `command_receipts_guard_transition` (BEFORE UPDATE OR DELETE) and
  `command_receipts_immutable_truncate` (BEFORE TRUNCATE) on receipts;
- `authority_decisions_immutable_rows` (BEFORE UPDATE OR DELETE) and
  `authority_decisions_immutable_truncate` (BEFORE TRUNCATE) on decisions.

Grants: the runtime role has `SELECT, INSERT` on `authority_decisions`, `events` and
`event_dispatches` (UPDATE and DELETE on the last two are revoked) and `SELECT, INSERT, UPDATE` on
`command_receipts` (DELETE is revoked). Dispatch rows change state only through the migrator-owned
functions described in "Dispatch claims and leases", which only the runtime role may execute.
`pnpm run db:verify` checks the decisions table's forced RLS, these four triggers, these privileges
and the dispatch function grants on the empty and the representative database.

## Partition-state projection

`clockgrove.partition_states` (`db/schema/04_partitions.sql`) holds one hashed state document per
partition (the world state and named random state of the kernel, plus the hash of its schedule
queue), with its kernel `revision`, `covered_head_sequence` (the journal head it covers),
`simulation_time`, `document` (a typed canonical node), `document_hash` and `state_hash`. It references
its partition through `(tenant_id, world_id, timeline_id, partition_id, space_id)`, has forced tenant
RLS (`tenant_isolation`, no privacy class: the ceiling applies to event reads, not to the kernel's
state load) and is in the attack suite as an `insert_update` table. Trigger `partition_states_guard`
(SQLSTATE `CG006`) keeps identity immutable, never lets revision or covered head move back and
refuses DELETE for every role; the runtime role has `SELECT, INSERT, UPDATE`. The `WorldReady`
transaction writes a world's first row.

`clockgrove.execute_journal` is a wrapper over `clockgrove.begin_command` and
`clockgrove.append_command` (see `docs/runbooks/journal-replay.md`), both executable by the runtime
role only. `pnpm run db:verify` checks the table's forced RLS, policy, trigger, privileges and function
grants, and that the baseline alone leaves it empty. `apps/runtime/test/world-command.postgres.test.ts`
runs in `test:db`.

## Durable schedules and continuations

`clockgrove.partition_schedules` (`db/schema/04_partitions.sql`) holds the kernel's schedule queue
(Wave 2 plan §7.3): one row per scheduled occurrence `(schedule_id, idempotency_key)` of a partition,
with its indexed fields (`due_at`, `priority`, `tie_break_key` in `COLLATE "C"` byte order, kind,
payload version, catch-up class, supersession), the typed canonical node of the complete kernel `item`
and its `item_hash`, `status` (`pending` or `done`), and `scheduled_by_command_id` /
`completed_by_command_id`. `pending` rows are the live queue. Two partial unique indexes over pending
rows keep one entry per schedule ID and the due index `partition_schedules_due_idx` `(tenant_id,
timeline_id, partition_id, due_at, priority, tie_break_key)`, which serves the due query and the
next-deadline query in the kernel queue's order. The table has forced tenant RLS, the attack suite
exercises it as an `insert_update` table, and trigger `partition_schedules_guard` (`CG006`) keeps
identity immutable and refuses DELETE for every role, except of a `done` row completed more than 90
days ago. The runtime role holds no DELETE; the statement trigger `partition_schedules_retire_done`
retires up to 100 such rows of each partition whose occurrence a statement completes. Receipts and
authority decisions are never retired; `db/retention.json` gives each table's reason.

`partition_states.document_version` is 2 (a CHECK admits no other): the document holds the world
state, the named random state and the hash of the schedule queue, so a reader that rebuilds the queue
from the pending rows detects a dropped, added or changed row
(`PartitionStateIntegrityError('schedule-mismatch')`). The state hash is
`sha256(canonicalBytes(state))`. Nullable columns `continuation`, `continuation_hash` and
`continuation_command_id` (all or none) hold the open continuation of an incomplete kernel result.

`clockgrove.append_command` applies the command's schedule mutations (`schedules: {done, put}`,
required exactly when it writes state; `done` first, then `put`) and the continuation in the same
transaction as the events and state, raises `CG010` for an event ID that already exists or repeats in
the batch, `CG011` for a `done` entry that names no pending row, and has the `after-schedules` fault
point. The `WorldReady` transaction writes the birth queue as pending rows. `pnpm run db:verify`
checks the table's forced RLS, policy, trigger, due index and privileges.

### Private cognition records

An actor's scripted cognition is kept out of the `public_scene` partition state
(`db/schema/08_cognition.sql`). `clockgrove.partition_cognition` (one row per partition) and
`clockgrove.snapshot_cognition` (one row per snapshot) hold it as `private_cognition` rows under forced
RLS: `SELECT` and `INSERT` only, with the read policy `runtime_can_access(tenant_id, privacy_class)`,
and triggers refuse `UPDATE` and `TRUNCATE`, and `DELETE` of a partition record. A snapshot's record
is retired with its snapshot through a cascading foreign key; the runtime has no `DELETE` grant on
either table. A partition state whose document still embeds cognition is accepted as recorded until
its next command, when the world owner writes the partition's record and a physical document. Such a
head is not snapshotted (the sweep verifies it by `exact` replay and counts it `legacyHeads`, a direct
call throws `SnapshotLegacyStateError`): its physical part could not replay to the whole-state hash it
records.

The owning transaction is the only writer of a private cognition record; the ceiling alone writes
none. A `partition_cognition` row is written by the session principal, holding an allowing authority
decision this same transaction recorded for that tenant and timeline (provisioning's WorldReady
command, or the command that moves an embedded cognition out of the state); its columns
`principal_id`, `command_id` and `authority_decision_id` name them, and the check
`partition_cognition_writer_recorded` requires them. A `snapshot_cognition` row is written by the
transaction that inserted its snapshot row. Both policies compare the cited row's `xmin` with the
current transaction.

`clockgrove.decision_cognition_reads` holds one `private_cognition` row for each committed routine
decision that read a belief or memory: the refs it read and their values, keyed by tenant, command
and draft index. The world owner writes the rows in the command's transaction, under its own ceiling
plus `private_cognition`. The table has the same forced RLS, `SELECT` and `INSERT` grants, writer
policy and immutability triggers as `partition_cognition`. The receipt's decision traces hold only the
refs. Replay reads no row of this table.

The inspector audit subject `decision-cognition` records one `inspector_accesses` row per
`POST /v1/runtime/decision-cognition` access, its `entry_id` the JSON `[commandId, draftIndex]` of the
decision it read. An access without `private_cognition` in its ceiling is answered `withheld` and
recorded `allow` with the reason `withheld`, so a withheld access is told apart from a served chain.
The 90-day inspector-audit retention covers these rows.

## Dispatch claims and leases

A dispatcher leases and settles `event_dispatches` rows while the runtime role keeps no UPDATE or
DELETE grant. Migrator-owned SECURITY DEFINER functions (`db/schema/03_journal.sql`) own every
transition. The migrator bypasses RLS, so both filter with `clockgrove.runtime_can_access`
themselves: they reach only the installed tenant's rows within the installed privacy ceiling.

- `claim_dispatches(channel, limit, lease_owner, lease_ms)` leases due rows (`pending`, or `leased`
  with an expired lease) oldest first with `FOR UPDATE SKIP LOCKED`, so concurrent claims are disjoint.
  It sets `status = 'leased'`, increments `attempts` and stores the lease expiry in `next_attempt_at`,
  so one predicate and `event_dispatches_pending_idx` cover pending rows and expired leases. Its
  result includes `backlog_age_ms`: each claimed row's age since `created_at`, on the database clock,
  for the dispatch backlog age metric.
- `settle_dispatch(dispatch_id, attempt, outcome, error_class, retry_after_ms)` settles `delivered`,
  `failed` (both terminal, with `settled_at`) or `retry` (back to `pending` after the delay). The
  attempt number is the fencing token: unless the row is `leased` at exactly that attempt it returns
  false and changes nothing, so a holder whose lease was reclaimed can never settle.

Lease columns: `lease_owner` (required while leased), `last_error_class` (`retryable` or `permanent`),
`settled_at` (set exactly for terminal rows) and `created_at` (backlog age). The adapter is
`PostgreSqlDispatchStore`; `apps/runtime/test/dispatch-claims.postgres.test.ts` runs in `test:db`.

### World-reactions consumption and recovery

`event_dispatches.consumed_at` and `consumed_principal_id` record consumption. Publication
`status = delivered` means the Queue accepted a message; it does not mean a consumer committed its
disposition. A non-null `consumed_at` means canonical batch verification committed. The principal is
the world's fixed `system:world:<world_id>` identity.

`PostgreSqlDispatchStore.consumeWorldReaction` resolves that identity from the canonical dispatch,
installs only a public-scene privacy ceiling transaction-locally, and calls `consume_world_reaction`
(`db/schema/07_actors.sql`). The function locks the source dispatch, compares canonical envelope
identity/scope/payload, and checks that the committed receipt's entire ordered event-ID list matches
its command's actual committed events, source anchor and event count. All events must share the
canonical route, correlation and public privacy class. The function records one disposition, returns
`duplicate` on redelivery, and returns `invalid` without success for inconsistent input. Database
operational errors propagate for transport retry; they are not malformed-input classifications.
Consumption writes neither events nor physical state and runs no simulation or other effects.

The trusted runtime resolves due background authority through `due_world_reaction_principals`;
scheduled reconciliation queries all due public world-reactions work after hint loss or isolate
replacement. The post-commit wake skips this query and claims as the committing world's system
principal. Its page bound reuses the adapter's existing 1,000-claim maximum. Autonomous claim and settle operations additionally require
the principal's canonical world to match the dispatch's world; member callers retain existing
claim/settlement semantics. Lease expiry and attempt fencing still govern publication recovery.

The scheduled snapshot sweep finds its work the same way, through
`clockgrove.snapshot_due_partitions(compatibility, interval, limit)` (`db/schema/04_partitions.sql`,
`PostgreSqlSnapshotStore.duePartitions`). This `SECURITY DEFINER` function, executable only by
`clockgrove_runtime`, returns up to `limit` partitions of ready worlds with no open continuation, each
with its world's system principal. A partition qualifies when it has no snapshot under
`compatibility` plus its world's pack hash, or its committed head is at least `interval` events past
the latest such snapshot, and its head is past every snapshot it has. The least recently attempted
come first, then the most behind. The function's only write is
`partition_states.snapshot_attempted_at`, stamped on each partition it returns, a fixed-size
operational column like `catch_up_reconcile_attempted_at`. Every read and write the sweep then
makes runs under the partition's principal and RLS. See
[runtime.md](runtime.md#scheduled-snapshots-and-verification-replay).

Operators inspect a scope's unconsumed dispatches (publication `status`, `attempts`,
`last_error_class`, times and the DLQ reason) through the authenticated runtime-state inspector, and
recover them through the operator actions, not a database role (see
[runtime.md](runtime.md#world-reactions-queue-lifecycle)); transport attempts differ from publication
attempts. Do not emit payloads to unrestricted logs. A delivered dispatch without consumption may
still be in flight or awaiting retry or DLQ replay. Replay sends the original canonical envelope
after the operational cause is corrected, preserving its message ID; successful prior consumption
remains a duplicate. A failed publication remains operator-visible and must be repaired explicitly,
rather than being mistaken for successful consumption.

Those paths use:

- `repair_world_reaction_publication(world, timeline, space, message)`, a migrator-owned SECURITY
  DEFINER function only the runtime role may run. As a tenant member under the installed authority,
  it returns a `failed`, unconsumed world-reactions row of the named scope, visible under the ceiling,
  to `pending`, due now, changing only `status`, `lease_owner`, `next_attempt_at` and `settled_at`;
  `attempts` keeps counting, so the attempt fence stays monotonic. It writes the action's audit row
  in the same transaction.
- `clockgrove.runtime_operator_actions`, the append-only audit of every repair and replay, accepted
  or refused, with forced tenant RLS and no runtime privilege: the runtime appends only through
  `record_runtime_operator_action`, which takes tenant and principal from the installed context,
  limits a principal to 300 rows per tenant an hour and retires the tenant's rows after 90 days. It is
  not part of the journal: an action writes no event, command receipt or authority decision.
- `event_dispatches.dead_letter_class` and `dead_lettered_at`, set together by
  `record_world_reaction_dead_letter(tenant, message, class)` when a consumer's last delivery attempt
  of a public world-reactions message fails; overwritten in place by a later dead letter, never
  touching publication or consumption.
- The partial index `event_dispatches_unconsumed_world_reactions` over unconsumed world-reactions rows,
  for the inspector's list.

`clockgrove.inspector_accesses` (`db/schema/02_authority.sql`) records each inspector access with its
`subject`; the CHECK `inspector_accesses_subject_check` lists every subject, among them
`causal-chain`, `runtime-state`, `event`, `scheduled-action`, `client-view` and `journal` (one read of
the world debugger's journal window or replay, `/v1/runtime/journal`, naming no command or entry).
`command_id` is required exactly for the causal chain. `entry_id` holds the event ID, the canonical
JSON `[scheduleId, idempotencyKey]` or the subject's own entry, at most 2100 octets (two 1024-octet IDs
plus JSON syntax); `inspector_accesses_subject_entry` names the subjects that require it and every
other subject has none. `record_inspector_access` has six-, seven- and eight-argument forms: the
six-argument form records a causal-chain access, the seven-argument form takes the subject, and the
eight-argument form also takes the entry. Grants, the rate limit and retirement are the same for
every subject.

The world reader's `observable_world_readiness(tenant, world, timeline, space)`
(`db/schema/01_tenancy.sql`) is a migrator-owned SECURITY DEFINER function keyed on `app.principal_id`
that answers `ready`, `provisioning`, `failed` or nothing (see the observation protocol).

When the two fields disagree, `consumed_at` wins. A publish that timed out after the Queue accepted
the message can leave `status = 'failed'` with `consumed_at` set: the batch was verified, so the row
needs no recovery. `status` records only what the publisher saw; consumption is the end-to-end fact.
Treat only `failed` rows with `consumed_at IS NULL` as needing republication.

Retention: consumption occupies columns on the dispatch row, so duplicates allocate no new evidence
and never change the successful timestamp or principal. Keep that evidence for the whole
source-dispatch lifetime, including transport and DLQ replay. Dispatches currently have no
retirement. Any future source retirement must first establish that Queue/DLQ redelivery is no longer
possible. The attack suite exercises these consumption columns and functions.

Native local Queue transport plus disposable PostgreSQL provides local evidence only. Passing
local commands does not establish hosted deployment behavior or full Wave 3 qualification.

## Artifact store

`db/schema/06_artifacts.sql` holds the artifact schema (RW-0207, issue 667).

- `artifact_references` stores either `inline_content` (at most 131072 bytes) or a `storage_key`,
  never both. `content_hash` is `sha256:<hex>` of the stored bytes; CHECKs tie inline bytes to their
  hash and length, and a spill key to `<retention_class>/<tenant hex>/sha256/<hex>`, where the tenant
  segment is the lowercase hex of the UTF-8 tenant ID, so a row can only name its own tenant's object.
  Encrypted rows are at least 29 bytes, and inline ciphertext starts with the envelope version `0x01`. `retention_class` is
  `durable` or `ephemeral` (R2 expires the `ephemeral/` prefix).
- Every class except `public_scene` is stored as AES-256-GCM ciphertext (`encryption =
  'aes-256-gcm-v1'`) under a recorded `data_key_version`; `credential` is refused. No plaintext hash
  is stored.
- `artifact_data_keys` holds one KEK-wrapped data key (61 bytes) per tenant, world, private class and
  version. The KEK never reaches PostgreSQL. Forced RLS uses the privacy ceiling, so a principal
  without the class cannot read the wrapped key.
- The runtime role may only append artifacts. On data keys it may insert and update `kek_id` and
  `wrapped_key` (rewrap), never delete. Support and backup have no privilege on either table.

`pnpm run db:verify` checks the privileges and that the migrator is refused by each named CHECK;
`pnpm run test:db` runs the attack suite over seeded rows of both tables in two tenants.

The adapter is `PostgreSqlArtifactStore` (port `ArtifactStore`). Every call reauthorizes in short
authorized transactions, never inside a journal transaction. A get selects by the full scope, so
another tenant, a ceiling without the class, an altered scope and a missing ID all give the same
`ArtifactNotFoundError`; bytes are returned only after their length and SHA-256 match. Public JSON
and `text/*` artifacts up to 128 KiB are stored inline. Private classes are sealed (envelope v1) under
their (tenant, world, class) data key, created on first use and wrapped by the `keyring` option
(`KeyEncryptionKeys`, `WebCryptoKeyring.fromJson(ARTIFACT_KEYRING)`); without a keyring or with an
unknown KEK they fail closed with `ArtifactKeyUnavailableError`, and a failed unwrap or tag is
`ArtifactIntegrityError('decrypt')`. `apps/runtime/test/artifact-store.postgres.test.ts`
runs in `test:db`.

Larger or binary artifacts spill to the `bucket` option (`R2BucketLike`, the `put`/`get` subset of the
Workers R2 binding) at `<retention>/<tenant hex>/sha256/<hex>`. The object is written with its
`sha256` before any SQL, so a crash leaves only an orphaned object that a retry overwrites. A get
fetches the key from the authorized row after COMMIT, never from the caller, so a denied read makes no
bucket call; a missing, truncated or altered object is `ArtifactIntegrityError` (`missing`, `size`,
`hash`) and returns no bytes. Without a bucket, spilling fails with
`ArtifactBlobStorageUnavailableError`. `MemoryR2Bucket` is the local fake.

`clockgrove.artifact_tombstones` holds one immutable row per ended ingestion source, written only
through `tombstone_ingestion_artifact` (`db/schema/14_ingestion.sql`). The store refuses a read of,
or a put at, a tombstoned ID with `ArtifactTombstonedError`; `artifact_references` stays append-only.
Only the ingestion Workflow's store (`ingestionArtifactStore`, inline limit 0, so every source is a
bucket object) gets an `eraser` (`R2ObjectEraser`), and `erase` deletes only a tombstoned artifact's
object ([context ingestion](../protocols/context-ingestion.md#ends)).

The runtime composes the store with `composeArtifactStore` (`apps/runtime/src/cloudflare-entry.ts`)
over the `ARTIFACTS_BUCKET` R2 binding, narrowed to `put` and `get` by `workersR2Bucket` (the
ingestion Workflow's store alone also gets `delete`, through `workersR2Eraser`). Every
`infra/wrangler/<env>.json` binds `ARTIFACTS_BUCKET` to that environment's
`resources.buckets.artifacts` (for example `rw-local-artifacts`), and `pnpm check` refuses a manifest
that names another bucket (`infra/check-configuration.mjs`). No artifact keyring is bound, so the
composed store stores `public_scene` only and refuses every other class with
`ArtifactKeyUnavailableError`. `apps/runtime/test/runtime-snapshots.postgres.test.ts` (in
`test:runtime`) runs the composed store in the native workerd/PostgreSQL harness against a Miniflare
R2 bucket: a JSON artifact one byte over the inline limit spills to its content-addressed key and
round-trips, a rewritten object is `ArtifactIntegrityError('hash')`, another tenant's read is
`ArtifactNotFoundError` and a private put is refused. The round trip on the validation deployment
stays pending on issue 3.

### Artifact key rotation

- **Data key:** `rotateDataKey(authorization, { tenantId, worldId, privacyClass })` adds version N+1
  under the current KEK. New puts use the highest version; old artifacts keep their recorded version
  and stay readable. Nothing is re-encrypted, so hashes, spill keys and metadata never change.
- **KEK** (the `ARTIFACT_KEYRING` secret, a reviewed dual-key transition):
  1. Deploy a keyring holding the old and new KEK, with `current` set to the new one.
  2. For each tenant, run `rewrapDataKeys(authorization, { fromKekId: "<old>" })` with a principal
     whose ceiling holds every private class. It rewrites only `kek_id` and `wrapped_key` and is
     idempotent.
  3. When `SELECT count(*) FROM clockgrove.artifact_data_keys WHERE kek_id = '<old>'` is 0 (as the
     migrator), deploy a keyring without the old KEK.
- Removing a KEK while any row still references it fails closed: those artifacts are unreadable and
  puts in their scope are refused, writing nothing. Restore the KEK and finish the rewrap.

## Conversations

`db/schema/10_conversations.sql` (Wave 5 RW-0501, issue 14) holds the private conversation
schema: `conversation_sessions`, `conversation_participants`, `conversation_messages` and
`conversation_turns`.

- **Participant scope:** each table has the `participant_isolation` policy, which is
  `runtime_can_access(tenant_id, 'conversation')` and
  `runtime_conversation_participant(tenant_id, session_id)`: the installed principal has a row in
  the session's participant set. That function is migrator-owned `SECURITY DEFINER`, so the
  policies never recurse. A member of the same tenant and world, a ceiling without
  `conversation`, and another tenant see no row and write none.
- **Participants:** one immutable row per human participant (principal and persona). A member
  inserts only their own row, and only before the session row in the transaction that creates it
  (the key to the session is deferred to commit); `guard_conversation_participant` refuses joining
  an existing session with `CG020`. A Caretaker message names its author participant and persona
  through a key to the participant set, and an actor answer names none. A turn names the
  participant whose message opened it.
- **Text is ciphertext:** a message's `content_artifact_id` and a session's `title_artifact_id`
  name `conversation`-class artifacts through `(tenant_id, artifact_id, privacy_class)`, the
  `artifact_references_class_key` unique key. The class is always encrypted.
- **Immutability:** the runtime role may only insert participants, messages and turns. Triggers refuse UPDATE,
  DELETE and TRUNCATE with `CG006`. On a session it may update only `state`, `title_artifact_id`,
  `message_count` and `updated_at`, and it may never delete one.
- **Guard:** `guard_conversation_session` starts every session active, empty and untitled. It
  keeps `deleted` terminal, lets `message_count` only grow and only while active, and admits at
  most 100 sessions that are not deleted per participant and world timeline (`CG021`). Other
  guard refusals are `CG020`.
- **Ordering:** messages are numbered from 1 per session (at most 1,000). Turns are numbered from 1
  (at most 500), and each turn's output follows its input. The store locks the session row to
  append one turn's two messages.
- **Retention:** see `db/retention.json`. Delete is a tombstone, and the ciphertext stays until
  Wave 9's crypto-shred.

## Run and step evidence

`clockgrove.agent_runs` and `clockgrove.run_steps` (`db/schema/07_actors.sql`, Wave 5 RW-0502,
issue 15) hold run and step evidence. See [run and step evidence](../protocols/runs.md).

- **Policies:** `run_reader` admits `runtime_can_access(tenant_id, 'operator_evidence')`, or a
  `conversation` ceiling and participation in the run's session. `run_writer` (INSERT) and
  `run_closer` (UPDATE) admit only a participant, and a run's `principal_id` must be the installed
  principal. An inspector reads and never writes.
- **State machine:** `guard_agent_run` and `guard_run_step` (`SECURITY DEFINER`) start every run
  `running`, with `root_run_id` equal to itself or to its parent's root and session. They allow a
  run or step one change only, from `running` to a terminal status, and stamp `ended_at`. They
  refuse completing a run with an open step, and close a run's open steps with any other
  disposition. They number steps in order from 1 inside a running run, and admit at most 2,000 runs
  per session (`CG021`). Other refusals are `CG020`. The runtime role may update only the
  disposition columns. DELETE and TRUNCATE are refused.
- **Payloads:** `prompt_artifact_id`, `input_artifact_id` and `output_artifact_id` name
  `conversation`-class artifacts through `artifact_references_class_key`. `command_id` names a
  `command_receipts` row and `output_message_id` a message of the run's session.
- **Audit:** reads are audited under the `agent-runs` inspector subject.

## Actor documents and context manifests

`actor_documents`, `actor_document_versions`, `document_change_sets` and `context_manifests` (Wave 5
RW-0505, issue 17) hold actor documents and context manifests. See
[context assembly](../protocols/context-assembly.md).

- **Policies:** document rows are read and written by a `private_cognition` ceiling, or by a
  participant of a session that addresses the actor (`runtime_actor_participant`). That participant
  never reads another session's summary, and creates only `actor_writable` documents. Change sets
  are written by their own principal: an operator's needs `private_cognition`, a model's comes from
  its session's participant. They are read by their author, `private_cognition` or
  `operator_evidence`. Manifests follow the run policy.
- **Guards:** the path fixes the kind and the kind fixes the write class (CHECKs).
  `guard_actor_document_version` (`SECURITY DEFINER`) admits a version only from a committed change
  set of the same actor whose proposer may write that class, as the head plus one, and moves the
  head. Its refusals are `CG023` (class or authority) and `CG024` (version). `guard_actor_document`
  admits at most 256 documents per actor (`CG022`). The source hash and size are CHECKed against
  the text. Versions and manifests are immutable, and DELETE and TRUNCATE are refused. Refused
  change sets retire after 90 days (`retire_refused_change_sets`).
- **Candidates:** `actor_context_candidates(tenant, session)` (`SECURITY DEFINER`) returns document
  metadata, never text, to a participant of the session only.
- **Audit:** reads are audited under the `context-manifest` and `actor-documents` inspector
  subjects.

## Model-backed turns

`conversation_turns_model_check` admits a route's model name matching
`^[a-z0-9][a-z0-9._-]{0,127}$`, the scripted fixture's `scripted-fixture-v1` included. See
[capabilities](../protocols/capabilities.md).

## Turn fibers and actor processes

`conversation_turn_fibers` (`db/schema/10_conversations.sql`), `actor_processes` and
`actor_process_segments` (`db/schema/07_actors.sql`) (Wave 5 RW-0503, issue 18) hold turn fibers and
actor processes. See [recoverable turn fibers](../protocols/conversation-fibers.md).

- **Policies:** a turn fiber has the participant policy of a session's turns: only a
  participant under a `conversation` ceiling sees or writes it, as themselves. Processes and
  segments have tenant isolation (`has_runtime_context`).
- **State machine:** `guard_turn_fiber` starts every turn `accepted` at attempt and lease epoch 0,
  moves its phase only forward in §7.1 order, freezes a terminal turn and a checkpointed answer,
  and lets the lease epoch only grow, with each claim one attempt. It admits at most 1,000 turns a
  session (`CG021`). A unique partial index allows one open turn a session. The runtime role may
  update only the checkpoint columns.
- **Processes:** `guard_actor_process` keeps a process's lease epoch, checkpoint and segment count
  from decreasing and gives a completed process no new lease. `append_actor_process_segment` admits
  a segment only under the process's current lease epoch and holder (`CG022` otherwise), only from
  its checkpoint, and moves the checkpoint (at most 64 segments). The runtime role may update only
  a process's lease. Segments never change. A process's mode and budget are frozen at start: a
  segment past its `segment_limit` or advancing more than its `step_limit` is refused (`CG025`), and
  a process whose segments are spent takes no new lease.
- DELETE and TRUNCATE are refused on all three. Retention: see `db/retention.json`.

## Actor activation event cursors

`clockgrove.actor_activation_policies` (`db/schema/07_actors.sql`) holds one row per actor. See
[proactive activation](../protocols/conversation-fibers.md#proactive-activation). Its event cursor
must not skip an event when partitions commit out of journal-position order (issue 128):

- **Appending transaction:** `events.transaction_id` (`xid8`). The `events_transaction_stamp` trigger
  sets it to `pg_current_xact_id()` on every insert, so no writer chooses it.
- **Cursor:** the pair `(event_cursor_transaction, event_cursor)`. A check reads the events after
  it in `(transaction_id, journal_position)` order through `events_commit_order_idx`. It takes an
  event only when `transaction_id` is below `pg_snapshot_xmin(pg_current_snapshot())`: every such
  transaction has ended, so no later commit can land at or before the cursor. A visible event of a
  newer transaction waits for the next check, and the check reports that more may be waiting.
- **Acknowledgement** moves the cursor to the event's pair, and only forward. A new policy starts at
  `pg_snapshot_xmax` of its configuring statement and position 0.
- **Cost:** the wait is bounded by the oldest open writing transaction in the cluster, not by this
  timeline's. A long write delays wakes and loses none.
- **Cluster-bound IDs:** both `transaction_id` and `event_cursor_transaction` are transaction IDs of
  the cluster that wrote them. The checks `events_transaction_not_ahead` and
  `actor_activation_policies_cursor_not_ahead` refuse any row whose ID is ahead of the transaction
  that stores it. In-cluster writes always pass.

### Restoring into another cluster

Rule: a database restores only into a cluster whose transaction counter is past every stored
activation transaction ID. Otherwise each new event would sort at or before a restored cursor and
never be read, and restored events would stay unsettled until the counter caught up.

- **Safe as is:** PITR, branches, physical replicas and `pg_upgrade` keep the counter. A logical
  restore into the same cluster (the W0-010 roundtrip) runs after the IDs it restores.
- **Refused:** a logical dump (`pg_dump`, `pg_restore`, logical replication) applied to a cluster
  that is behind. COPY fails on the first such row with a `*_not_ahead` check violation, so the
  table stays empty and the restore exits non-zero. Nothing is silently broken.
- **Repair: rebase before dumping.** With the runtime stopped, run
  `SELECT clockgrove.rebase_activation_order();` as the migrator or an administrator, in a read
  committed transaction, on the source. Then dump and restore. The function locks `events` and
  `actor_activation_policies`. Per timeline, each event's ID becomes the number of distinct cursors
  below it, and each cursor of rank r becomes `(r - 1, highest journal position)`. Every cursor keeps
  exactly the events it had read and the ones it had not, and each new event, whose ID is larger,
  is read once. The source stays consistent and can keep running.
- **Only a dump left:** restore it into a disposable cluster whose counter is ahead (stopped,
  `pg_resetwal --epoch=<above the dump's>`; an ID's epoch is its value divided by 2^32), rebase there,
  dump again and restore that.
- **A rebased dump can still be refused** if the target's counter is below the number of distinct
  cursors in a timeline (a freshly created cluster with thousands of subscribed actors). Run that many
  short transactions on the target first, such as `SELECT pg_current_xact_id();` each, and retry.

## Snapshots

`clockgrove.snapshots` (`db/schema/04_partitions.sql`, RW-0208, issue 677) is constrained so that:

- A row indexes one artifact of its own tenant, world, timeline, partition, space and privacy class:
  the only artifact foreign key, `snapshots_artifact_target`, covers all seven columns.
- `covered_partition_sequence` is the partition head the snapshot covers; `covered_sequence` is the
  route stream's sequence at that head and may not exceed it. `snapshots_partition_head` allows one
  snapshot per covered head and serves "latest snapshot at or before a head".
- `state_hash` is 64 lowercase hex characters, as in `partition_states`; `compatibility` is a JSON
  object.
- The runtime role may only append snapshots. Support and backup have no privilege.

`pnpm run db:verify` checks the privileges, the foreign key and that the migrator is refused by each
named constraint; `pnpm run test:db` runs the attack suite over seeded snapshots in two tenants.

## Preview effect policy

Trigger `event_dispatches_preview_effect_policy` (BEFORE INSERT on `clockgrove.event_dispatches`,
`db/schema/11_effects.sql`) refuses an `external-effects` dispatch unless its timeline's kind is
`live`, with `CG012` (`JournalPreviewEffectRefusedError`), so the whole command writes nothing. A
timeline the inserting role cannot see counts as not live. This is the enforcement of the preview
gate; the canonical effect ledger does not replace or relax it. Local read research records a blocked
intent on a non-live timeline without adding a dispatch; it does not enable remote execution in
previews. `pnpm run db:verify` checks the trigger;
`apps/runtime/test/journal-isolation.postgres.test.ts` covers branch refusal and live commit.

## Effect ledger foundation

`effect_intents` and `effect_attempts` (`db/schema/11_effects.sql`) are canonical history, with forced
RLS and no ordinary runtime write privilege. Scoped operator-evidence reads do not authorize
execution. Already-admitted intents and their external-effects outbox rows are persisted atomically
through an internal path that adds no runtime write privilege, and the Queue execution boundary runs
over privileged storage. Canonical read admission keeps durable per-turn capacity in
`mcp_read_turn_budgets` and immutable `mcp_read_admissions`, with emergency fences in
`mcp_read_switches` (`db/schema/12_mcp.sql`); all three have forced RLS and no ordinary runtime
access, and the admission transaction persists capacity, intent and outbox atomically. Immutable
`mcp_read_retry_refusals`, with the same forced RLS and privileged-only access, retains one
metadata-only receipt per distinct conflicting retry identity, linked to the original effect, without
changing its admission or capacity. The turn fiber carries encrypted research-history references and
durable model accounting, and run steps carry bounded tool evidence; their retention is that of their
conversation/run owners. Local runtime composition connects the Queue consumer and actor
continuation; hosted activation retains its separate gate.

Retain intent identity, idempotency and attempt dispositions for world lifetime, as recorded
in `db/retention.json`. Deleting those rows could allow a replay to lose the evidence that a
call already started. Arguments and results are encrypted artifact references; never put
credentials or remote error bodies in this ledger. An unknown actual cost is NULL, not zero.
An interrupted call needs explicit reconciliation; its uncertain outcome must not be guessed.
See the [MCP protocol](../protocols/mcp.md#effect-ledger-foundation-issue-165-part-1) for the
remaining execution boundary.

## World birth tables and provisioning cases

Schema `clockgrove_birth` (`db/schema/05_birth.sql`; the runtime role has `USAGE`) holds world birth.
Worlds, timelines, partitions, streams and events stay in `clockgrove`; the baseline alone leaves every
birth table and `clockgrove.worlds` empty. PostgreSQL CHECK constraints restrict
`worlds.lifecycle_status` to `initializing|provisioning|ready|archived`, `timelines.kind` to
`live|branch` and `timelines.state` to `active|archived`; the installation and case status columns
carry their own CHECK sets, and composite foreign keys reject references across
tenant/world/timeline/partition scopes.

Table families (all carry `tenant_id`, with RLS enabled and forced, policy `tenant_isolation`):

- `pack_artifacts`, `pack_artifact_resources`: the stored immutable pack artifact and its resource bytes.
- `provisioning_cases`: one row per case identity; the only table the runtime role may update.
- `pack_installations`: one installation per case (`installation:<caseId>`).
- `world_birth_states`, `birth_state_sections`, `birth_space_state`, `birth_schedules`,
  `birth_random_streams`: versioned birth state scoped by tenant/world/timeline, and by
  partition/space where partition-relative, plus clock policy and simulation epoch. The versioned
  sections include the optional `boundaryExchanges` (finite balance records) and `surfaces` (a
  world's graded surface state, issue 267) sections.
- `birth_cognitive_seed_refs`: cognitive seeds as `(seed id, sha256)` references into
  `pack_artifact_resources`; their content is not copied.

Case state machine (trigger `guard_case_transition`, SQLSTATE `CG006` on a bad move):
`requested -> seeding | failed`, `seeding -> verified | failed`, `verified -> ready | failed`.
`ready` and `failed` are terminal. Case identity is immutable, `world_id` is immutable once set,
counters only advance (`seeded_commands` by at most one per update), and a case may become `ready`
only when its world is `ready`. Reusing a case identity with a different request raises
`ProvisioningCaseConflictError`; a new case for an already installed `packId`/`version` with a
different `contentHash` raises `PackVersionConflictError` (`PACK_VERSION_CONFLICT`).

Immutability: `UPDATE`, `DELETE` and `TRUNCATE` on the nine tables other than `provisioning_cases`
are rejected by `reject_mutation` triggers with `CG006` ("rows are immutable"), including for the
owner role; the runtime role additionally has only `SELECT` and `INSERT` on them.

Readiness gating: a world is `ready` only after `WorldReady` commits, which happens after the stored
birth rows reconstruct to the pack's `expectedSeedProjectionHash`. Failed attempts record
attempt/failure evidence on the case and leave the world non-ready. `PostgreSqlWorldProvisioningStore`
accepts a test-only fault point (`genesis`, `seed-command-<n>`, `projection-verified`, `ready`, before
or after commit) to interrupt a stage; retrying the same case resumes at the first uncommitted stage.

World-scoped authority reads follow the same rule. The migrator-owned `SECURITY DEFINER` predicate
`clockgrove.world_is_ready(tenant_id, world_id)` (`db/schema/01_tenancy.sql`) is part of the
`scoped_authority_read` policy on `clockgrove.world_memberships`. A committed, unrevoked
membership therefore resolves through `PostgreSqlWorldAuthorizationReader.resolveWorld` only while its
world is `ready`; `initializing`, `provisioning` and `archived` worlds yield no authority. The
predicate is executable by `clockgrove_world_reader` alone, so the reader still holds exactly `SELECT` on
`clockgrove.world_memberships` and no grant on `clockgrove.worlds`. Runtime entry
(`PostgreSqlCanonicalRuntimeStateSource`) filters on `lifecycle_status = 'ready'` and changes no rows when
it refuses. `apps/runtime/test/world-readiness.postgres.test.ts` covers both in `test:db`.

`pnpm run db:verify` checks these tables, their forced RLS and privileges, and that the birth tables
and `clockgrove.worlds` are empty on the empty baseline database.

## Committed timeline clock policy

Clock controls share the existing receipt, authority decision and event transaction. `PauseWorld`,
`ResumeWorld` and `SetClockPolicy` atomically record `ClockPolicyChanged` and the resulting policy;
exact retries read the stored outcome without changing policy again. The canonical policy includes
a monotonic version used to fence trusted autonomous physical commits against superseding changes.
Clock changes leave the physical partition state, kernel revision, schedules and named random state
unchanged. Policy and version reconstruct after runtime-local loss; corrupt policy is a durable
integrity failure.

Clock storage remains tenant scoped under the existing runtime authorization and forced-RLS
boundary. It does not grant public authority or add browser-session credentials to trusted owner
execution. `partition_states.clock_policy` is a nullable canonical node, inheriting the table's
forced tenant RLS and privileges. Missing projections reconstruct
the latest `ClockPolicyChanged` policy, or paused genesis defaults when no clock history exists.
Admission and every command transaction read that latest event under the partition lock through the
partial index `events_clock_policy_idx`, a one-row seek whose size grows with
clock changes only, never with the partition's other events.
The runtime-only `resolve_ready_clock_principal` function resolves the world's system principal for
an exact installed, ready world and active timeline/space scope; it creates no principal or World
grant. Every world has one `tenant_principals` row `system:world:<world_id>` with `system_world_id`
set, inserted by a definer trigger with the world row. The `system:` prefix is reserved: member and
Management principal IDs cannot use it, and the system principal has no identity link or World
membership. The database attack suite checks the column and resolver scope/role boundaries. The
[command protocol](../protocols/runtime-world-commands.md#timeline-clock-controls) defines payload
bounds, initial genesis speed, paused activation and the 86400000-simulation-millisecond initial cap.

## Timeline forks

`clockgrove.fork_manifests` (`db/schema/03_journal.sql`) holds one immutable `private_cognition`
row per forked branch, and `clockgrove.timelines` holds `branch` rows with a parent. The runtime
role inserts a branch only with a parent and an allowing authority decision its own transaction
recorded holding `runtime:world-author`; the manifest's writer policy binds the session principal, that
decision (`decision.xmin`) and the branch row written by the same transaction. A deferred constraint
trigger refuses to commit a branch with a parent and no manifest, a guard keeps a timeline's parent and
a fork's kind fixed, and a trigger refuses a ninth non-archived branch of a world (`CG026`) under a
per-world advisory lock. Branch rows that fixtures insert without a parent are allowed. The
barrier, the manifest and the refusals are in the [timelines protocol](../protocols/timelines.md); the
database attack suite covers the manifest's readers and writers and the branch rules.

## World graph

`clockgrove.graph_nodes`, `clockgrove.graph_edges` and `clockgrove.graph_evidence`
(`db/schema/09_graph.sql`) are written only by a world's system principal. The bounded traversal
`clockgrove.traverse_world_graph` is a SECURITY INVOKER read under the caller's ceiling that refuses a
walk over its node cap (`CG028`) or outside the decided bounds (`CG029`); reads are audited under the
`world-graph` inspector subject. See the [world graph protocol](../protocols/world-graph.md).

## Fixtures and exact commands

`db/fixtures/current-schema.sql` is representative data for the current schema. There are no
fixtures of earlier schemas.

From the repository root:

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm run test:db
pnpm run test:replay
pnpm run db:verify
```

The first command runs real RLS, pooled-connection, role, receipt-immutability, atomic append,
concurrency, retry, failure-injection, decision and denial checks, and the runtime
gateway over PostgreSQL (`apps/runtime/test/runtime.postgres.test.ts`). The replay command verifies
the accepted goldens and deterministic state evidence. The final command creates the schema on an
empty database and checks it, then recreates the database from the baseline, loads the
representative fixture and checks it again: pgvector, required table families, roles, and exact
cosine behavior; then it cleans up. Repository-wide validation remains:

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm check
pnpm test
pnpm run verify:docs
```

## Owned local backup/restore integrity

W0-010 qualification extends the existing disposable cluster with one custom-format pg_dump/
pg_restore roundtrip. Verified 18.6 tools restore into `<database>_restore`, named after the
fixture's database and explicitly created on its server (on the shared test server, a sibling the
server drops with the copy). Cluster-global accepted admin/migrator/runtime roles are verified
before restore; database dumps cannot recreate them. The schema baseline and the committed runtime
journal journey establish source history. Every canonical row is compared exactly, including bytea
command/event bytes, hashes, stable receipts, stream/partition heads and dispatch counts. Schema
ownership, runtime role isolation, forced RLS, pgvector 0.8.7 and extension index policy are checked.
Forced RLS is checked on every `clockgrove` table with a `tenant_id` column, without a fixed table
count.
The source is also compared after the restored-history operation. Dumps stay private below the
owned cluster root and are removed in finally; only comparison hashes/results enter evidence.
Success/failure cleanup drops only the explicitly created destination, then the existing cluster
lifecycle stops and removes its unique resources. Ordinary /tmp and long-TMPDIR probes stay intact.

## Native Workers fixture transport

Only the active fixture returned by `withDisposableDatabase` exposes `withLoopbackTransport`.
In `socket` mode its closure captures that exact freshly owned abstract PostgreSQL socket; it
accepts no discovered host/database target, and the bridge refuses any address but an owned
`\0clockgrove-` abstract one. The native test's temporary loopback TCP bridge binds only
`127.0.0.1` on an allocated port and pipes PostgreSQL wire bytes unchanged, with at most sixteen
connections and 35-second idle limits (longer than the owner's 30-second kernel bound). It
synthesizes no queries, results, credentials or authority. A synthetic local URL password
satisfies Miniflare's Hyperdrive configuration; the underlying disposable Unix socket retains its
existing trust policy. No PostgreSQL TCP listener is enabled. All bridge sockets close before the
server and the owned database shuts down, including callback failure.
In `loopback` mode there is no bridge: `withLoopbackTransport` hands the callback PostgreSQL's own
`127.0.0.1` port, and the native harness puts the run's password in its URLs. PostgreSQL's
`max_connections`, not the bridge's sixteen, then bounds connections, and the bridge-closure
probes in `native.postgres.test.ts` apply to `socket` mode only.
Native recovery compares all world, authentication and Management tables without changing the
existing portable backup/restore receipt format or rebuilding that delivered capability.

Database subprocesses share the owned process-group runner with CI command receipts. Tools have
thirty-second deadlines; each fixture inherits cancellation within a five-minute owner deadline.
Cancellation settles the child and its pipes before fixture cleanup.
An attempted `pg_ctl start` is cleaned up even if its wait failed after the postmaster started.
Cleanup runs outside the cancelled operation with a twelve-second bound. If the owned postmaster
cannot be confirmed stopped, its directory and ownership evidence are retained and the operation
fails; deleting files beneath a potentially live server is refused. CI command execution has a
thirty-minute deadline and thirty seconds for cooperative owner cleanup before forced termination.
Timeouts retain actual exit/signal/error observations and never become passing command evidence.

## Deploying a kernel registry change

A snapshot records the kernel registry hash it was written under, and `requireSnapshotCompatibility`
refuses any other. A change to the registry (a command or event version added or retired, as
`world.weather.set` v2 did in issue 740) therefore makes every existing snapshot and every exported
replay bundle unusable. Snapshots are only a replay shortcut. Replay bundles are re-exported after the
deploy (`exportReplayBundle`).

A runtime under the new registry never loads an old snapshot: replay and verification pass over a
snapshot whose row names another compatibility set (`isSnapshotCompatible`), and do not report it as
a failure. `snapshot_due_partitions` counts only snapshots under the current set and the world's pack
hash, so each partition with only old snapshots is due. Its first snapshot under the current registry
is written on the first run after its head moves past the old snapshot (a snapshot's ID and index
slot derive from its head); a partition with no snapshot is snapshotted at once. Both go through the
runtime's scheduled snapshot sweep (every 5 minutes,
[runtime.md](runtime.md#scheduled-snapshots-and-verification-replay)): four partitions per run, least
recently attempted first, then most behind, each verified by exact replay before its snapshot. The
first verification replay of each partition runs from birth (`replay_events_per_second`, label
`birth`) over its whole journal, instead of the suffix after its latest snapshot.

A snapshot written under the new registry, at the same head as an old one, gets a new artifact: the
artifact ID carries the compatibility hash. `apps/runtime/test/runtime-snapshots.postgres.test.ts`
empties the snapshot index and proves the next cron sweep writes a new snapshot. It then rewrites that
snapshot to another kernel registry hash, as an old-runtime snapshot carries, and proves the next
sweep after a command passes over it (a `birth` replay only, no failure) and writes a new snapshot.

## MCP secret provider prerequisite

Before the baseline is applied (`db/schema/12_mcp.sql` grants to it), an administrator must
provision the isolated role. The disposable database bootstrap does this for tests, and a hosted
deploy's role SQL ([`deployment-grants.sql`](../../scripts/database/deployment-grants.sql)) does it as
the migrator:

```sql
CREATE ROLE clockgrove_mcp_secrets
  NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
```

The local migrator remains `NOCREATEROLE`; on Neon the migrator is the API role that creates the
restricted roles. Do not grant this role to `clockgrove_runtime`, support,
backup, authentication readers or actors. This change creates no provider login, credential or
hosted connection. Future trusted installation composition must explicitly provision a dedicated
connection with this role and no canonical runtime authority. The role accesses sealed envelopes
in its own schema, never plaintext or the credential encryption keyring. Forced RLS checks the
complete installation/owner scope; the provider holds an exclusive PostgreSQL session lock.

Opening a successor provider fences all previous scoped references, including pending OAuth
connections. Reconnect credentials after session loss or restart. Do not use transaction pooling,
transparent reconnect or a per-request adapter. Keep token-free revocation tombstones for the
installation lifetime so a deleted reference can never be reactivated. Retention is recorded in
`db/retention.json`; canonical installation deletion and automated cleanup remain later integration.
