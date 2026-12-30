# Undo in a private world

In a [private world](private-worlds.md) a player may take back their last act
([the words used here](../world-and-play.md)). The world goes back to just before it and goes on from
there on a new line of its history. The journal is never rewritten: what was taken back stays in it,
out of play. A town has no undo. Copies have their own undo history from the cut. Opening one leaves the original’s undo history intact.

The act is a `visitor.commons` command: `{ kind: "undo" }`, `{ kind: "undo-agree", undoId }` or
`{ kind: "undo-decline", undoId }`. Guests send it with
[`play_undo`](mcp/play/play_undo.md#taking-back-an-act).

[word-budget]: # (88)

## Saved points

In a private world, use `shared_commons` or the same `visitor.commons` action with
`kind: "undo-save"`. Each player has one point. Saving again asks first (`replace-saved-point`).
Send `undo-replace` with that `undoId` to replace it, or leave it alone.

`undo-return` goes back to your point. Everyone playing must agree, even friends who did nothing
since. Answer as for undo. The question shows `undo.saved: true`. Returning keeps the point and
the undo history leading up to it. Going further back removes any point you pass.

A save holds the undo window and subsequent changes in PostgreSQL until replaced, passed,
erased with the world or ended by an irreversible change. Saving takes no turn.

[word-budget]: # (138)

## What goes back

The point is the moment before the caller's last act. Everything the world did since goes back with
it: what others did, what characters learned and said, and the time that passed. What a guest
says to a character is one act with the answer to those very words. Coming in and leaving are no acts to take back, but whoever came or left since the point must agree. Whoever left for good is not asked: their stay stays ended, and what the undo restores of them is dropped or nobody's again. Who came since then comes in again with the invitation. A hundred acts are
kept to go back through (decision: twice the fifty a player is promised). Joining, leaving and settling do not count. A seat’s latest edit counts only after settlement.

Undo is recorded as `visitor.commons` with the fact `undone` (`acts`, `players`, `kept`, `engine`), then
`ClockPolicyChanged` with the reason `Undo`: a clock that runs goes on from the restored moment, and one that
[moves with play](time-with-play.md) waits there. An undo takes no time,
and whoever was still busy with an act it took back is free again. What anyone sent since the point and still has
[waiting](runtime-world-commands.md#a-players-time-in-a-running-town) is never done: a look's `acts` lists
it as refused, `taken-back`. What was sent before it still waits. A player who died may take back what killed them. A place that had to slow down stays slow. The
revision and the journal's sequence only grow, so a cursor, a cache or a connected scene that asks for
what is newer stays right. A scene resumed across an undo gets a snapshot.

All of a world's [places](places.md#when-an-act-is-taken-back) go back together, to the same point, in one
transaction. Every act and conversation turn in a private world takes the world's undo lock before any
place's, shared, and an undo takes it alone, so each is done before an undo or after it.
A walk and its arrival are one act, including everything carried. When the answer puts its caller in
another place, `undone.spaceId` names the membership room there and guest play returns its token.

[word-budget]: # (148)

## What undo keeps

A [stance subject](../../packages/kernel/docs/stances.md) marked `"undo": "kept"` stays closed to
the group after a false claim. The reply names it. Replay applies the `undone` fact at the character's restored place
or on arrival if travelling. A true claim can reopen it.

A [game's](../../packages/domain/docs/games.md) points marked `"undo": "kept"` stay with the player
who had them, such as hints counted against them. They are carried in the `undone` fact, so replay
gives them again (in another place the fact travels with its clock change), and the answer names them in `undone.kept` and its text. Points had in a game that
goes back with its start are given when the player starts that game again. The engine keeps what was
spent on models and done outside the world since the point: the fact counts it in
`engine: { modelCalls, sent }`, and the player is told. `sent` counts the effects begun and the
[news](world-news.md) delivered since then.

[word-budget]: # (58)

## With several players

An undo reaches back over others' acts only when each player with an act after the point has agreed.
Until then the answer is `agreement-needed` with `undoId` and `waiting`, the personas still to agree,
and everyone's look shows `undo: { undoId, askedBy, needsYou }`. A yes covers the acts there were when
it was said: whoever acts after must say it again. No timer and no silence counts as a yes. The last
yes takes the acts back. Each player appears once under their persona in the room of the reply
when they have one there. One no ends the question. A player who is away and agreed to `skip`
[news](world-news.md#what-a-world-offers) gets one signal while their yes is missing.

During a [sealed round](../../packages/domain/docs/sealed-rounds.md) every seated player must agree,
even before anyone orders. A seat alone adds no name to `waiting` or `players`. A seated asker stays
anonymous. A yes covers further private edits until settlement. Settling needs fresh consent from
those whose orders it carried out. Private edits never count in `acts`. Undoing an edit clears the
order, even on return to a save. Deadlines stand, so an overdue round ends at once.

[word-budget]: # (87)

## Refusals

| Code | When |
| --- | --- |
| `not-private` | The world is a town. |
| `world-goes-on` | Its time runs on its own and [anyone](private-worlds.md) may enter. |
| `nothing-to-undo` | The caller has no act left to take back. |
| `agreement-needed`, `undo-declined`, `no-such-undo` | See above. |

[word-budget]: # (70)

## Reading what was taken back

`clockgrove.events` is the journal in play; the table under it, `clockgrove.journal_events`, is the
whole record. An act, a replay, a [bundle](../runbooks/journal-replay.md#replay-bundle) and a feed read the first. [Why](living-yard-observation.md) and the
owner's journal page read the second, and mark what was taken back `takenBack: true`.
`clockgrove.taken_back` holds the stretches; undos in a row share one, so reads stay as quick.

[word-budget]: # (63)

## Every store of a world

Each table declares its `kind` and `reason` in `db/undo/<table>.json`.
`apps/runtime/test/undo-stores.postgres.test.ts` checks that every world table has a declaration
and that the tables that go back are exactly those the database restores.

- **Goes back** (`"goes back"`). Each write keeps what the row held for a world that has an undo
  line. An undo puts the first image after the point back.
- **Follows** (`"follows"`). Derived or pending work follows the change. For example, snapshots
  that hold taken-back events are deleted. A place's memory of its state is dropped when the line moves on.
- **Stays** (`"stays"`). The record, including the notes of undo itself, stays. So do things done
  outside the world, people and operators, and the world's birth and its previews.

Rows a taken-back act had added to a record move whole to a store which no role reads directly.
Deleting media erases what derives from it there too, and nothing else. A document's versions lose
only the lines that came of it, followed within the stretch they were set aside in.

A restored table follows its dependencies in `undo_stores()` and gets the three
`undo_` triggers. `NOT clockgrove.taking_back()` stands first in the `WHEN` of every other trigger
on it. All are in `db/schema/30_undo.sql` or beside the table.

[word-budget]: # (467)
