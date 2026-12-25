// The MCP Apps a world includes (docs/protocols/mcp/apps.md): the deploy checks each package and
// publishes its HTML; the Worker lists it, serves it and links it, and adds nothing to it.
import { sha256Hex } from "@clockgrove/kernel";
import {
  EXTENSION_ID,
  type McpUiAppResourceConfig,
  RESOURCE_MIME_TYPE,
  RESOURCE_URI_META_KEY,
  registerAppResource,
} from "@modelcontextprotocol/ext-apps/server";
import type { ServerExtension } from "@modelcontextprotocol/server";
import type { PrivateGameBucket } from "./hosted-private-games.js";

/** One entry of `MCP_APPS`, as `scripts/ci/mcp-apps-deploy.mjs` writes it. */
interface McpApp {
  readonly package: string;
  readonly uri: string;
  readonly title: string;
  readonly description?: string;
  /** The guest tools it is linked from. */
  readonly tools: readonly string[];
  /** The sha256 of its HTML, which names it in the assets bucket. */
  readonly html: string;
  /** What it asked for and the world's owner allowed. */
  readonly ui: NonNullable<NonNullable<McpUiAppResourceConfig["_meta"]>["ui"]>;
}

/** Where the deploy publishes an app's HTML in `ASSETS_BUCKET`. */
const mcpAppKey = (digest: string) => `mcp-apps/${digest}.html`;

/** The official MCP Apps extension over the apps `setting` lists; undefined when it lists none. */
export function mcpApps(
  setting: string | undefined,
  bucket: PrivateGameBucket | undefined,
): ServerExtension | undefined {
  if (!setting) return undefined;
  const apps = JSON.parse(setting) as readonly McpApp[];
  return {
    id: EXTENSION_ID,
    setup(context) {
      context.capability({ mimeTypes: [RESOURCE_MIME_TYPE] });
      for (const { package: name, uri, title, description, html, ui } of apps)
        registerAppResource(
          context.mcp,
          name,
          uri,
          { title, ...(description && { description }), _meta: { ui } },
          async () => {
            const object = await bucket?.get(mcpAppKey(html));
            const bytes = object && new Uint8Array(await object.arrayBuffer());
            if (!bytes || sha256Hex(bytes) !== html) throw new Error("mcp app not published");
            const text = new TextDecoder().decode(bytes);
            return { contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text, _meta: { ui } }] };
          },
        );
      // Links each tool where the list is answered, so no tool's own module knows of an app.
      const links = new Map(apps.flatMap(({ tools, uri }) => tools.map((tool) => [tool, uri])));
      context.use("tools/list", async (request, exchange, next) => {
        const result = await next(request, exchange);
        const tools = result.tools as { name: string; _meta?: { ui?: object } }[];
        return {
          ...result,
          tools: tools.map((tool) => {
            const resourceUri = links.get(tool.name);
            if (resourceUri === undefined) return tool;
            const ui = { ...tool._meta?.ui, resourceUri };
            // Both keys, as the SDK's own `registerAppTool` writes them for older hosts.
            return { ...tool, _meta: { ...tool._meta, ui, [RESOURCE_URI_META_KEY]: resourceUri } };
          }),
        };
      });
    },
  };
}
