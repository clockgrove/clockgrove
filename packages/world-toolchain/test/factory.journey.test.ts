// test-tier: 1
// test-seconds: 20
// test-claim: Installed world dev fetches its matching factory on demand, draws a turn and refuses another revision.
// test-reason: Requires npm archives, a native codec, PostgreSQL and workerd.
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, realpathSync } from "node:fs";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { installRuntime } from "./installed-runtime.js";

const root = resolve(import.meta.dirname, "../../..");
const name = "@clockgrove/media-factory";

// Serve only real tarballs. npm chooses the optional Sharp packages for this platform.
async function registry(cwd: string) {
  const routes = new Map<string, string | Buffer>();
  const server = createServer((req, res) => {
    const file = routes.get(decodeURIComponent(req.url!));
    res.writeHead(file ? 200 : 404).end(file);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => {
    server.close();
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing registry port");
  const url = "http://127.0.0.1:" + address.port;
  async function serve(file: string) {
    const manifest = JSON.parse(
      execFileSync("tar", ["-xzOf", file, "package/package.json"], { encoding: "utf8" }),
    );
    const { name, version } = manifest;
    const path = "/" + name + ".tgz";
    const bytes = await readFile(file);
    routes.set(path, bytes);
    manifest.dist = { tarball: url + path, shasum: createHash("sha1").update(bytes).digest("hex") };
    routes.set(
      "/" + name,
      JSON.stringify({ name, versions: { [version]: manifest }, "dist-tags": { latest: version } }),
    );
    return manifest;
  }
  const archive = (
    await promisify(execFile)(
      process.execPath,
      [join(root, "scripts/ci/media-factory-pack.mjs"), cwd],
      { cwd, encoding: "utf8" },
    )
  ).stdout.trim();
  const manifest = await serve(archive);
  const sharp = realpathSync(join(root, "apps/media-factory/node_modules/sharp/package.json"));
  for (const dep of Object.keys(manifest.optionalDependencies)) {
    const folder = createRequire(sharp)
      .resolve.paths(dep)
      ?.map((base) => join(base, dep))
      .find(existsSync);
    if (!folder) continue;
    const packed = execFileSync(
      "npm",
      ["pack", realpathSync(folder), "--ignore-scripts", "--offline", "--silent"],
      { cwd, encoding: "utf8" },
    );
    await serve(join(cwd, packed.trim()));
  }
  return url;
}

it("draws a private turn with the release factory and refuses a different engine", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "factory-world-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const [options, registryUrl] = await Promise.all([installRuntime(cwd), registry(cwd)]);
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
    game: { win: { kind: "moved", spaceId: (await json(path)).entrySpaceId } },
    allowedMedia: ["picture"],
    guestMedia: ["picture"],
  });
  visitors.sha256 = createHash("sha256").update(policy).digest("hex");
  await writeFile(join(cwd, path), policy);
  await writeFile(join(pack, "manifest.json"), JSON.stringify(manifest));
  const env = {
    ...options.env,
    WORLD_MEDIA: "{}",
    VERCEL_AI_GATEWAY_API_KEY: "",
    XDG_CACHE_HOME: cwd,
    npm_config_cache: join(cwd, "cache"),
    npm_config_registry: registryUrl,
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
  try {
    const { value } = await createInterface({ input: world.stdout })[Symbol.asyncIterator]().next();
    if (!value) throw new Error(logs);
    const { origin } = JSON.parse(value);
    const post = async (route: string, body: object, token?: string) => {
      const response = await fetch(origin + "/v1/private-games" + route, {
        method: "POST",
        body: JSON.stringify(body),
        headers: token ? { authorization: "Bearer " + token } : {},
      });
      const text = await response.text();
      expect(response.status, text).toBe(200);
      return JSON.parse(text);
    };
    const { answer, token } = await post("", {});
    const { content } = await post(
      "/" + answer.gameId + "/media/turn",
      { turnMedia: "pictures", presents: "pictures" },
      token,
    );
    expect(content[0].text).toContain("Lighthouse hall");
    expect(content[1].mimeType).toBe("image/png");
    expect(Buffer.from(content[1].data, "base64").subarray(0, 8).toString("hex")).toBe(
      "89504e470d0a1a0a",
    );
  } finally {
    world.kill();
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
