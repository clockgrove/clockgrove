# Together

People in one place can do what one cannot ([together](../../../packages/kernel/docs/together.md)).
Each [act](../../world-and-play.md#act) names the other by their `personId` in `people`, a visitor's handle or a character's id:

- `lift` with `objectId` asks them to lift a loose thing with you;
- `hold` with `objectId` asks them to hold a thing you carry;
- `leg-up` with `exit` asks them for a leg up through a `high` way;
- `steady` with `exit` asks them to steady a `steady` way.

Nothing touches another visitor's body or hands until they answer `accept` with your
`personId`, the ask's `help`, and its `objectId` or `exit`. A thing they never found is listed
in their `together` by the ask's own `objectId` (`ask-` and a number), so their yes is to that ask
alone, and a refused yes never names it. A yes to an ask since changed is
refused `not-asked`. `decline` says no. The ask reaches their feed as an `act`, and both answers
list it in `together` as `{kind, person, help, objectId?, exit?, text}`, the thing by each one's
handle: `asked` for an ask waiting on you, `asking` for
yours, and `with` for help in force. A character answers at once. It helps when its kind's body
can, and refuses `declined` in its own words otherwise.

On a yes, a lift takes the thing up between you. Either one's `move` takes both through the way,
and the partner's feed says so. A hold moves the thing into their hands. A leg up takes you
through the way while they stay. A steadied way holds while they stay there.

`let-go` ends all of it for you and withdraws your ask. A lifted thing is set down where you
stand. A held thing goes back to its owner if they are there and can carry it, and is set down
otherwise. An ask lapses when either of you moves away. A visitor leaving, or removed after they
stop answering, sets down what they bore and what others held for them. The one left behind is told so in their feed.

[word-budget]: # (344)
