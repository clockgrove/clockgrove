# Deploy files

Each `deploy/wrangler/<environment>.json` that serves private games adds this binding under `durable_objects.bindings`:

```json
{ "name": "PRIVATE_GAME_DO", "class_name": "PrivateGameDO" }
```

Append a migration after the existing tags, with the next tag number:

```json
{ "tag": "v3", "new_sqlite_classes": ["PrivateGameDO"] }
```

The fixture world's files in `worlds/fixture/deploy/wrangler/` show both, and its pack declares the visitor policy `beacon.visitors`, so staging serves its guest game. The binding is optional. Without it the world deploys as before and answers every private-games route 404 `private-games-not-served`. The configuration check refuses a binding whose migration is missing or not last.

- **Publication.** When the pack declares a visitor policy, the deploy writes the game definition to the assets bucket (`resources.buckets.assets` of the [world's environment](../../runbooks/infrastructure.md), bound as `ASSETS_BUCKET`) at `private-games/<sha256>.json`, before the Worker publication, and names it in the Worker's `PRIVATE_GAME_DEFINITION`. This is the "Wrangler private game publication" phase. When the pack declares none, the deploy publishes nothing and the Worker version names no definition. A changed definition starts a fresh game store.
- **Cloud check.** With a visitor policy and the binding, the world's cloud check starts a [guest](../../world-and-play.md#player) game without a credential and plays one action. Otherwise it expects `private-games-not-served`. The account-free report gives `privateGames.binding`.
- **Rate limit.** The world's rate limit counts requests per source IP. A program that relays many players from one IP, such as a storyteller's, shares one budget. Raise the environment's `budgets.requestsPerMinute` for it.

[word-budget]: # (235)
