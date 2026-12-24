# Kept worlds

A kept world is an ordinary world, in the town's own tenant and tables, that one person keeps. Many
are born from one stored pack version, and each is deleted once nobody has played it for long enough.
Code: `packages/application/src/world-start.ts`, `packages/persistence/src/postgres-kept-worlds.ts`,
`db/schema/27_kept_worlds.sql`.

## Birth

`preparePackBirth` takes a seeded pack once. `startWorld` then bears a world in one transaction, for a
case ID the caller names. It has the first state and events `provisionWorld` gives that pack, under
IDs of its own, which derive from the tenant and the case (`renameBirth`). The same case answers with
the same world; with another person or pack it is refused.

A birth takes 13 round trips whatever the pack's size (10 when the pack has no private cognition).
The first birth of a pack version takes two more, to store the pack's resources, birth state and
birth graph (`clockgrove_birth.pack_births`). Every world of that version shares them.
`node scripts/measure-births.mjs [births] [pack]` measures time and bytes.

Two things are not made at birth:

- **The stored birth state**, for replay and rebuilds. `readBirth` makes it from the shared one and
  the world's `birth_key`. A change to `renameBirth` or to that shape needs an upgrade of stored worlds.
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

## Expiry

The Worker's five-minute cron calls `clockgrove.expire_idle_worlds`, 20 worlds a pass. A world is idle
since its last `markPlayed` or the last allowed act by anyone but the world itself. These stay:

- a world marked as waiting on a player, however old;
- a world with a moderation case or a sanction, until moderation retention removes that record;
- a world with objects in the bucket, until the erasing sweep has deleted them. Expiry marks them
  erased first, except one that another world also stores.

Expiry deletes every row of the world in one statement, `clockgrove.delete_kept_worlds`. A new table
with `tenant_id` and `world_id` or `timeline_id`, or with a required foreign key to such a table,
needs a line there; `pnpm run db:verify` names a missing one. The guards on append-only tables let only that deletion by
(`clockgrove.expiring_worlds`). The pack's shared rows stay. PostgreSQL reuses the freed space; the
files shrink when it is vacuumed.
