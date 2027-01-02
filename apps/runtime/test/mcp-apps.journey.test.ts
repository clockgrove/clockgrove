// test-tier: 1 (30s)
// test-reason: Starts a server and a database
// test-seconds: 17.5
// test-claim: A world whose settings name an MCP App package lists, serves and links the app on its
//   guest /mcp with only the access its owner allows; the app plays as the player and no more; a
//   world that names none answers as before; and an app the world cannot serve, or one that would
//   publish a credential or an address that opens something, is refused by name
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";
import { build } from "esbuild";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { mcpAppsSetting } from "../../../infra/mcp-apps-schema.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as deploy from "../../../scripts/ci/mcp-apps-deploy.mjs";
import { hostedGuestDefinition } from "../local/hosted-fixture.js";
import { bundleLocalWorker } from "../local/world.js";
import { guestDefinitionKey } from "../src/living-guests.js";
import { guestWorlds } from "./guest-shared-world.js";
import { guestSurfaceGolden } from "./guest-surface-golden.js";

const require = createRequire(import.meta.url);
const { Miniflare, convertV4MiniflareOptions } = createRequire(
  require.resolve("wrangler/package.json"),
)("miniflare");
const ORIGIN = "https://cave.example";
const URI = "ui://example/where-am-i/1.2.0/app.html";
const fixture = path.join(import.meta.dirname, "fixtures/mcp-app");
const wrangler = { durable_objects: { bindings: [{ name: "GUEST_DO" }] } };
const named = { package: "@example/where-am-i", version: "1.2.0" };
const settings = (...apps: object[]) => ({ mcpApps: mcpAppsSetting.parse(apps) });

let owner: string;
let world: string;
let script: string;
let html: string;
const running: { dispose(): Promise<void> }[] = [];

/**
 * Packs the fixture into the world as the docs say, its declaration changed by `mcpApp`. With a
 * `page` of its own, `tar` writes the same layout, since `npm pack` takes most of a second.
 */
async function pack(mcpApp: object = {}, page?: string) {
  const source = path.join(await mkdtemp(path.join(owner, "app-")), "package");
  const manifest = JSON.parse(await readFile(path.join(fixture, "package.json"), "utf8"));
  Object.assign(manifest.mcpApp, mcpApp);
  await mkdir(path.join(source, "dist"), { recursive: true });
  await writeFile(path.join(source, "package.json"), JSON.stringify(manifest));
  await writeFile(path.join(source, "dist/app.html"), page ?? html);
  const kept = path.join(world, "deploy/mcp-apps");
  await mkdir(kept, { recursive: true });
  if (page !== undefined) {
    const file = path.join(kept, "example-where-am-i-1.2.0.tgz");
    execFileSync("tar", ["-czf", file, "-C", path.dirname(source), "package"]);
    return;
  }
  execFileSync("npm", ["pack", "--pack-destination", kept], { cwd: source, stdio: "ignore" });
}

beforeAll(async () => {
  owner = await mkdtemp(path.join(tmpdir(), "mcp-apps-"));
  world = path.join(owner, "world");
  await cp(path.resolve(import.meta.dirname, "../../../worlds/fixture"), world, {
    recursive: true,
  });
  const { outputFiles } = await build({
    entryPoints: [path.join(fixture, "app.ts")],
    bundle: true,
    format: "esm",
    minify: true,
    write: false,
  });
  html = `<!doctype html><title></title><script type="module">${outputFiles[0]!.text}</script>`;
  script = await bundleLocalWorker(
    owner,
    path.resolve(import.meta.dirname, "../src/cloudflare-entry.ts"),
  );
}, 60_000);

afterAll(async () => {
  vi.unstubAllGlobals();
  for (const worker of running) await worker.dispose();
  await rm(owner, { recursive: true, force: true });
});

