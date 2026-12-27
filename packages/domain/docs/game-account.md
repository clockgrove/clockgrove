# A player's account

A game may declare a `question`, an ordered list of one to eight claims. Turn on `notebook` in the
visitor policy so players can support their answers. For example, ask
`{ask: "Who arrived first?", event: "joined", answer: "person"}`. Players see each prompt and answer
kind in their game's `question`. The rules use the first matching event in the history in play.

- `joined` and `moved` name the visitor (`person`) or destination (`place`).
- `pickup` and `drop` also name the `thing` handled.
- A semantic world event takes `role` (`actor` or `target`) with `person` for a character or `thing` for another entity.

Send `visitor.commons` with action `{kind:"game-account", gameId, answers:[{answer, citation}]}`.
Supply the person, thing or place id and the notebook entry's event id for each claim in order. Cite the event
itself or one of up to 32 recorded causes. The limits bound notebook reads and causal walks per act.

Each player still playing, and not [out of play](../../world-pack-sdk/docs/visitor-policy/stepping-out.md),
confirms the same list. Changing it replaces the proposal. At least one
of those players must have each entry in their own notebook when confirming. Only the deciding
confirmation returns `held`, one boolean. If a departure settles the vote, the game view shows
`accountHeld`. A no allows another round. A yes lasts for this game.
Use `{is:"account-held"}` in points or endings.

[word-budget]: # (230)
