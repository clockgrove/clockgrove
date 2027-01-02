# play_act

[Guest play](../guest-play.md) · Pass the player’s `token`.

`play_act {words, toolId?, targetId?, confirm?}` or `{action}`, with `key?`, `ticket?`, `turnMedia?` and `presents?`

Send the player's own [words](../../visitor-anchors.md) or one action as data. Named operands restrict strikes to that tool, target or pair and exclude discoveries. If others change what the player can do while the words are judged, they are judged again, up to three times. For a single blow, confirm with the same words and its `confirm`. For a single warning naming an act in `ruling`, confirm that act.

When an act commits a world command, `outcome.changeNumber` identifies that command’s receipt as a decimal string. Compare it for equality only. Repeating the key returns the same number. For talk it identifies the player’s line, before the resident answers. The separate `outcome.revision` gives the partition revision as a decimal string, which can repeat when speech leaves physical state unchanged. The accompanying look may already reflect later changes.

Words [held for personal details](../../personal-details.md) are sent again with the refusal's `confirmation` or `correction` as `ticket`.

## Acting

For an entry in `look.useChoices`, send its `says` as `words` or its `act` as `action`.
After a confirmation warning, repeat that choice with `confirm` only on the player's agreement.
On success `outcome.after` gives the words the pack supplied.

Use `{kind: "talk", personId}` to greet a resident here with “Hello.” Supply `text` to choose the words.

For a single request in `look.lifts`, `look.wayHelp`, incoming `look.gifts` or pending `look.holdsFor`, send `{kind: "accept"}` or `{kind: "decline"}`. Include `personId` to choose who asked. If several requests match, send the full action from the look.

