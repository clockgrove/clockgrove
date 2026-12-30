# play_why

[Guest play](../guest-play.md) · Pass the player’s `token`.

`play_why {refusalId?, eventIds?, day?, gameId?, thing?, before?, damage?, strip?, presents?}`

The recorded causes of what they perceived, by default the latest perception or your own refusal if it came last; or their score history by `gameId`, perceived changes to a `thing` or who left media.

Ask `play_why` with a game’s `gameId` for that game’s score and its private `changes`. Each gives the signed `worth`,
the author’s `says`, world milliseconds `at` and `act`. Your acts have a `commandId`. Another's has an
`actor` if you perceived it, otherwise the cause is `world`. For other players' contributions see
`sharedChanges` and the signed balance `unseenWorth`. A carried `table.fromGameId` names its source.
`outcome.scoreChanges` adds game ids and includes points during a wait. For ordinary things, `thing` gives perceived
entries only. Pass `earlier` as `before` for older entries.

An act of the player's own that has no further cause says what they did, with `reasonCode: "own-act"`.

Pass `day` only with `eventIds`, `before` only with `thing`, or `damage: true`
alone for damage history. A fully perceived resident act can give a
`why.explanation` in words. Whoever asked a resident for an act, or heard it asked,
is told who asked; another witness gets no explanation. A trust or hesitation cue for the asking player
marks `why` private. Each link in `why.causes` comes from the player's own
perceptions or an act of theirs marked `you: true`. A chain that reaches a cause the player missed ends with
`why.missed: true` and gives no details of that link. Treat all event ids as opaque.
An unanswered request carries `unknown: true`. For a list of events,
`unknownEventIndexes` gives the zero-based positions still unknown after looking
in any requested edition. Only known events appear in `events`.

Pass `strip: true` with `thing` for what happened to it as `captions`, a gap where the player
missed something. When three or more steps can be drawn it gives a `key`. Pass that as `strip` with
`presents` for the comic, which is paid once.

Pass `refusalId` alone from a refused play_act or a recap act’s outcome.
Only the player in that world can read the `refusal`, with its act kind, code and reason.
An unknown or inaccessible reference gives `refusal: null` and `unknown: true`.
