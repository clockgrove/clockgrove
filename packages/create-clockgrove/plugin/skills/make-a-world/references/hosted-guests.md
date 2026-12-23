# Programs that host guests

Read this when the person builds a program that plays their world for other people, such as an
agent reached by text message, with `@clockgrove/client`.

Run `clockgrove world dev --pack <directory>`. Its ready line gives the world's origin and
`owner.credential`, a credential the local world trusts. Pass that credential as the host
credential; never write it, or any guest token, to a file.

```ts
import { PrivateGameClient } from "@clockgrove/client";

const client = new PrivateGameClient(origin);
// Start a guest's game. Keep only answer.gameId, for example beside the conversation thread.
const { answer, token } = await client.startHosted(hostCredential);
await client.act(answer.gameId, token, { kind: "move", exit: "north" });

// After the program restarts: the same game, the same guest, a fresh token kept in memory.
const resumed = await client.resume(gameId, hostCredential);
await client.act(gameId, resumed.token, { kind: "move", exit: "south" });
```

`resume` refuses with a fixed `reason`, surfaced as an `ApiRefusal`:

- 409 `game-finished`: the game has ended.
- 403 `not-host`: this caller did not start the game, or the game is unknown.
- 401 `untrusted-host`: the world does not trust the caller.

A program without a trusted credential keeps the guest token that `start()` returns, as before.
