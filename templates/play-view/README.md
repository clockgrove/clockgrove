# Play a world on the web

From the repository root with workspace dependencies installed, run
`node templates/play-view/build.mjs dist/play`. Serve the generated directory at
`/play/` on the same origin as the world's guest `/mcp` endpoint. Open `/play/`
to start a [guest](../../docs/world-and-play.md#player) game. Each reload starts a new game.

[The page](index.html) loads [the entry point](main.ts), which uses the MCP client
SDK to show the opening and suggestions. Tap a suggestion to send its typed action.
After each answer the page offers the actions from a fresh look. The guest token
stays in memory for this page.

A signed-in shared host can also import `mountPlayView` from [index.ts](index.ts)
and pass a dedicated container, the shared join response and the member's existing
act function. The promise resolves with the result of the first tap.
