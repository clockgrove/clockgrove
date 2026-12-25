# Play requests

Append the following paths to `/v1/private-games/{gameId}`. Responses are JSON. Of these play requests, send the JSON body shown below or an empty object for other POSTs.

| Request | Result |
| --- | --- |
| GET on the game itself | Current answer |
| GET /score | `score` and optional `maximumScore` and `rank` |
| GET /why-score | `{points}` with active awards and hint costs, each giving its cause position and event kind |
| GET /journal | `{journal, refusals}` with turn-zero start and superseded history |
| GET /recap | `{journal}` in the player's view |
| POST /assists | Send `{enabled: boolean}`. Returns `{assists: boolean}` |
| GET /way-back?place=NAME | Shortest `path` of `{exit, place}` steps to a visited room by name |
| GET /actions | `actions` accepted here now using perceived exits, items and inventory |
| GET /look | `{answer, place, exits, things, actions}`: the current answer, the place and the answer's exits as `{id, name, description}`, things in reach as `{id, name, description, carried}` including those found in the dark, and accepted actions. Not an assist |
| GET /hint | `{hint}` with a `move` action for the first visible exit, or `null` after a win or if no exit is visible |
| POST /hint | Send `{}` to request a pack hint. Returns `{hint: {level, text, cost}}` or `{refusal: {code, reason}}`. SDK: `PrivateGameClient.hint(gameId, token)` |
| GET /why | `{refusal}` with the last refusal's code and reason, or null |
| GET /why?event=N | `{event, cause?}` with the selected journal entry and its cause where recorded |
| GET /why?chain=ID | `{gameId, guestId, thing, steps}`: the [chain of causes](../../../packages/simulator/docs/breakage.md#the-record-and-the-chain) behind a thing the answer shows, or one the player saw change, each step in words only if they perceived it, else `{kind: "missed"}`; any other thing is 404 `unknown-thing`. SDK: `whyChain(gameId, token, thing)`, drawn with `whyPanels` or [as a strip](../../../apps/media-desk/docs/media-desk.md#why-strips) |
| GET /why?left=ID | who left a photo, recording or film ([media](media.md)) |
| GET /why?refusal=N | `{refusal}` for a past refusal, even after play continues |
| GET /history?thing=ID | `{changes, shows?}`: `thingHistory` of the thing's pack id (every change without `thing`) as the player may know it, each change's `cause` a position in their own journal. A part that fell is a `collapse` change with `after` (the change before it), `on` (the part it came to rest on, absent for the ground) and `place`, in the order they fell ([structures](../../../packages/simulator/docs/structures.md)). SDK: `thingHistory(gameId, token, thing?)` |
| POST /act | Answer after one [action](actions.md). For a pack's [test of skill](../../../packages/simulator/docs/private-game.md#tests-of-skill), the player's app sends `{"kind": "try", "result", "action"}` with `result` `good`, `fair` or `poor` and a `move`, `pickup`, `drop`, `put`, `use`, `listen`, `touch`, `light` or `extinguish` action; the answer adds `skill: {test, result, source, happens, words}`, and the journal's action entry `skill: {test, result, source}` |
| POST /undo | Answer after undoing the last active [turn](../../world-and-play.md#words-with-no-special-meaning), including points and win |
| POST /start-over or POST /restart | Answer at turn zero under the same game id, retaining history |

Positions in `journal` and `refusals` each start at one. An invalid selector returns 400
`invalid-query`, a missing position 404 `unknown-event`. The start, actions and controls
record the resulting room's visible name in `place` when available.

The owner's other reads also show internal space IDs, exit destinations, damage event IDs where
present, point IDs and detailed score facts. Owner refusal explanations include `rule`.

A game credential does not grant world inspection. The engine refuses player ledger reads
with 403 `authorization_refused`, including the world journal, causal chain, world why,
run search and receipts (including model calls and stored prompts), context, decision
cognition and usage costs. Private game reads and refused player ledger reads leave a
`read_audit` record in the world's private SQLite database with the viewer digest,
game ID when applicable, operation and decision.

[word-budget]: # (649)