/** The Worker the deploy would publish for `config`, and a player's MCP client on its `/mcp`. */
async function serve(config: object) {
  const apps = await deploy.readMcpApps(config, world, wrangler);
  const definition = (await hostedGuestDefinition(world))!;
  const worker = new Miniflare(
    convertV4MiniflareOptions({
      name: "mcp-apps",
      host: "127.0.0.1",
      modulesRoot: path.dirname(script),
      modules: true,
      scriptPath: script,
      compatibilityDate: "2026-10-01",
      compatibilityFlags: ["nodejs_compat"],
      cf: false,
      durableObjects: { GUEST_DO: { className: "GuestDO", useSQLite: true } },
      r2Buckets: ["ASSETS_BUCKET"],
      bindings: {
        RUNTIME_ORIGIN: ORIGIN,
        CLIENT_ORIGINS: "[]",
        TRUSTED_ISSUERS: "[]",
        WORLD_MEDIA: JSON.stringify({ paid: { making: { painter: {} } } }),
        PROVIDER_ENVIRONMENT: "local",
        GUEST_DEFINITION: definition.digest,
        ...deploy.mcpAppVariables(apps),
      },
    }),
  );
  running.push(worker);
  const bucket = await worker.getR2Bucket("ASSETS_BUCKET");
  await bucket.put(guestDefinitionKey(definition.digest), definition.bytes);
  // Wrangler's own `r2 object put`, with the arguments the deploy gives it.
  const put = async (_name: string, _wrangler: string, args: string[]) =>
    bucket.put(args[3]!.replace("published/", ""), await readFile(args[5]!));
  await deploy.publishMcpApps(put, "wrangler", "published", owner, apps, () => "");
  const raw: Record<string, { tools: object[] }> = {};
  const client = new Client(
    { name: "chat", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
      fetch: async (url, init) => {
        const { method, headers, body } = init as {
          method: string;
          headers: Headers;
          body: string;
        };
        const answer = await worker.dispatchFetch(String(url), {
          method,
          headers: Object.fromEntries(new Headers(headers)),
          body,
        });
        const text = await answer.text();
        raw[JSON.parse(body).method] = JSON.parse(text).result;
        return new Response(text, {
          status: answer.status,
          headers: { ...Object.fromEntries(answer.headers) },
        });
      },
    }),
  );
  await client.listTools();
  return { apps, client, raw };
}

/** Runs the served page's own script as a chat app shows it, for a `play_look` with `player`. */
async function show(client: Client, page: string, player: Record<string, unknown>) {
  const listeners: ((event: object) => void)[] = [];
  const parent = { postMessage: (data: never) => transport.onmessage?.(data) };
  const transport: Parameters<AppBridge["connect"]>[0] = {
    start: async () => {},
    close: async () => {},
    send: async (data) => {
      for (const hear of listeners) hear({ data, source: parent });
    },
  };
  const shown = { title: "" };
  vi.stubGlobal("document", shown);
  vi.stubGlobal("window", {
    parent,
    addEventListener: (_type: string, hear: (event: object) => void) => listeners.push(hear),
    removeEventListener: () => {},
  });
  const bridge = new AppBridge(client, { name: "chat", version: "1.0.0" }, { serverTools: {} });
  const ready = new Promise<void>((resolve) => {
    bridge.oninitialized = () => resolve();
  });
  await bridge.connect(transport);
  const source = /<script type="module">(.*)<\/script>/su.exec(page)![1]!;
  await import(`data:text/javascript,${encodeURIComponent(source)}#${Math.random()}`);
  await ready;
  await bridge.sendToolInput({ arguments: player });
  await expect.poll(() => shown.title).not.toBe("");
  return shown.title;
}

