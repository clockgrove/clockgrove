// test-tier: 1
// test-seconds: 29
// test-claim: Installed world dev fetches its matching factory on demand, draws a turn and refuses another revision.
// test-reason: Requires npm archives, a native codec, PostgreSQL and workerd.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it, onTestFinished } from "vitest";
import { installRuntime } from "./installed-runtime.js";
import { mediaRegistry } from "./media-registry.js";

const root = resolve(import.meta.dirname, "../../..");
const name = "@clockgrove/media-factory";

it("draws a private turn with the release factory and refuses a different engine", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "factory-world-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const [options, registryEnv] = await Promise.all([installRuntime(cwd), mediaRegistry(cwd)]);
  const json = async (path: string) => JSON.parse(await readFile(join(cwd, path), "utf8"));
  const cli = await json("node_modules/clockgrove/package.json");
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  expect(cli.clockgroveRevision).toBe(revision);
  expect(Object.keys(cli.peerDependencies)).toEqual(["wrangler"]);
  expect(existsSync(join(cwd, "node_modules", name))).toBe(false);
  expect(existsSync(join(cwd, "node_modules/clockgrove/bin/local/clockgrove-media"))).toBe(false);
  const pack = join(cwd, "shared-lighthouse");
  await cp(join(root, "examples/world-packs/shared-lighthouse"), pack, { recursive: true });
  const manifest = await json("shared-lighthouse/manifest.json");
  const visitors = manifest.policies.find(
    (p: { path: string }) => p.path === "policies/visitors.json",
  );
  const path = "shared-lighthouse/resources/" + visitors.path;
  const policy = JSON.stringify({
    ...(await json(path)),
    allowedMedia: ["picture"],
    guestMedia: ["picture"],
    privateGuests: true,
  });
  visitors.sha256 = createHash("sha256").update(policy).digest("hex");
  await writeFile(join(cwd, path), policy);
  await writeFile(join(pack, "manifest.json"), JSON.stringify(manifest));
  const env = {
    ...options.env,
    WORLD_MEDIA: "{}",
    VERCEL_AI_GATEWAY_API_KEY: "",
    ...registryEnv,
    PATH: execFileSync("pg_config", ["--bindir"], options).trim() + ":" + process.env.PATH,
  };
  const start = () =>
    spawn(
      process.execPath,
      [
        "node_modules/.bin/clockgrove",
        "world",
        "dev",
        "--pack",
        pack,
        "--port",
        "0",
        "--ephemeral",
      ],
      { ...options, env },
    );
  const world = start();
  const closed = once(world, "close");
  let logs = "";
  world.stderr.on("data", (chunk) => {
    logs += chunk;
  });
  const client = new Client({ name: "installed-factory", version: "1.0.0" });
  try {
    const { value } = await createInterface({ input: world.stdout })[Symbol.asyncIterator]().next();
    if (!value) throw new Error(logs);
    const { origin } = JSON.parse(value);
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", origin)));
    const start = await client.callTool({ name: "play_start", arguments: {} });
    const first = start.content[0];
    if (first?.type !== "text") throw new Error("Expected private world entry");
    const { token } = JSON.parse(first.text);
    const look = async (asked: object) => {
      const { content, structuredContent } = await client.callTool({
        name: "play_look",
        arguments: { token, presents: "pictures", ...asked },
      });
      return { content, clip: (structuredContent as { clip?: string } | undefined)?.clip };
    };
    let { content, clip } = await look({ turnMedia: "pictures" });
    expect(content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("Lighthouse hall"),
    });
    // A slow machine is still fetching and starting the factory. The picture then comes late.
    while (clip) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      ({ content, clip } = await look({ clip }));
    }
    const image = content.find((part) => part.type === "image");
    if (!image) throw new Error("Expected a turn picture");
    expect(image.mimeType).toBe("image/png");
    expect(Buffer.from(image.data, "base64").subarray(0, 8).toString("hex")).toBe(
      "89504e470d0a1a0a",
    );
  } finally {
    world.kill();
    await client.close();
    await closed;
  }
  const file = join(
    "clockgrove/media",
    revision,
    cli.clockgroveMediaVersion,
    "node_modules",
    name,
    "package.json",
  );
  const media = await json(file);
  expect(media.clockgroveRevision).toBe(revision);
  expect(media.version).toBe(cli.clockgroveMediaVersion);
  await writeFile(
    join(cwd, file),
    JSON.stringify({ ...media, clockgroveRevision: "0".repeat(40) }),
  );
  const refused = start();
  let message = "";
  refused.stderr.on("data", (chunk) => {
    message += chunk;
  });
  expect((await once(refused, "close"))[0]).toBe(2);
  expect(message).toContain("npm install --save-dev --save-exact " + name + "@" + media.version);
});
