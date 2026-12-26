# Joining

`shared_join {token?}` joins/resumes with `{token,personaId,narrator,look,perceived,speech,items,howTo,suggestions}`, plus `outcome` when it waits for an earlier act.
Pass `token` thereafter. Suggestions include `placeId`.

`start_world {entry?,time?,key?}`, `enter_world {invitation?,worldId?}`, `invite_to_world {kind?}`: [private worlds](../../private-worlds.md).

`shared_retry {retry}` resends that [guest’s](../../../world-and-play.md#player) command within five minutes (else `invalid-retry`).

[`news`](../../world-news.md).

`shared_leave` leaves, dropping what you hold.

[word-budget]: # (47)
