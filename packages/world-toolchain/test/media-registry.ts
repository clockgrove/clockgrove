import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { onTestFinished } from "vitest";

const root = resolve(import.meta.dirname, "../../..");

// Serve only real tarballs. npm chooses the optional Sharp packages for this platform.
export async function mediaRegistry(cwd: string) {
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
  return {
    XDG_CACHE_HOME: cwd,
    npm_config_cache: join(cwd, "cache"),
    npm_config_registry: url,
  };
}
