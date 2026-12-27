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
// Keep a stable name for each player in this program.
const guest = "player-1";
const { token } = await call("play_join", { guest });
await call("play_act", { token, action: { kind: "wait" } });

// After a restart, use that name again.
const resumed = await call("play_join", { guest });
await call("play_look", { token: resumed.token });
```

An untrusted credential gets 401 `untrusted-host`. Without a credential, omit
the header and `guest`. Use the token from `play_join` for subsequent calls.
