# Storytellers that play for guests

Read this when the person builds a program that plays their world for other people, such as a
storyteller reached by text message. A storyteller is the AI between a
[player](https://github.com/clockgrove/clockgrove/blob/main/docs/world-and-play.md#player) and a world. It
plays over the world's `/mcp`, with any MCP client such as `@modelcontextprotocol/client`.

Run `clockgrove world dev --pack <directory>`. Its ready line gives the world's origin and
`owner.credential`, a credential the local world trusts. Send that credential in the
`Clockgrove-Program` header; never write it, or any guest token, to a file, and never show it to
the storyteller's model.

```ts
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const client = new Client({ name: "my-storyteller", version: "1.0.0" });
await client.connect(
  new StreamableHTTPClientTransport(new URL("/mcp", origin), {
    requestInit: { headers: { "Clockgrove-Program": credential } },
  }),
);
const call = async (name, args) => {
  const { content } = await client.callTool({ name, arguments: args });
  return JSON.parse(content[0].text);
};
// Start a guest's game. Keep only gameId, for example beside the conversation thread.
const { gameId, token } = await call("start_game", {});
await call("act", { gameId, token, action: { kind: "wait" } });

// After the program restarts: the same game, the same guest, a fresh token kept in memory.
const resumed = await call("resume_game", { gameId });
await call("look", { gameId, token: resumed.token });
```

`resume_game` refuses with `{ok: false, status, error, reason}`:

- 409 `game-finished`: the game has ended.
- 403 `not-host`: this program did not start the game, or the game is unknown.
- 401 `untrusted-host`: the world does not trust the caller. `start_game` refuses this too.

A program without a trusted credential sends no header and keeps the guest token that
`start_game` returns.
