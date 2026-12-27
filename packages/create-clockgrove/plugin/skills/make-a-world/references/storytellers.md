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
// Use a stable guest name unique to this player in your program.
const { token } = await call("play_start", { guest, entry: "one" });
await call("play_look", { token });

// After restart, privately offer the names and let the player choose.
const { worlds } = await call("play_worlds", { guest });
const resumed = await call("play_join", { guest, worldName: worlds[0].name });
await call("play_games", { token: resumed.token });
```

Check errors before using a reply. An untrusted program receives 401 `untrusted-host`.
Without a program credential, omit the header and guest name and keep the player's
token private. Report only what that player perceived.
