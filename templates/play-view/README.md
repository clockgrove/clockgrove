# Play a world on the web

From the repository root with workspace dependencies installed, run
`node templates/play-view/build.mjs dist/play`. Serve the generated directory at
`/play/` on the same origin as the world's guest `/mcp` endpoint. The world must
allow [guest play](../../docs/protocols/mcp/guest-play.md). On the first visit,
the page calls `play_start` to start a private world for the [player](../../docs/world-and-play.md#player).
Reloading the tab calls `play_join` with the same guest token.

[The page](index.html) loads [the entry point](main.ts), which uses the MCP client
SDK. It offers exits and things to examine from the current look, plus listening,
feeling around and waiting when available. A tap sends one typed `play_act`.
While an action is pending, the only choice retries that same command.
The page shows news from the act and the following `play_look` together.
That look supplies the next choices. Only the latest guest token is saved in the tab’s session storage.

A host can import `mountPlayView` from [index.ts](index.ts) and pass a dedicated
container, a `play_join`, `play_start` or `play_look` response and its act function.
The promise resolves with the result of the first tap or immediately if there
are no choices.
