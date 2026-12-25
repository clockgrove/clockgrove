# Perceptions

After each accepted action the journal holds one `perception` entry, `{kind, cause, perception}`,
for each thing the [player](../../world-and-play.md#player) noticed in their room: a character's speech (`speech`), act (`act`),
the tinker's arrival or departure (`arrived`, `left`) and the player's own `say`, from a speaker named
`you`. `cause` is the position of the action. In a game whose author turned fire on, a fire's light, smoke
or sound reaching the player as it begins, or as they come to one already burning, is `{kind: "fire", sense, text}`, `sense` being `sight`,
`smell` or `hearing` ([fire, water, heat and cold](../../../packages/simulator/docs/private-game.md#fire-water-heat-and-cold)).

Send `GET /perceptions?after=N&waitMs=M` to follow them. It answers
`{perceptions: [{position, cause, perception}]}` for each perception entry after position `N`
(default 0), in journal order. When there is none and `M` (0 to 30000, default 0) is positive,
the wait ends at the next perception or after `M` milliseconds (then `[]`). A turn with nothing
for the player, such as a refusal, wakes the wait, which reads again and waits on to the same
deadline, fixed when the request arrived. Each read after a wake checks the credential and the owner's inspection grant anew and
records its own read call. Any other parameter returns 400 `invalid-query`.

An inspecting owner without conversation access reads the player's own words as `redacted`: the
text of a `say` perception and action, a `talk` topic and a `referee` action's description
(a refused one's journaled cancellation kept), in this feed, the journal, the recap,
event explanations and a copy of the game, as on the calls route.

[word-budget]: # (258)
