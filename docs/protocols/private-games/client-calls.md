# Client calls

The client exports `playPrivateGameTurn({origin, gameId, token, note, decide, answer})`.
Return an action from `decide(call)` and reply text from `answer(gameAnswer, call)`.
Await each `call({feature, privacyClass, request, requestedModel, execute})` in order.
It captures the prompt or JSON-serializes a decision before passing that text to
`execute`, which returns the model value and usage. The helper completes the call
and returns `{answer, text}`.

On any player request, optionally send `Clockgrove-Call` with base64url-encoded UTF-8 JSON
such as `{"tool":"walk","app":"text","version":"1","words":"Go north"}`. Preserve the
player's spelling and whitespace. Never send credentials in a note. Even without a note,
the server records the operation and returns its per-game `Clockgrove-Call-Sequence`.
Sequences start at one and include reads and refusals. The trace id matches `traceresponse`.

The helper sends a fresh lowercase UUID v4 as `?actionId=` on each `POST /act`.
The game stores it with the action in the same transaction. Reuse by the same visitor in the same game
returns 409 `duplicate-action`; each visitor's action IDs, stored answers and calls are their
own, and only the visitor who made a call completes it. The guest MCP reads a stored `actionId`'s first answer, and
keeps shared-play action keys for the guest token's 365 days, through internal routes no public
router forwards. A stored answer read so restarts the owner's inactivity interval. Keys are
stored with a SHA-256 digest of the action, never its text, and a shared command holding a
sensitive-looking detail keeps no bytes; a call that takes such a key over answers `pending` code
`action-unknown`.
Only one call with a shared key runs at a time: the first lookup claims the key, and a repeat that
finds it claimed waits up to 30 seconds (the perceptions wait limit) for the first answer, else
answers `pending` code `action-running`. A guest request may work under a claim for five
minutes, the `shared_retry` window of a pending command (`GUEST_ACTION_REQUEST_MS`). The store
enforces that limit: past it, the holder is refused its bytes step and its check just before it
observes, so it neither submits nor reads perceptions again. The claim lasts one minute longer
(`GUEST_ACTION_CLAIM_MS`), so a holder whose claim has run out is a request that has already
ended. A claim also ends when its answer is kept, or when the call ends without one; the next call
then takes it over and resubmits any command bytes the lost holder kept. A holder that stops
between its last check and the next step can still read perceptions early or send the one line
the player asked to send; that is accepted for speech in a shared space.
If the response is lost, the player can submit
`POST /calls/{actionId}/complete` once in place of the sequence form. The server
resolves the original sequence within that game before writing the receipt, returning
404 if no action committed. The helper propagates the transport failure after
completion. It never replays the action or interprets a lost response as a failed decision.

For words the client could not interpret, send the note with `POST /calls` and `{}`.
This returns `{sequence}` and records `not-understood` without changing the [turn](../../world-and-play.md#words-with-no-special-meaning) or journal.
After answering, send `POST /calls/{sequence}/complete` with a body like this one.

```json
{
  "answerBytes": 28,
  "elapsedMs": 21,
  "modelCalls": [{
    "feature": "parse", "requestedModel": "a", "servedModel": "b",
    "inputTokens": 12, "outputTokens": 2, "costUsd": null,
    "latencyMs": 15, "firstTextMs": 10,
    "input": { "privacyClass": "conversation", "text": "Which exit did the visitor name?" }
  }]
}
```

Measure elapsed time from receiving the call through answering. Timing alone is valid without `modelCalls`.
Use null for unknown cost or unavailable time to first text. Every model receipt must
include classified `input`. Missing input returns HTTP 400 `{"error":"invalid-completion"}`.
Capture the exact prompt or serialized decision request in `input.text` at invocation.
Set `input.privacyClass` to `private_cognition` for private actor material and
`conversation` otherwise. Only the player supplies these records. The engine cannot
verify their content or classification. Never send answers.
Completion returns `{sequence}` once. A repeat returns 409 and an unknown call returns 404.
Completion and inspection create no player calls.

The linked world owner with `runtime:world-inspect` can request
`GET /calls?after=0&limit=50` with the owner's bearer credential. Player access returns 403.
Each successful read is audited. The response contains `calls` ordered by increasing
`sequence` strictly after the cursor. Pass the last returned sequence as the next cursor.
The example shows the defaults. The maximum limit is 100.

Each record carries the note fields, `sequence`, `wordLength` in UTF-16 code units,
`traceId`, and the completion fields. Without conversation access, present words become
`redacted` and retain their original length. Missing scalars are null and missing lists
are empty. The `outcome` is `started`, `ok`, `won`, `not-understood` or a refusal or error
code. A refusal names its `rule`. An action that wins by matching a direct event has
`rule` set to `win`. The first new journal entry gives `journalPosition`,
an action's decimal position gives its string `commandId`, and `points` lists awarded ids.
Neither inspection nor call completion refreshes the game. Call records and their read
audit expire with it.

[word-budget]: # (826)
