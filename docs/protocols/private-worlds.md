# Private worlds

A person starts a [world](../world-and-play.md#world) of their own from a town's pack, alone or with
friends they invite. It is an ordinary world. Its acts, storage, rules, characters, Talk, media,
`why` and owner's views are the town's code and routes, used with the private world's scope. Only two
things differ: who may enter, and that its clock may rest. `scripts/check-world-kinds.mjs` lists every
place that tells one kind of world from another, with the reason, and fails on one it does not know.

Code: `apps/runtime/src/private-worlds.ts`, `db/schema/28_world_entry.sql`. Birth, how many worlds a
person may keep and when an idle one is deleted: [kept worlds](kept-worlds.md).

## Over HTTP

Each body has `version: 1`, a scope and the fields below. The caller needs `runtime:world-command` in
the scope. For `start`, `enter` and `rule` the scope is the town's; for `invite`, the private world's.

| `POST /v1/runtime/private-worlds/…` | Fields | Answer |
| --- | --- | --- |
| `start` | `key`, `entry?` | `world` (its scope), `as`, `entry`, `invitation` |
| `enter` | `invitation` or `privateWorldId` | `world`, `as`, `entry` |
| `invite` | `kind?` | `kind`, `invitation` |
| `rule` | `worldsPerPerson`, `guestIdleDays?`, `personIdleDays?` | `ok` |

- `entry` says who may enter: `anyone` who is in the town, those `invited` (the default), or `one`
  person, who gets no invitation.
- The same person and `key` get the same world again, with a new invitation.
- An invitation is to `play` or to `watch`. A new one replaces the last of its kind, and only its
  digest is stored. Whoever has its words may enter until it is replaced.
- `rule` is the town owner's. Until it is set, nobody may start a world.

Refusals: 409 `world-start-rule-unset`, `world-limit-reached` or `one-person`; 403 `not-invited`, which
doesn't say why, or `not-yours`.

## Over `/mcp`

Guests use `start_world`, `enter_world`, `invite_to_world` and `shared_leave`
([guest shared play](mcp/guest-shared-play.md)). The first two answer with a token bound to that world,
and every `shared_*` tool then plays there. The binding is only a hint: the world lets in only someone
who has entered it. A pass to another app leads back to the town, and `enter_world` with the `worldId`
goes in again. Signed-in callers have `world_start`, `world_enter` and `world_invite`, which take
the HTTP fields.

## Who is there

Entering copies the person's own memberships of the town, so nobody gains a right by it. The town's
owners are let in at the start, with the views they have in the town. A person may enter at any time,
and [leave](visitor-anchors.md#leaving) at any time.

A watcher stands at the pack's entry place and perceives what anyone standing there would. They can
do no act, are not seen, and take no player's place. An invitation to play makes them a player.

How many may play is the pack's [`maximumPlayers`](../../packages/world-pack-sdk/docs/visitors.md), the
same in any of its worlds.

## Its clock

A new world takes the town's clock speed, and runs if the town's does. When nobody has entered or
acted for an hour its alarm rests. Entering, looking, connecting to the scene or acting wakes it,
and it catches up as any world does after a gap: with the events and state it would have had if someone
had been there. Until then `world_catching_up` answers an act. A town never rests.

## The operator's limits

These are set for the town and hold in every world started from it:

- [Budgets](usage.md#budgets), the admission hook and the shared referee's allowance are spent
  together by the town and its private worlds. They cannot be set on a private world.
- A town that is [paused or restricted](usage.md#world-modes) is so in its private worlds. One of them
  may also be paused alone.
- Moderation terms are copied when a world starts and whenever the town's change.
