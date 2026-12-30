# play_undo

[Guest play](../guest-play.md) · Pass the player’s `token`.

`play_undo {point?, undoId?, answer?, key?}`

[takes back](#taking-back-an-act) the player's last act while `may.undo` is true, or answers another's question.

## Saved points

In a private world pass `point: "save"` to save where you are. If asked to replace your
[saved point](../../undo.md#saved-points), pass `answer: "replace"` with the returned `undoId`
only if you agree. Pass `point: "return"` to go back. Everyone must agree, including friends who
have stood still. Their look shows `undo.saved` and they answer as below.

## Taking back an act

In a [private world](../../private-worlds.md), `play_undo` takes back the player's last act: the world goes
[back to just before it](../../undo.md), for everyone in it. It is refused in a shared world, and where time runs on its own and
anyone may enter. Offer undo only when `may.undo` is true. Then `play_undo` takes the act back or asks
the others about it. Between places, `may.undo` is false.

If others have acted since or hold seats in a sealed round, the outcome is refused as `agreement-needed`, with `undoId` and `waiting`, the
personas still to agree, though not one who only gave orders in secret. Every look then shows
`undo: {undoId, askedBy, needsYou}`, without `askedBy` for sealed orders or a seated asker. Ask each
player who `needsYou`, and pass their word as `play_undo {undoId, answer}`, `agree` or `decline`. The last yes
takes the act back; one no ends the question.
A player answers whether or not their own `may.undo` is true.
If the undo puts the caller in another place, use the returned `token` for the next act there.
The player is already there, with what they carried.
