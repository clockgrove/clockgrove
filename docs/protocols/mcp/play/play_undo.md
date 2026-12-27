# play_undo

[Guest play](../guest-play.md) · Pass the player’s `token`.

`play_undo {undoId?, answer?, key?}`

[takes back](#taking-back-an-act) the player's last act while `may.undo` is true, or answers another's question.

## Taking back an act

In a [private world](../../private-worlds.md), `play_undo` takes back the player's last act: the world goes
[back to just before it](../../undo.md), for everyone in it. It is refused in a town, and where time runs on its own and
anyone may enter. `may.undo` is about this player's own acts at this moment. While it is false they have nothing
to take back, so offer no undo. While it is true `play_undo` takes the act back or asks the others about it.

If others have acted since, the outcome is refused as `agreement-needed`, with `undoId` and `waiting`, the
personas still to agree, though not one who only gave orders in secret. Every look then shows
`undo: {undoId, askedBy, needsYou}`, without `askedBy` when the act was orders given in secret. Ask each
player who `needsYou`, and pass their word as `play_undo {undoId, answer}`, `agree` or `decline`. The last yes
takes the act back; one no ends the question.
A player answers whether or not their own `may.undo` is true.
If the undo puts the caller in another place, use the returned `token` for the next act there.
The player is already there, with what they carried.
