// test-tier: 1
// test-seconds: 30
// test-claim: Both local launchers draw a guest turn with a 2 MiB style read from disk.
// test-reason: The OS launch boundary, installed renderer, workerd and PostgreSQL must all participate.
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { lighthouseSource, writePack } from "../../simulator/test/fixtures/winnability.js";
import { installRuntime } from "./installed-runtime.js";
import { mediaRegistry } from "./media-registry.js";

const root = resolve(import.meta.dirname, "../../..");
const factory = join(root, "apps/media-factory");
const sharp = createRequire(join(factory, "package.json"))("sharp");

it("draws the lighthouse in a large local style through both launchers", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "local-media-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const [options, registryEnv] = await Promise.all([installRuntime(cwd), mediaRegistry(cwd)]);
  const env = { ...options.env, ...registryEnv };
  await writePack(
    join(cwd, "pack"),
    await lighthouseSource((policy) => ({
      ...policy,
      sharedGuests: true,
      allowedMedia: ["picture"],
      guestMedia: ["picture"],
    })),
  );
  const picture = join(root, "apps/media-factory/test/fixtures/pictures/ink/picture");
  const look = JSON.parse(await readFile(join(picture, "look.json"), "utf8"));
  const files: Record<string, string> = {};
  // Spread issue 3043's 2 MiB over the pieces, below the factory's per-piece limit.
  const paths = Object.values<string>(look.pieces);
  const bytes = Math.ceil((2 * 1024 * 1024 * 3) / 4 / paths.length);
  for (const path of paths) {
    const svg = path.startsWith("pieces/place-")
      ? '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="110"><rect width="200" height="110" fill="#17ab65"/></svg>'
      : await readFile(join(picture, path), "utf8");
    files[path] = Buffer.from(svg.padEnd(bytes)).toString("base64");
  }
  const style = JSON.stringify({ look, files });
  expect(Buffer.byteLength(style)).toBeGreaterThanOrEqual(2 * 1024 * 1024);
  await writeFile(join(cwd, "style.json"), style);
  await writeFile(
    join(cwd, "invalid.json"),
    JSON.stringify({ look: { ...look, font: "missing.ttf" }, files }),
  );
  for (const launch of [
    [join(root, "scripts/dev-world.mjs")],
    ["node_modules/.bin/clockgrove", "dev"],
  ]) {
    await expect(
      promisify(execFile)(
        process.execPath,
        [...launch, "--ephemeral", "--pack", "pack", "--media-file", "invalid.json"],
        { cwd, env },
      ),
    ).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining(
        'look.json font "missing.ttf": cannot read a single outline font\n',
      ),
    });
    const world = spawn(
      process.execPath,
      [...launch, "--ephemeral", "--port", "0", "--pack", "pack", "--media-file", "style.json"],
      { cwd, env },
    );
    const closed = once(world, "close");
    let errors = "";
    world.stderr.setEncoding("utf8").on("data", (chunk) => {
      errors += chunk;
    });
    const client = new Client({ name: "local-style", version: "1.0.0" });
    try {
      const lines = createInterface({ input: world.stdout });
      const { value } = await lines[Symbol.asyncIterator]().next();
      if (!value) throw new Error(errors || "World stopped before ready");
      await client.connect(
        new StreamableHTTPClientTransport(new URL("/mcp", JSON.parse(value).origin)),
      );
      const joinResult = await client.callTool({ name: "play_join", arguments: {} });
      const first = joinResult.content[0];
      if (first?.type !== "text") throw new Error("Expected join answer");
      const { token } = JSON.parse(first.text);
      // A slow machine answers before the picture is drawn; looking again collects it.
      const image = await vi.waitFor(
        async () => {
          const result = await client.callTool({
            name: "play_look",
            arguments: { token, turnMedia: "pictures", presents: "pictures" },
          });
          const drawn = result.content.find((part) => part.type === "image");
          if (!drawn) throw new Error("No picture from " + launch[0]);
          return drawn;
        },
        { timeout: 30_000, interval: 500 },
      );
      const png = sharp(Buffer.from(image.data, "base64"));
      expect(await png.metadata()).toMatchObject({ format: "png", width: 640, height: 488 });
      // Bare tile left of the centre of Lighthouse hall in the ink map.
      const pixel = await png
        .extract({ left: 230, top: 270, width: 1, height: 1 })
        .removeAlpha()
        .raw()
        .toBuffer();
      expect([...pixel]).toEqual([23, 171, 101]);
    } finally {
      world.kill("SIGTERM");
      await client.close();
      await closed;
    }
  }
});
