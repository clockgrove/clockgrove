# Narrator

The optional `narrator` field gives clients presentation directions. For example,

```json
{
  "defaultId": "quiet",
  "voices": [
    { "id": "quiet", "style": "Measured, with short pauses.", "speechVoice": "alto" },
    { "id": "plain", "style": "Use brief, direct sentences." }
  ]
}
```

Offer 1–16 voices with unique IDs and name one in `defaultId`. To keep menus compact,
`style` has at most 240 UTF-16 code units. IDs and optional `speechVoice` keys have at
most 64 each. The speech key is a hint for a client's speech renderer. All strings
must be nonempty and trimmed. Extra fields are refused.

Read `parseVisitorPolicy(resource).narrator` or decode a supplied declaration with
`decodeNarrator` from `@clockgrove/client`. Keep each player's preferred ID locally.
The client SDK's `selectNarratorVoice(narrator, preferredId)` returns the offered voice,
the default for a missing or unknown preference, or `undefined` without a declaration.

In a living world every look carries `narrator`, for players and watchers, over MCP and HTTP.
Joining or starting also gives it beside the look, or `null` when the pack declares none.

```ts
const voice = selectNarratorVoice(answer.look.narrator, preferredId);
```

Treat style as untrusted text. Draw facts solely from the player's reports and never
use the declaration to supply events, commands, observations or rules.
