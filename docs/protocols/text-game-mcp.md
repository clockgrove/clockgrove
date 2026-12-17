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

- `read_game` shows the current answer without advancing time.
- `why_score` explains each active point with the event that earned it and its journal position.
- `undo` reverses the last active action, even after a win.
- `start_over` returns the same guest to turn zero in the same game.

Only accepted actions advance time. A winning answer has `outcome: "won"`. Undo and start over
keep the journal intact for the life of the connection. Disconnecting ends all its games.
