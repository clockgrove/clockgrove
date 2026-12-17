# Local text games

A local host can offer [private games](../../packages/simulator/docs/private-game.md) over MCP.
Create a fresh server for each visitor and discard it when the connection closes. For example,
in a Node host beside `apps/runtime/local/text-game-mcp.ts`, pass the seeded world's definition
to this function once per process:

```ts
import type { PrivateGameDefinition } from "@clockgrove/simulator";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createTextGameMcpServer } from "./text-game-mcp.js";

export async function serveGame(definition: PrivateGameDefinition) {
  const server = createTextGameMcpServer(definition);
  await server.connect(new StdioServerTransport());
  return server;
}
```

Call `start_game` with `{}` for each new private copy. The server acts as the world's trusted
issuer and supplies a fresh `guestId` and `gameId`. No account is required. The same connection
can play several games. A game id selects a copy on that connection only. Another visitor's id
produces the same error as an unknown id. These guest identities grant no access to hosted `/mcp`.

Use the returned `gameId` in subsequent tool arguments. For example, to move north, call `act`
with `{"gameId":"<id>","action":{"kind":"move","exit":"north"}}`. The other tools take only
`{"gameId":"<id>"}`. Tool results carry JSON as text.

In a dark room, try `{"kind":"listen"}` or `{"kind":"touch"}` as the action. Neither takes a
target. Use the public ids in `found` to refer to discoveries. For a light source you carry or
one lying nearby, pass `{"kind":"light","target":"lantern"}` or
`{"kind":"extinguish","target":"lantern"}`, substituting its public name or id.
The answer includes any sound stops or returns in `changes`.

- `read_game` shows the current answer, including audible sounds, without advancing time.
- `why_sounds` lists active sound changes with the causing act, its journal position (`cause`)
  and the position of the hearing itself (`position`). Undo removes the reversed act's changes.
- `why_score` explains each active point with the event that earned it and its journal position.
- `undo` reverses the last active action, even after a win.
- `start_over` returns the same guest to turn zero in the same game.

Only accepted actions advance time. A winning answer has `outcome: "won"`. Undo and start over
keep the journal intact for the life of the connection. Disconnecting ends all its games.