it("serves the app a world names, with the access its owner allows, as the player and no more", async ({
  onTestFinished,
}) => {
  await pack();
  const allow = {
    csp: { connectDomains: ["https://uploads.example.com"] },
    permissions: { camera: {} },
  };
  const { apps, client, raw } = await serve(settings({ ...named, allow }));
  expect(client.getServerCapabilities()?.extensions).toHaveProperty(["io.modelcontextprotocol/ui"]);

  // Entries 2 and 4: listed and served byte for byte, with what both the app and the owner name.
  const ui = { csp: allow.csp, permissions: allow.permissions };
  expect(deploy.mcpAppsReport(apps)[0]!.withheld).toEqual([
    "connectDomains https://tracker.example.com",
    "frameDomains https://frames.example.com",
    "microphone",
  ]);
  const { resources } = await client.listResources();
  const mimeType = "text/html;profile=mcp-app";
  expect(resources).toMatchObject([{ uri: URI, title: "Where am I", mimeType, _meta: { ui } }]);
  const { contents } = await client.readResource({ uri: URI });
  expect(contents).toEqual([{ uri: URI, mimeType, text: html, _meta: { ui } }]);

  // Entry 5: but for the link on `play_look` and the first call, the list is what main served, words and order included.
  const golden = (await guestSurfaceGolden(["deliveries", "undoing"])).current["tools/list"];
  const link = { ui: { resourceUri: URI }, "ui/resourceUri": URI };
  // This world takes guests only in private worlds of their own, and its start and join say so.
  const invited =
    "Use only with an invitation or to return to the player's own world by worldName from play_worlds, worldId or token. For a new game call play_start first. ";
  const listed = {
    ...golden,
    tools: (golden.tools as { name: string; description: string }[]).map((tool) => {
      const { name, description } = tool;
      if (name === "play_start")
        return { ...tool, description: "Call this first for a new game. " + description };
      if (name === "play_join")
        return {
          ...tool,
          description: description.replace(/^.*?(?=Introduce the world)/su, invited),
        };
      return tool;
    }),
  };
  expect(raw["tools/list"]!.tools).toEqual(
    listed.tools.map((tool) => (tool.name === "play_look" ? { ...tool, _meta: link } : tool)),
  );

  // Entry 3: through the chat app's connection the app sees what its player sees, and nothing
  // without that player's token.
  const launch = await guestWorlds(onTestFinished);
  const { client: player, call } = await launch("player", true);
  const { token } = (await call("play_start")).value;
  const { look } = (await call("play_look", { token })).value;
  expect(await show(player, html, { token })).toBe(`You are in ${look.place.name}`);
  expect(await show(player, html, { token: "none" })).toMatch(/^Refused: /u);

  // Entry 4: an app whose owner allows nothing gets nothing.
  const [quiet] = await deploy.readMcpApps(settings(named), world, wrangler);
  expect(quiet!.entry.ui).toEqual({});

  // Entry 1: a world that names none lists main's tools and answers no resource method.
  const plain = await serve({});
  expect(plain.raw["tools/list"]).toEqual(listed);
  expect(plain.client.getServerCapabilities()).not.toHaveProperty("resources");
  await expect(plain.client.request({ method: "resources/list" })).rejects.toThrow(
    "method_refused",
  );
}, 60_000);

it("refuses at deploy, by name, an app the world cannot serve", async () => {
  const read = (bindings = wrangler) => deploy.readMcpApps(settings(named), world, bindings);
  await pack({ tools: ["play_look", "fly"] });
  await expect(read()).rejects.toThrow(
    "mcp app @example/where-am-i: it names the tool fly, which this world has not",
  );
  await pack();
  await expect(read({ durable_objects: { bindings: [] } })).rejects.toThrow("the tool play_look");
  await pack({ permissions: { geolocation: {} } });
  await expect(read()).rejects.toThrow("mcpApp.permissions: Unrecognized key");
  const absent = settings({ ...named, version: "9.9.9" });
  await expect(deploy.readMcpApps(absent, world, wrangler)).rejects.toThrow(
    "the world holds no file deploy/mcp-apps/example-where-am-i-9.9.9.tgz",
  );
}, 60_000);

it("refuses at deploy an app that would publish a credential or an address that opens something", async () => {
  const read = () => deploy.readMcpApps(settings(named), world, wrangler);
  // Built here, so this file holds nothing secret-shaped itself.
  const key = "aB3".repeat(8);
  const hex = "0f".repeat(32);
  const store = "https://media.example.com/kept/photo.jpg";
  const opens = "dist/app.html holds an address that opens something by itself";
  for (const address of [
    `${store}?X-Amz-Expires=900&amp;X-Amz-Signature=${hex}`,
    `${store}?sv=2026-01-01\\u0026sig=${key}%3D`,
    `${store}?Expires=1798000000&Signature=${key}`,
    `https:\\/\\/desk.example.com\\/upload#${key}`,
    `https://hooks.example.com/services/${key}`,
    `https://player:${key}@media.example.com/`,
  ]) {
    await pack({}, `${html}<script>open("${address}")</script>`);
    await expect(read(), address).rejects.toThrow(opens);
  }
  await pack({}, `${html}<script>const uploadToken="${key}"</script>`);
  await expect(read()).rejects.toThrow("dist/app.html holds a secret-shaped value");

  // The words the resource list shows are as public as the page.
  await pack({ description: `Send Bearer ${key}` }, html);
  await expect(read()).rejects.toThrow("mcpApp.description holds a secret-shaped value");
  await pack({ title: `${store}?token=${key}` }, html);
  await expect(read()).rejects.toThrow("mcpApp.title holds an address that opens something");

  // Plain addresses, and ones the page fills in while it runs, are no credential.
  const plain = `fetch(\`https://api.example.com/items?token=\${token}&page=2\`)`;
  const font = `@font-face{src:url(https://fonts.example.com/s/${key}.woff2);color:red}`;
  await pack({}, `${html}<style>${font}</style><script>${plain}</script>`);
  await expect(read()).resolves.toHaveLength(1);
}, 60_000);
