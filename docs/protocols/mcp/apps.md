# Apps a world includes

An [MCP App](https://github.com/modelcontextprotocol/ext-apps) is a small page that a chat app shows beside a tool's answer, for a moment where words are clumsy, such as picking a photo. A [world](../../world-and-play.md#world) can include apps made by others. The engine ships none: it lists the page, serves it and links it from the [guest tools](guest-play.md) the app names.

## Make an app package

An app is an npm package that holds one HTML file and says so in its `package.json`:

```json
{
  "name": "@example/photo-picker",
  "version": "1.2.0",
  "files": ["dist/app.html"],
  "mcpApp": {
    "title": "Photo picker",
    "description": "Picks a photo to bring into the world.",
    "html": "dist/app.html",
    "tools": ["play_media"],
    "csp": { "connectDomains": ["https://uploads.example.com"] },
    "permissions": { "camera": {} }
  }
}
```

| Field | Meaning |
| --- | --- |
| `title`, `description` | What the resource list shows. `description` is optional. |
| `html` | The page, with its script and styles inside it, at most 2 MiB. |
| `tools` | The guest tools whose answers show the app, at least one. |
| `csp` | The outside addresses the page asks for, in the extension's own lists: `connectDomains`, `resourceDomains`, `frameDomains` and `baseUriDomains`. Each is an exact `https` or `wss` origin; `https://*.example.com` stands for any subdomain. |
| `permissions` | `camera`, `microphone` or both, each as `{}`. |

Any other field in `mcpApp` is refused.

Write the page with the official SDK, `@modelcontextprotocol/ext-apps`, and bundle it into the one file. Its `App` hears the tool call the page is shown for (`ontoolinput`, `ontoolresult`) and calls the world's tools with `callServerTool`. Those calls travel over the chat app's own connection, so the world treats them as the player's: the same checks, refusals and budgets. The page knows only what that tool call told it, the player's `token` included. It must keep it in memory and send it nowhere else.

Three tools are for pages alone, so a chat app keeps them from the model: [`play_view_state`](play/play_view_state.md) reads the look and the complete choices, [`play_view_act`](play/play_view_act.md) takes one of them, and [`play_view_perceptions`](play/play_view_perceptions.md) waits for what happens next. With these a page can look and act without the model.

- **Put no secret in the page.** Anyone who can reach the world's `/mcp` can read it. The same goes for its `title` and `description`. The deploy refuses a value shaped like a secret and an address that opens something by itself: one with a password, a signature (a presigned link), a token or a long random key in it. It can't know every such address, so look yourself too.
- **Expect to be given less than you ask for.** The owner may allow no address and no camera, and a chat app may refuse them too.
- **Expect not to be shown.** Many chat apps show no apps. Every tool answers in words by itself, so an app only adds to it.

[`apps/runtime/test/fixtures/mcp-app`](../../../apps/runtime/test/fixtures/mcp-app/app.ts) is a small working app. `apps/runtime/test/mcp-apps.journey.test.ts` bundles it, packs it, deploys it and plays through it.

## Include an app in a world

1. Keep the package in the world repository, as the file `npm pack` makes:

   ```bash
   mkdir -p deploy/mcp-apps
   npm pack @example/photo-picker@1.2.0 --pack-destination deploy/mcp-apps
   ```

   Commit `deploy/mcp-apps/example-photo-picker-1.2.0.tgz`. The deploy reads this file and nothing from a registry, and it runs nothing in it.

2. Name the package in `deploy/environments/<environment>.json`, with its exact version and what you allow it:

   ```json
   "mcpApps": [
     {
       "package": "@example/photo-picker",
       "version": "1.2.0",
       "allow": {
         "csp": { "connectDomains": ["https://uploads.example.com"] },
         "permissions": { "camera": {} }
       }
     }
   ]
   ```

   `allow` takes the same `csp` and `permissions` as the package. An app is given only what both name, address for address. Without `allow` it is given nothing.

3. Run `pnpm world:deploy --world <dir> --environment <name> --plan`. Its `mcpApps` section shows each app's address, its tools, what it is `allowed`, and what it asked for that is `withheld`.

To remove an app, remove its entry and deploy.

The plan and the deploy refuse an app, by its package's name, when:

- the file is missing, or holds another package or version;
- its `mcpApp` block is missing or wrong;
- it names a tool the world has not. Check the guest endpoint’s `tools/list` for the tools this deployment offers;
- another app is already linked from the same tool;
- the page is missing or too large;
- the page or anything `resources/list` shows holds a secret-shaped value or an address that opens something by itself.

The [local world](../../runbooks/development.md#local-world) reads no environment file, so it serves no apps.

## What `/mcp` answers

For guests and members, a world with apps

- advertises the extension `io.modelcontextprotocol/ui`;
- answers `resources/list` with one `ui://<package>/<version>/app.html` per app, `<package>` without its `@`;
- answers `resources/read` with the page as it was packed, its type `text/html;profile=mcp-app`, and what it is allowed in `_meta.ui`;
- adds `_meta.ui.resourceUri` to each linked tool in `tools/list`. Names, descriptions, inputs and answers stay the same, so a client that shows no apps loses nothing.

A world that names no app refuses the resource methods and lists its tools without links. Members retain their [other tools](world-tools.md).

The deploy publishes each page to the assets bucket at `mcp-apps/<sha256>.html` and names it in the Worker's `MCP_APPS`, so a rollback serves the earlier version's page. `MCP_APPS` holds at most 5,000 bytes, enough for about ten apps.
