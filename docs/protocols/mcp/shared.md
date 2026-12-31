# News and passes

Use the guest endpoint `/mcp`. See [guest play](guest-play.md) for entry and credentials.

## gazette

Send `{day}` without a token for a completed world day, a positive safe integer. The
[gazette](../gazette.md) gives the masthead and ranked public items with text, names and event ids.
Unfinished days are refused.

## news

Send `{token}` for the player's [agreement](../world-news.md), `used` and `offered`.
Only at the player's request change `on` (initially false),
`kinds` (replacement list), IANA `timeZone`, `quietHours` (`startMinute` and `endMinute` from 0–1,439),
`limit` (1–256 signals) or opaque `handle` (up to 256 bytes). Zone, hours and handle can be null.
An invalid change can return `news-refused`.

## make_pass

Send `{token}` to carry the player into another app in this shared world or private world.
Show `{pass, expiresAt}` only to this player. A pass works once for ten minutes and replaces the previous
pass. The current token still works until ended or claimed. Whoever signs in with the words
keeps this person in the shared world.

## use_pass

Signed in, send `{pass}` before joining as someone new. An admitted player who has never
joined this shared world can keep the guest’s person with their account. Owners cannot.
Use the returned destination token with the same bearer. Retry the same words with the
same account if the reply is lost. Guest tokens and passes stop working here.
Private worlds are separate and a pass made there cannot be claimed.

As a guest, send `{pass, endOld?}` without a token for the destination's join answer with a new token for the same
visitor. End the old token only at the player's request. Invalid, used, replaced or expired passes
return `pass-refused`.
