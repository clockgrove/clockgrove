# Deploy files

When a pack declares a visitor policy, including one permitting shared or private guests, the configuration check requires this binding under `durable_objects.bindings` in each `deploy/wrangler/<environment>.json`:

```json
{ "name": "PRIVATE_GAME_DO", "class_name": "PrivateGameDO" }
```

Append a migration after the existing tags, with the next tag number:

```json
{ "tag": "v3", "new_sqlite_classes": ["PrivateGameDO"] }
```

See `worlds/fixture/deploy/wrangler/`. Without the binding every private-games route answers 404 `private-games-not-served`. The configuration check rejects a binding whose migration is missing or not last.

- **Publication.** When the pack declares a visitor policy, the deploy writes the game definition to the assets bucket (`resources.buckets.assets` of the [world's environment](../../runbooks/infrastructure.md), bound as `ASSETS_BUCKET`) at `private-games/<sha256>.json`, before the Worker publication, and names it in the Worker's `PRIVATE_GAME_DEFINITION`. This is the "Wrangler private game publication" phase. Without a policy the deploy publishes no definition and the Worker names none. A changed definition starts a fresh game store.
- **Cloud check.** With the binding and `privateGuests` (defaulting to `sharedGuests`), a [guest](../../world-and-play.md#player) starts a [private world](../private-worlds.md), sets a standing instruction, checks it on return and gives up the world. The owner must set the world start rule beforehand. The check fails with `world-start-rule-unset` if the rule is missing. When private guests are disabled, the check requires a `guests-not-shared` refusal. The account-free report gives `privateGames.binding`.
- **Rate limit.** The world's rate limit counts requests per source IP. A program that relays many players from one IP, such as a storyteller's, shares one budget. Raise the environment's `budgets.requestsPerMinute` for it.
