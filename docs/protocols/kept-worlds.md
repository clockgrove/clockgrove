# Kept worlds

A kept world is an ordinary world, in the town's own tenant and tables, that one person keeps. Many
are born from one stored pack version, and each is deleted once nobody has played it for long enough.
Code: `packages/application/src/world-start.ts`, `packages/persistence/src/postgres-kept-worlds.ts`,
`db/schema/27_kept_worlds.sql` and `db/schema/48_private_birth.sql`. Who starts one, and who may enter: [private worlds](private-worlds.md).

## Birth

`preparePackBirth` takes a seeded pack once. `startWorld` then bears a world in one transaction, for a
case ID the caller names. Without an opening it has the first state and events `provisionWorld`
gives that pack. Each world has IDs of its own, derived from the tenant and case (`renameBirth`).
The replacement set includes genesis IDs and generated schedule IDs still present at arrival.
The same case answers with the same world. Another person or pack is refused.

A prepared pack takes one statement, `clockgrove.start_private_world`, regardless of
place count. It admits the keeper, records WorldReady and hands each place its state
and pending schedules. An opening adds rule and perception cursors and projects
the recorded drafts in actor order within that statement.

Only a missing shared birth requests another call with the pack's resources, birth
state and graph. The first call rolls back provisional admission. The second stores
the pack and world atomically. Later births check only identity columns.
A store caller supplying a deal callback takes one additional statement to read
the town cursor under lock. The runtime holds the lock across the callback using
a PostgreSQL portal and advances the cursor with the birth. Ordinary private
starts sample independent streams as described below.
`node scripts/measure-births.mjs [births] [pack]` measures time and bytes.

For a pack declaring an opening run, install the checked directory with its private
`opening-run.json`. Changing the seed requires a new build. Installation verifies the
record against the seeded bundle and retains its canonical text in the immutable pack
artifact alongside the declarations. The town still seeds at genesis. The town birth reader loads this history for private starts.
The world system principal also reads it for cognitive rebuild. The authoring catalog excludes it.

For a private start, verify the stored seed projection first. With an opening, use its
final physical state, remaining schedule queue and draw counts. A private start
from a town independently samples and records its random streams for live play and replay, unless
the visitor policy sets `fixedPrivateSeed` for tests. Then it uses the shared
streams at genesis or arrival. Birth events and the initial graph describe
arrival time. The pack clock keeps its original epoch. Only generated identities are
renamed. Scripted cognition still comes from the original seed resources. The opening's
events stay in the shared record, outside the visitor's partition journal.

Two things are not made at birth:

- **The stored birth state**, for replay and rebuilds. `readBirth` makes it from the shared one and
  the world's `birth_key`, each list in the order an ordinary birth's rows are read. A change to
  `renameBirth` or to that shape needs an upgrade of stored worlds.
- **The world graph.** The first read that finds no node, or the first act that moves someone, writes
  the birth graph (`clockgrove.ensure_world_graph`). A new reader of `graph_nodes` or `graph_edges`
  must go through `askingForGraph` or `ensureWorldGraph`; a function that may not write reads
  `clockgrove.pending_birth_graph`, as `space_placements` does.

## The operator's rule

An owner of a town world, never of a kept one, sets the tenant's rule with
`PostgreSqlKeptWorldStore.configure`: how many worlds one person may keep, and after how many idle
days a guest's world (default 14) and anyone else's (default 365) expires. With no rule, nobody may
start one. `WorldStartRefusedError` says which it was: `WORLD_LIMIT_REACHED` or
`WORLD_START_RULE_UNSET`.

At the limit the refusal lists the caller's kept world IDs and suggests giving one up.
[Giving up or restarting](private-worlds.md#starting-again-or-giving-up) archives the old
world and frees its place. Restart commits this change and the replacement birth together.
The sweep takes surrendered worlds regardless of recent play or waits. Moderation and
sanction holds still apply.

## Expiry

The Worker's five-minute cron calls `clockgrove.expire_idle_worlds`, 20 worlds a pass. A world is idle
since its last player read, invitation, pass, entry, `markPlayed` or allowed act by anyone but the world
itself. Oversight, opening or playing a branch and withdrawing deleted media do not count. These stay:

- a world with an ordered turn or a [sealed round](../../packages/domain/docs/sealed-rounds.md) open on a
  live timeline (the sweep renews its idle interval), or a world marked as waiting on a player, however old;
- a world with a moderation case or a sanction, until moderation retention removes that record.

One transaction decides that a world is idle and deletes it, so it is playable until it is gone. Its
objects in the bucket are listed in `clockgrove_birth.expired_objects`. The same cron step then takes up to
100 off that list (`deleteExpiredObjects`) and deletes each that no artifact names any more. Worlds
may store the same public bytes under one key, so that deletion holds the key's lock until the object
is gone. A new reference to the key waits for it, and its writer then uploads the bytes again.

Expiry deletes every row of the world in one statement, `clockgrove.delete_kept_worlds`. A new table
with `tenant_id` and `world_id` or `timeline_id`, or with a required foreign key to such a table,
needs a line there; `pnpm run db:verify` names a missing one. The guards on append-only tables let only that deletion by
(`clockgrove.expiring_worlds`). The pack's shared rows stay. PostgreSQL reuses the freed space; the
files shrink when it is vacuumed.

Each hosted games store registers its definition digest against the kept world's digest in
`clockgrove_birth.expired_play` when issuing a pass or claiming a key. Deletion queues those
destinations, including superseded definitions. Local play uses one store. After bucket cleanup,
the Worker removes keyed answers and unused passes in batches of 20 destinations. A failed
call rolls back the dequeue so the next sweep can repeat it.

Expiry and surrender queue the world's player files for [deletion](player-media.md#deleting-it). The world retries even after the world record is gone.

Deletion also removes private guests' town admission and identity after their last world. An
account link, another world or participation in shared play keeps the identity. Before the
timelines disappear, PostgreSQL queues their original and replacement owners. The Worker takes
20 destinations per sweep, matching the play batch, and removes alarms and storage. A failed
call leaves the batch for the next sweep.

For a stopped local save, run `clockgrove world clear-private --pack DIR` with the same seed and
scenario options as `world dev`. It prints the save and private world count, removes those worlds
and invalidates their guest tokens and passes. The shared world and pack remain. The command
takes the same exclusive lock as play. The Worker resumes queued cleanup when next started.
