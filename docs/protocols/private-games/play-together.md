# Play together

A pack's `game.visitors.maximum` (default 1, at most 8; an expedition holds one) lets
several visitors share one game, a cave's included. A start may send `{"name": "Ada"}`: how other
visitors see you. A refused name answers 400 `name-invalid` or `name-taken` with the simulator's
`reason`, and a name in an expedition 409 `single-visitor`.

Where the pack declares `"harm": true`, a start, join or copy must also send
`"agree": ["harm"]`; without it the answer is 400 `harm-not-agreed`, before any game is read.
`agree` holds nothing but `"harm"`. The journal's `started` and `joined` entries keep `agreed`.
The client's `start`, `join` and `copy` take `{agree}`.

- `POST /v1/private-games/{gameId}/invitations` with `{}` answers `{invitation, expiresAt}`
  (ISO time, 24 hours on). Only the visitor who leads the game may invite: another member gets 403 `not-starter`
  and anyone else 404 `unknown-game` with a reason. A full, won or one-visitor game answers 409 `game-full`,
  `game-finished` or `single-visitor`. Outstanding invitations never exceed the open seats; a
  new one past that withdraws the oldest. The invitation is a secret, stored only as a digest.
- `POST /v1/private-games/{gameId}/invitations/withdraw` with `{"invitation"}` answers
  `{"withdrawn": true}`, or 404 `unknown-invitation` for one not waiting to be used. Only the
  leading visitor may withdraw.
- `POST /v1/private-games/join` with `{"invitation", "name"?}` authenticates as a start does
  (no credential returns a guest token) and answers what a start answers, for the joiner at
  the entry. An [invitation](../../world-and-play.md#invitation) works once. A used, withdrawn, expired or unknown invitation, or a
  game with no room left, answers the same 403
  `{"error":"invitation-refused","reason":"This invitation can't be used."}`. A game already
  won or out of turns answers 409 `game-finished`, as its invitations do. A member of the
  game answers 409 `already-member`, which keeps the game alive, and the invitation stays usable.

Every refusal is `{error, reason}`. Any member's request keeps the game alive, and the game
counts once toward the world's 1,024. Each member plays and reads as their own visitor: the
answer, look, journal, recap, why and perceptions hold only their own entries, at their own
positions, with their own refusals and assists. Once someone joined, the perceptions feed also
holds `{kind: "heard" | "won", text}`; undo, start-over and restart answer the current answer
with refusal `shared-game`, recording nothing; and the owner's copy answers 409 `shared-game`.
A referee ruling still applies when the game moved meanwhile if the caller's menu is unchanged.
`POST /{gameId}/act?contested=1` acts only when every id it names was in the caller's own view
after any turn since they joined, whoever took it, and another member's turn since the caller's last made the action
impossible, so its refusal names that change; otherwise it answers 422
`unknown-id` and records nothing. Event cursors count the caller's own journal.

An answer's `people` lists the other visitors in your place as `{id, name, kind: "visitor"}`.
The id is a handle for this game, never their guest id. `say` is heard word for word by
everyone in the place. `whisper` with `personId` and `text` reaches only that visitor in the
same place. Their entry is marked `private: true`, and others there perceive that a whisper
happened. `give` with `characterId` set to a visitor's handle offers them a carried thing, as an
ask that waits for their yes ([together](together.md)). The giver keeps it until they `accept`
with `help: "give"` and its `objectId`. Then the pack's `give` rule and their body decide it again.
A thing that cannot be given is refused when it is offered, and so is one borne with another or
held for one (`busy`). A thing taken that they never found is theirs to know and set down. Not
waiting for a yes: set it down and
the other can pick it up. The perceptions feed also holds `arrived`, `left`, `act`,
`speech` and `light` entries for what the visitor could see or hear in their place. Acts
appear only when the place is lit.

[word-budget]: # (643)

## Leaving and removal

The visitor who leads the game is its earliest present member: the starter, and once the
starter leaves, whoever joined first among those still in it. Only they invite, withdraw and
remove.

- `POST /v1/private-games/{gameId}/leave` with `{}` answers `{"left": true}`. It takes no turn.
  What the visitor held lies where they stood, their finds and remembered passages go with them,
  their seat frees for a new invitation and the game goes on. The only visitor present gets 409
  `last-visitor`: the game needs someone in it, so a game for one never offers leaving.
- `POST /v1/private-games/{gameId}/remove` with `{"personId"}`, another visitor's handle from
  `people`, answers `{"removed": true}` and works as that visitor's leaving. Another member gets
  403 `not-starter`; the caller's own handle or one naming nobody in the game 404 `unknown-visitor`.

The journal records `{kind: "left", guestId, by?}`, `by` naming the remover. A visitor who left
or was removed is no longer a member: their token reaches the game as a stranger's does (404
`unknown-game` for play, 403 for reads), and their guest id never joins it again. Undo and start
over stay refused after others leave.

[word-budget]: # (190)

## Calling things back

At the world's entry place, `act` with `{"kind": "recall", "objectId"}` calls back a thing
another present visitor holds, named by its pack id or its name. It takes a turn and returns
the thing to where the game first had it, with whatever it holds. The holder's feed gets
`{kind: "recalled", text}` ("The Hammer left you: Ada called it back.") and the journal
`{kind: "recalled", cause, text}`. Anywhere else the refusal is `not-at-entry`; a thing no other
visitor holds is `not-held`, and one that cannot go back now `unavailable`, as is one borne
together or held for another ([together](together.md)). A game nobody joined
refuses recall `policy-denied`.

[word-budget]: # (110)
