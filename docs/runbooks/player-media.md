# Enable player files

1. Give the pack [bringing rules](../../packages/world-pack-sdk/docs/visitor-policy/bringing.md) for photographs, recordings or both. Use `words` for descriptions and transcripts alone or `full` for clean files too.
2. Add `playerMedia` to the world's deployment environment manifest. Replace the example model names, rates and spending limits with your own. Amounts are millionths of a US dollar. If you already pay for pictures or sound through `mediaFactory.paid`, omit `playerMedia.allowanceMicrousd`. Checks draw from that same allowance. Each check reserves `limitMicrousd` before it starts.

```json
{
  "playerMedia": {
    "rekognitionRegion": "us-west-2",
    "limitMicrousd": 10000,
    "allowanceMicrousd": 20000,
    "providers": {
      "describe": { "model": "your-anthropic-model", "inputMicrousdPerToken": 1, "outputMicrousdPerToken": 5 },
      "transcribe": "deepgram/nova-3",
      "billing": { "kind": "duration", "microusdPerMinute": 6000 },
      "judge": { "model": "your-gateway-model", "input": 1, "output": 2 }
    }
  }
}
```

3. Declare `PLAYER_MEDIA_OWNER`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `ANTHROPIC_API_KEY` for `runtime/player-media` and `VERCEL_AI_GATEWAY_API_KEY` for `runtime/model-gateway` in the environment's secrets manifest. Supply values through deployment secrets. Generate a separate random owner credential of at least 16 characters per world. Keep it out of clients and manifests.
4. Deploy with Cloudflare Containers Edit permission. The world uses its artifacts bucket. A dedicated check container starts on the first upload. Opening a file or reading the notice does not start one.
5. Sign in and request [status](../protocols/player-media.md#routes). Show the current notice and record agreement before sending a file. If the version changes, ask again. To stop new uploads remove `playerMedia` and redeploy. Pending deletions continue.

## Review and deletion

POST JSON to `/v1/runtime/media/owner` at the world's address. Authenticate with the owner credential as a bearer token. The credential selects the world and covers the private worlds started from it. Each appeal, withdrawal and removal in a report names its `worldId`.

- Send `{"version":1,"op":"report"}` for counts, spending, open deletions and appeals.
- Send `{"version":1,"op":"decide","appealToken":"…","decision":"upheld"}` or choose `overturned`. Players can read the decision through [their appeal](../protocols/player-media.md#sending-a-file).
- Send `{"version":1,"op":"erase","item":"…"}` with the item ID. Access closes before storage confirmation. If deletion stays open, check the world's storage binding and scheduled recovery logs. The world retries automatically. Look for `player-media-removal-pending` with the job ID or `artifact-deletion-failed` with the cleanup source and failure count. These logs remain useful after world expiry.
