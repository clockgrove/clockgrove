# play_join

[Guest play](../guest-play.md)

`play_join {name?, token?, worldName?, invitation?, worldId?, allowSkip?, ticket?}`

Enters by a listed name, an [invitation](../../../world-and-play.md#invitation) or a `worldId`, or, with neither, joins the shared world; with a `token` from before, comes back as the same visitor, with an `outcome` only when that return is [`waiting`](play_act.md#acting) for an earlier act to end; `allowSkip` lets others [skip ahead](../../time-with-play.md#waiting) without them.

A [trusted program](../guest-play.md#programs) names its player with `guest` in place of `token`.

A refused invitation says [`why`](../../private-worlds.md#over-http). A name held for personal details is sent again
with the refusal's `token`, the same way in and its `confirmation` or `correction` as `ticket`.

On entry and return, players get the [goals](play_start.md) of their current games even when the opening has already been told.

A player who comes back also gets `away`, `{since, lines}`, when something befell what is theirs in between:
damage and fire with who did it, food used up, a claim that lapsed or soon will, a death on their side and the news of
their plots. It has at most 64 lines and never says who moved a thing. Without news there is no `away`.
