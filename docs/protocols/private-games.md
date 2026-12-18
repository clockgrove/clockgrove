# Private games over HTTP

The local world serves [private games](../../packages/simulator/docs/private-game.md) from its
visitor pack at `/v1/private-games`. Each game begins at genesis. No action changes the shared world.

Run `pnpm dev:world --pack <directory>` with a pack that declares a visitor policy.
The service uses its first visitor policy and starts from the seeded pack. Add an optional
`game.json` beside `manifest.json` with the same points and winning condition as the
simulator's winnability command. Without it, play is open-ended. Packs without a visitor
policy serve only the existing shared routes.

## Start and resume

Send `POST /v1/private-games` with no body. The response contains `answer`, `identity`
(with `issuer` and `subject`) and a guest bearer `token`. Save both `answer.gameId` and the
token. The world's dedicated guest issuer signs it for 365 days so a local campaign can span
sessions. Treat it as a secret. It grants no shared-world membership.

Alternatively, start with `Authorization: Bearer <token>` from a trusted personal issuer.
You play as that visitor and receive no new token. For every subsequent request, use the
bearer header with a current token for the same issuer and subject. The opaque `guestId`
identifies that pair in play. Missing or invalid credentials return HTTP 401. Reading an unknown
game or another player's game returns 403 `authorization_refused`. Play commands on either return
404 `unknown-game`. The local world owner can inspect any game. Only its player can change it.

A guest game expires after 14 days of inactivity and a game started with another trusted
personal issuer expires after 365 days. Each authenticated read or action by the player
restarts that interval, including a refused action. At the next authenticated private-game
access in that world, the server deletes expired games and their journals before serving
the request. Inspection by another viewer does not extend the lifetime. Expired games
receive the same responses as unknown games.

## Copy a recorded game

With the world owner's bearer token, send `POST /v1/private-games/{gameId}/copy` with
only `{"position":1}` in the JSON body, replacing `1` with the desired journal position.
The response has the same `answer`, `identity` and `token` as a guest start, with a fresh
game ID and guest identity. Use the returned token and `answer.gameId` to play the copy.
It counts as one game and expires after 14 days of guest inactivity. Copying records an
inspection without extending the original's lifetime or changing its journal or snapshot.

Position 1 selects `started`. Replay includes actions and controls through the selected
position. A turn is indivisible. Selecting an action or any hearing or point it caused
includes all consequences of that action. Refusals have no journal position, so the
copy starts with an empty refusal history.

A nonowner or an unavailable game yields 403 `authorization_refused`. An integer outside
the journal yields 404 `unknown-event`. A malformed body yields 400 `invalid-body`.
The usual authentication, body size and game capacity limits apply.

## Play

Append the following paths to `/v1/private-games/{gameId}`. Responses are JSON. Of these requests, only
`POST /act` takes a body. A game answer contains `gameId`, `guestId`, `turn`, `score`,
`outcome` (`playing` or `won`), `look` and `inventory`. It may include `sounds`, `changes`,
`found` and `refusal`.

| Request | Result |
| --- | --- |
| GET on the game itself | Current answer |
| GET /score | `{score}` |
| GET /why-score | `{points}` with active awards, each giving its cause position and event kind |
| GET /journal | `{journal, refusals}` with turn-zero start and superseded history |
| GET /recap | `{journal}` in the player's view |
| GET /hint | `{hint}` with a `move` action for the first visible exit, or `null` after a win or if no exit is visible |
| GET /why | `{refusal}` with the last refusal's code and reason, or null |
| GET /why?event=N | `{event, cause?}` with the selected journal entry and its cause where recorded |
| GET /why?refusal=N | `{refusal}` for a past refusal, even after play continues |
| POST /act | Answer after one action |
| POST /undo | Answer after undoing the last active turn, including points and win |
| POST /start-over or POST /restart | Answer at turn zero under the same game id, retaining history |

Positions in `journal` and `refusals` each start at one. An invalid selector returns 400
`invalid-query`, a missing position 404 `unknown-event`. The start, actions and controls
record the resulting room's visible name in `place` when available. The current answer
gives the player's inventory. Action entries show the submitted action with a normalized
kind. Hearing entries contain the change, text and cause. The host keeps raw sensory facts,
resolved targets and world state private. Reads never advance play. A control or an accepted
action clears the last refusal. Undo cannot cross a reset.

A player's look lists exits by name. The player sees public handles for perceived entities,
and can follow a score's `cause` with `/why?event=N` to see the action that earned it.
In a copy, the guest's reads, including `/why`, reflect only what the player perceived
during replay and subsequent play. Even for the owner, `/recap` and `/hint` use only
the player's view. A hint suggests an exit without consulting a solution.

The owner's other reads also show internal space IDs, exit destinations, damage event IDs where
present, point IDs and detailed score facts. Owner refusal explanations include `rule`.

A game credential does not grant world inspection. The engine refuses player ledger reads
with 403 `authorization_refused`, including the world journal, causal chain, world why,
run search and receipts (including model calls and stored prompts), context, decision
cognition and usage costs. Private game reads and refused player ledger reads leave a
`read_audit` record in the world's private SQLite database with the viewer digest,
game ID when applicable, operation and decision.

Send an action as one JSON object, for example `{"kind":"move","exit":"north"}`.
Use public handles for objects. All operands are strings.

| kind | Other fields |
| --- | --- |
| move | exit |
| take (alias pickup), drop | objectId |
| put | objectId, containerId |
| use | toolId, targetId, use (strike, pry, open or consume) |
| light, put-out (alias extinguish) | target |
| listen, touch | none |

An accepted action advances exactly one turn. A legal request the game refuses still returns
HTTP 200 with `refusal.code` and a sentence in `refusal.reason`. It appends to the refusal list without changing the turn
or the journal. The complete set of codes is as follows.

| Rule family | Codes |
| --- | --- |
| Progress | `won`, `turn-limit` |
| Travel | `not-joined`, `unknown-space`, `no-exit`, `too-dark`, `entry-denied` |
| Discovery | `unknown-target`, `group`, `not-light` |
| Mobility and policy | `policy-denied`, `unavailable`, `anchored`, `space-only`, `invalid-crossing`, `wrong-placement`, `not-held`, `inaccessible`, `full` |
| Tool use | `unknown-use`, `same-object`, `tool-unreachable`, `target-unreachable`, `tool-unsupported`, `target-unsupported`, `missing-physics`, `unusable`, `already-opened` |

## Storage and limits

Malformed bodies return 400 and bodies over 8 KiB return 413. The simulator allows 256
active turns. Local storage allows 1,024 games per world. Starting or copying a game at
capacity returns 409 `world-full`. A competing update may return 409 `game-changed`.
Read the game again before deciding what to do next.

The server keeps the complete journal from turn 0 until the game expires or the operator retires
the world's private games. A single turn can award many points, so the server imposes
no event count limit that could prevent undo, start over or restart. Refusal history
expires with the game. Read audits accumulate until the operator removes the private
directory. Disk usage and replay time grow with the number of actions, awards and controls.

Each world has a directory under `$XDG_STATE_HOME/clockgrove/private-games`
(default `~/.local/state/clockgrove/private-games`). The directory name hashes the
resolved pack path, content hash, seed option and game rules. Restart with the same
pack, rules and seed to resume. The shared world's temporary database is independent.

Keep the world's private `games.sqlite` directory secure. It contains the guest signing key
and the journals used to resume play after the server stops. To retire all games and their
credentials together, stop the server and remove that world's private directory.
