# Caves

[Bellwater](../../../examples/world-packs/bellwater/README.md) uses private living play.
The cave engine fixture declares `game.cave` and is played on the same routes as any private game. Each game is its own copy of the cave. A cave
whose `game.visitors.maximum` is more than one is played together with the [invitations](../../world-and-play.md#invitation), routes
and `/mcp` tools of [Play together](play-together.md). The fixture declares two. The hermit and the
tinker act by the pack's fixed choices unless the installation allows live choices.

A cave's answer carries [`light`](answers.md) like any other: `daylight` in a room not marked dark,
`lantern` in a dark room while the player holds the lit lantern, otherwise `dark`. Send
`extinguish` with the held lantern as its `target` to put it out (another target is refused
`unusable`, one not carried `not-held`). It is offered wherever `light` is. The lantern burns
only for the visitor who holds it. `pour`, and `hold` with a `targetId`, work as in
[any game](../../../packages/simulator/docs/private-game.md#elements-in-caves-and-expeditions), and
`restore` at home puts back a thing that burned to ash.

With live choices (a local world given a gateway key and `--spend-cap`), each character choice
an action meets is asked of the model before the turn is stored, within the spending cap. The
model is given the name of the visitor who acted (their own, else `Visitor N` as `people` shows
them, never a guest id) and only what that character perceived: each accepted act of a visitor
in its own place, seen where the place is lit, otherwise heard from "Someone". A
refused, failed or invalid answer falls back to the fixed choice. The turn's journal entry records
every choice, so resume and replay never call a model. An answer adds `explanations`, one line
per choice and routine behind the turn, live or fixed, such as
`bellwater.tinker (Model choice): Leave everything in place.` or, with models off,
`bellwater.hermit (Models off, using the fallback): …`. That is the operator's view, which an
inspecting owner keeps; a player's lines name characters and say only what they perceived. Send `GET /why?decisions=N` for the
`{explanations}` of the action at journal position `N` (a perception's `cause`); an action with
nothing to explain answers 404 `unknown-event`. A retried `actionId` the game already stored, or
one still being chosen, answers 409 `duplicate-action` before any character is asked. When another turn is stored while
a character chooses, the action is refused with `board-changed` and nothing changes. A
character's speech and acts are perceived by every visitor in its place.

[word-budget]: # (401)
