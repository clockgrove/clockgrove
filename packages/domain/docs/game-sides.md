# Playing on sides

For [side games](../../world-pack-sdk/docs/game-sides.md), use `sideId` on `game-start` or
`game-invite` to choose a side. Default to the first side for starts and the least occupied available side for invitations, counting offers and breaking ties in pack order.
Joining takes the invited side. Filling its last seat cancels outstanding invitations to it.
On an `invite` side the last player can invite a successor before vacating their seat.

Qualifiers earn ending results and points for their side.
Ordinary score awards stay individual. The minimum starts play. Giving up frees a seat even
after play starts. Temporary absence keeps the seat. An empty game ends as `abandoned`
unless someone still has an invitation.

Players see each side’s latest departure and its effect. With members remaining, play continues. Otherwise
`hold` closes the side, `invite` lets a player invite a replacement visitor (human or AI),
and `dissolve` closes the side and releases its title.

[word-budget]: # (152)

## What a side can see

In `shared_commons`, start and invite take an optional `sideId`. In `shared_games` and the
visitor games route, players see each side's id, name, capacity and latest departure.
Only current members see their side's `holds` and its pending invitees in `invited`.
An invitation tells its recipient which side they could join. It gives no access to
holdings until they join. Giving up removes access immediately.

Ordinary sight still reveals visible objects. A look describes a side owner generically
and checks the looking player's identity for permission to use the object.

[word-budget]: # (94)
