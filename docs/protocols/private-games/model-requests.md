# Opening a model request

The calls list omits model inputs. Each model record carries a `callId`
such as `2.1` for the first model call in [player](../../world-and-play.md#player) call 2. Both positions start at one.
Use the linked owner's bearer header with [run inspection](../runs.md#inspector-api).

```http
POST /v1/runtime/runs/inspect
Content-Type: application/json
Authorization: Bearer <owner credential>

{"version":1,"tenantId":"local","worldId":"lighthouse","timelineId":"main","spaceId":"beacon.gallery","runId":"private:cba66b11-fab5-4200-95da-8a586205c2c6:2.1"}
```

Set `runId` to `private:<gameId>:<callId>`. The response echoes `{runId}` in `entry`
and contains one run with `prompt`
(`artifactId` equal to the call ID, `privacyClass` and `text`), `wordLength` from the
player note and `withheldReason`. The last field is null when text is visible.
The owner needs `runtime:world-inspect` and `operator_evidence` in every space.
Without `conversation`, the server sets text to null and gives `conversation` as
the reason. Private actor material also requires `private_cognition` in every space,
with that category as the reason if missing. Other callers receive 403
`authorization_refused`. Missing or expired requests return 404 `run_not_found`.
Each lookup records the viewer digest, game ID, `prompt:<callId>` and decision
(`allow`, `withheld` or `deny`) in `read_audit`. Inputs expire with the game.

[word-budget]: # (169)