`play_act` answers `{outcome, look, perceived, speech, items}`. An outcome is `committed` (the world's own
words), `refused` (`code` and `reason`; [`sensitive-text`](../../sensitive-text.md) adds `category`), `waiting` (for
an earlier act to end; it is done then, once, and `look.acts` says how its `id` turned out) or `pending` after
three failures: pass its `retry` alone within five minutes, or a talk's words again with its `talkId`.
An outcome of `talk` may hold `referral` (`{text, resource}`): the player said they mean to harm themselves. Give them
both first and in full; it is [help for the person](../../conversations.md#crisis-referral), not part of the story.
A repeated `key` returns its first answer; the same key with another act is refused. All rulings by an AI say so
(`outcome.ruling`).

## Several acts in words

Send the whole sentence with one key. For “take the lantern and light it”, the referee
chooses taking first. It chooses how to light the lantern from what is possible **after**
taking it. A line the player says, asks or tells someone stays one act, including any
requests inside it. A single act costs no extra model call or database trip.

Report `results` in order. Each entry gives the one-based `position`, the player's
`words` for that step and its `outcome`. The top-level outcome and look are the last
step's. Play continues after `committed` or `waiting` and queues behind a waiting act.
Any other result ends the call at `stoppedAt`. After a stop or the eighth act,
`untried` quotes any remaining words. A single act keeps its usual answer.

On a warning in `results`, explain the risk. Only on agreement send the **original**
words and named operands with the returned `confirm`. Play resumes at the warning
and continues with the original numbering and limit. Retry an unanswered call with
the same key and arguments. Completed acts are never repeated. Without a key,
look first to avoid repeating an act. Use separate keys for separate data actions.

A gesture can precede another act. A move between places continues there and
returns the new token for subsequent calls. A personal-details ticket resumes
the held step when sent with the original sentence. If the player disputes an abuse
refusal, resend the original sentence with its `correction` as `ticket`. This reports
the dispute privately and leaves the act refused without repeating earlier acts.
Send a pending step’s
`retry` alone to recover its result and continue with the remaining words.

Acts include `listen` and `touch` (feel for things, returning names and handles in `outcome.found`),
`put` and `take-out` (pass `objectId` and `containerId`), `light` and `extinguish` (pass the light’s ID as `target`), `go`, `say`, `emote`, `whisper`, `attempt`, `wait`;
[`talk`](../../guest-talk.md); [`examine`](../../../../packages/kernel/docs/examining.md);
[`carry`, `use` and `ask`](../../../../packages/kernel/docs/characters.md);
[`order`](../../../../packages/kernel/docs/orders.md), which sends a character somewhere;
[`sleep`](../../time-with-play.md#waiting), where time moves with play: beside others it is held, and `waitingFor`
names whose word is missing;
[`bring`, `play`, `write`, `tear` and `reply`](../../player-media.md#bringing-it-into-the-world); and those below.

Each call delivers what the player perceived since the last: [descriptions](../../scene-protocol.md) in
`perceived`, quoted `speech` (`say`, `emote`, `whisper`), and both in order in `items`
(`{category, text|speech, eventIds}`; joins and moves add `personId` and `placeId`). Acts that are not `committed`,
recaps, hints and `play_why` consume none of it.

## Acting without a model

For `hide`, use the cover's `target`. For `shove`, use the resident's `characterId`
or a loose thing's `objectId`. For `amount-clash`, use the listed `id` and show the warning before
repeating with `confirm`. Load a carrier with `put` (`containerId`, `objectId`) or unload with
`take-out`. Tip the released carrier with `brace` (`objectId`, `exit`). Use `sound` with a listed sound
and optional `at`.

For `game-account`, give `gameId` and `answers` in question order, each an `answer` and a `citation`
(notebook event id). Even after a stopping ending, `game-writing` may offer its players one line
of `text` for later worlds. Use the offered `gameId`. Once someone writes, the offer closes.

## Returning a shared thing

From the entry after another player joins, send `play_act` with
`{kind: "carry", act: "recall", thingId}` to return a thing another player holds or that a player who
left or stepped out of play carried last. Its contents go with it. It returns to its original room, inside its original
container if that still lies there unheld with room. Joint loads, unknown finds and what
someone holds for another cannot be called. Its holder and whoever sees it go or return are told.
The usual undo and time rules apply.

## Acts given ahead

`stand` takes one `instruction`, which [the world follows](../../../../packages/kernel/docs/standing.md) while the
player is away. Each replaces the last, and `{kind: "stop"}` ends it. To follow a friend, send
`{kind: "follow", personaId}` with their id from `people`. `{kind: "task", task: "listen"}` keeps listening, and
`{kind: "wait", perception: "arrival"}` waits for company.

For work, send `{kind: "work", type: "visitor.commons", payload: {action: {kind: "plot-water", plotId, quantity: 1}}, count: 3}` when `look.workActs` lists `plot-water`. Omit count to continue, or set until to an absolute simulation millisecond string.

For "I'll help you lift the chest", send `{kind: "lift", personaId, objectId}`. The friend later sends the act
`lift` with the same `objectId` and the helper's id as `personId`. Both must still be there; the helper need
not be online.

On return, tell only this player their look's `standing`: the `instruction`, or why it `ended` and what roused
them.

## Holding a thing for someone

Send `ask-hold` with the `objectId` you carry and the `personId` of someone here.
A resident answers immediately. A player replies with `accept-hold` or `decline-hold`
and the request’s `holdId`. Either participant can use `end-hold` with that id.
If the asker is away or cannot carry the thing, it stays where the helper stands.
Others there see it change hands, but not the request or a refusal.

## Helping at a way

Ask someone here for a `leg-up`, to `steady` a way or to `hold-open` a way with
`personId` and `exit`. Each participant sees the other’s `personName` in `wayHelp`
while the request or help lasts. The helper can `accept`
or `decline` with the indicated `personId`, `help` and `exit`. When `ready`, take
the way. While `helping`, use `let-go` to free your hands. A leg up ends after
one crossing. When carrying together, each player asks for their own leg up.
Once yours is ready, ask another helper for each resident bearing the load.
[Steadying](../../../../packages/kernel/docs/together.md#ways-that-take-two)
continues while the helper stays there.

## Commons, amounts and owners

Use `tell-vote` with `characterId`, `proposalId` and `optionId` from a choice in `may.act`
to tell a resident here which option you prefer. Your latest preference replaces your
earlier one for that resident and proposal. The resident decides how to vote.
Ask “How will you vote and why?” or “How did you vote and why?” with `talk` to hear their reasons.

A holder can send `{kind: "exclude", spaceId, personaId}` to keep someone out even if invited.
Use the player’s id or unique name. Any co-holder can use `unexclude` with the same fields.
[Exclusion](../../../../packages/kernel/docs/commons.md#exclusions) leaves public routes open.

Acts [build, make, vote, farm, trade, teach and lift](../../../../packages/kernel/docs/commons.md#on-a-live-world),
handle [amounts](../../../../packages/domain/docs/amounts.md#visitors), pour and heat
[materials](../../../../packages/kernel/docs/elements.md), and say
[whose a thing is](../../../../packages/domain/docs/ownership.md). `show`, `pass` and `play-piece` do what they
say with a [private piece](../../../../packages/domain/docs/private-holdings.md#acts) the player holds.
