# Model costs

The linked owner may read `GET /v1/private-games/{gameId}/costs` with
`runtime:world-inspect` and `operator_evidence` in every space. The response has
the same `total`, `byActor` and `byFeature` as the [world cost read](../model-costs.md).
A [player](../../world-and-play.md#player) credential alone receives 403. The game does not run models itself.
Each client `modelCalls` entry counts once under its submitted feature and null
actor. USD rounds to the nearest microdollar per call, half up. Null cost still
contributes calls and tokens, and makes its totals lower bounds.

On a local world with private games, the linked owner's
`POST /v1/runtime/model-costs/query` also includes those entries across all retained
games, using the server's completion time for windows and UTC dates. The runtime
and private ledgers are read in sequence, so a concurrent completion may be newer
than the runtime snapshot. Inspection is audited in `read_audit` under `costs` and
does not extend a game's lifetime.

[word-budget]: # (144)
