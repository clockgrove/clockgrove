// test-tier: 0
// test-seconds: 8
// test-claim: A world whose settings name an MCP App package lists, serves and links the app on its
//   guest /mcp with only the access its owner allows; the app plays as the player and no more; a
//   world that names none answers as before; and an app the world cannot serve is refused by name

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
import { hostedPrivateGameDefinition } from "../local/hosted-fixture.js";
import { bundleLocalWorker } from "../local/world.js";
import { privateGameDefinitionKey } from "../src/hosted-private-games.js";

const require = createRequire(import.meta.url);
const { Miniflare, convertV4MiniflareOptions } = createRequire(
  require.resolve("wrangler/package.json"),
)("miniflare");
const ORIGIN = "https://cave.example";
const URI = "ui://example/where-am-i/1.2.0/app.html";
const fixture = path.join(import.meta.dirname, "fixtures/mcp-app");
const wrangler = { durable_objects: { bindings: [{ name: "PRIVATE_GAME_DO" }] } };
const named = { package: "@example/where-am-i", version: "1.2.0" };
const settings = (...apps: object[]) => ({ mcpApps: mcpAppsSetting.parse(apps) });

let owner: string;
let world: string;
let script: string;
let html: string;
const running: { dispose(): Promise<void> }[] = [];

/** Packs the fixture into the world as the docs say, its declaration changed by `mcpApp`. */
async function pack(mcpApp: object = {}) {
  const source = await mkdtemp(path.join(owner, "app-"));
  const manifest = JSON.parse(await readFile(path.join(fixture, "package.json"), "utf8"));
  Object.assign(manifest.mcpApp, mcpApp);
  await mkdir(path.join(source, "dist"));
  await writeFile(path.join(source, "package.json"), JSON.stringify(manifest));
  await writeFile(path.join(source, "dist/app.html"), html);
  const kept = path.join(world, "deploy/mcp-apps");
  await mkdir(kept, { recursive: true });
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
  const definition = (await hostedPrivateGameDefinition(world))!;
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
      durableObjects: { PRIVATE_GAME_DO: { className: "PrivateGameDO", useSQLite: true } },
      r2Buckets: ["ASSETS_BUCKET"],
      bindings: {
        RUNTIME_ORIGIN: ORIGIN,
        CLIENT_ORIGINS: "[]",
        TRUSTED_ISSUERS: "[]",
        PROVIDER_ENVIRONMENT: "local",
        PRIVATE_GAME_DEFINITION: definition.digest,
        ...deploy.mcpAppVariables(apps),
      },
    }),
  );
  running.push(worker);
  const bucket = await worker.getR2Bucket("ASSETS_BUCKET");
  await bucket.put(privateGameDefinitionKey(definition.digest), definition.bytes);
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

/** Runs the served page's own script as a chat app shows it, for a `look` with `player`. */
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

it("serves the app a world names, with the access its owner allows, as the player and no more", async () => {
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

  // Entry 5: but for the link on `look`, the list is what main served, words and order included.
  const golden = JSON.parse(
    await readFile(path.join(import.meta.dirname, "goldens/guest-mcp-surface.json"), "utf8"),
  ).current["tools/list"];
  const link = { ui: { resourceUri: URI }, "ui/resourceUri": URI };
  expect(raw["tools/list"]!.tools).toEqual(
    golden.tools.map((tool: { name: string }) =>
      tool.name === "look" ? { ...tool, _meta: link } : tool,
    ),
  );

  // Entry 3: through the chat app's connection the app sees what its player sees, and nothing
  // without that player's token.
  const started = await client.callTool({ name: "start_game", arguments: {} });
  const { gameId, token } = JSON.parse((started.content[0] as { text: string }).text);
  const looked = await client.callTool({ name: "look", arguments: { gameId, token } });
  const { place } = JSON.parse((looked.content[0] as { text: string }).text);
  expect(await show(client, html, { gameId, token })).toBe(`You are in ${place.name}`);
  expect(await show(client, html, { gameId, token: "none" })).toMatch(/^Refused: /u);

  // Entry 4: an app whose owner allows nothing gets nothing.
  const [quiet] = await deploy.readMcpApps(settings(named), world, wrangler);
  expect(quiet!.entry.ui).toEqual({});

  // Entry 1: a world that names none lists main's tools and answers no resource method.
  const plain = await serve({});
  expect(plain.raw["tools/list"]).toEqual(golden);
  expect(plain.client.getServerCapabilities()).not.toHaveProperty("resources");
  await expect(plain.client.request({ method: "resources/list" })).rejects.toThrow(
    "method_refused",
  );
}, 60_000);

it("refuses at deploy, by name, an app the world cannot serve", async () => {
  const read = (bindings = wrangler) => deploy.readMcpApps(settings(named), world, bindings);
  await pack({ tools: ["look", "fly"] });
  await expect(read()).rejects.toThrow(
    "mcp app @example/where-am-i: it names the tool fly, which this world has not",
  );
  await pack();
  await expect(read({ durable_objects: { bindings: [] } })).rejects.toThrow("the tool look");
  await pack({ permissions: { geolocation: {} } });
  await expect(read()).rejects.toThrow("mcpApp.permissions: Unrecognized key");
  const absent = settings({ ...named, version: "9.9.9" });
  await expect(deploy.readMcpApps(absent, world, wrangler)).rejects.toThrow(
    "the world holds no file deploy/mcp-apps/example-where-am-i-9.9.9.tgz",
  );
}, 60_000);
