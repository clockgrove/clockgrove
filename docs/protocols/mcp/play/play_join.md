# play_join

[Guest play](../guest-play.md)

`play_join {name?, token?, worldName?, invitation?, worldId?, allowSkip?}`

Enters by a listed name, an [invitation](../../../world-and-play.md#invitation) or a `worldId`, or, with neither, joins the town; with a `token` from before, comes back as the same visitor, with an `outcome` only when that return is [`waiting`](play_act.md#acting) for an earlier act to end; `allowSkip` lets others [skip ahead](../../time-with-play.md#waiting) without them.

On entry and return, players get the [goals](play_start.md) of their current games even when the opening has already been told.
