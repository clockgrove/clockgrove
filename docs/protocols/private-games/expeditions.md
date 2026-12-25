# Expeditions

A pack declaring `game.expedition` is played on the same routes too. `move` goes through an exit,
`pickup` takes the light or the treasure, `light` and `extinguish` tend the carried light,
named as their `target` (another target is refused `unusable`), `refill` with the light as `target`
and the source's place name as `from` fills it there (offered among `actions` at the source; `use`
does not refill), and `wait` spends a [turn](../../world-and-play.md#words-with-no-special-meaning), as `pour` and `hold` with a `targetId` do. Every expedition answer carries `lightLeft`: the
light's `id` and `name`, the `left` and the `capacity`. When the light falls to a third of its
capacity, rounded up, `sounds` say so once ("The lantern is burning low: 2 of 6 left."), and on the
turn it burns its last, "The lantern goes out." Taking the treasure while the light is out is
refused `too-dark`.
An action that would kill the player is refused `confirm` with the warning as its reason and
takes no turn. Sending the same action again confirms it; any other action cancels the warning
first, a refused one (a referee action answered `referee-off` included) or undo too, and the
journal keeps that cancellation for resume and replay. Only accepted actions count as active turns, up to the
simulator's limit; dropped things show in `look.entities` where they lie. Answers carry the hazard's warnings in `sounds`; `score` is 1 once the treasure is home.

[word-budget]: # (234)
