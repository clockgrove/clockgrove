# Individual starts

A game with [starts](../../world-pack-sdk/docs/game-starts.md) assigns one on
`game-start` or invited `game-join`. For choice, send `startId` from the
`startIds` in `play_games` or `shared_games` under `mayStart` or `invitations`. Otherwise omit it.
Once play begins only the reserved list applies. A refusal returns
`start-unavailable` with the reason and leaves the invitation and stream intact.

Your entry in `playing` shows your `start`. Only the admitted player may use
or teach its know-how while playing. Teaching gives the learner ordinary
persona knowledge. Beliefs and the private role stay with the game. The role
counts for `player-holds-piece`. Visible inventory travels with the persona.
A missing, held or depleted allocation refuses admission.

The admission records only physical placement for rule replay. The private
`visitor.holding` fact records the assignment for recovery. Spent starts stay with the open game even after a seat is vacated.

[word-budget]: # (160)
