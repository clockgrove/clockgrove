import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const name = "@clockgrove/media-factory";

/** @param {string} toolchain Path to the packed CLI's manifest. */
export async function resolveMediaFactory(toolchain) {
  const { clockgroveRevision: revision, clockgroveMediaVersion: version } = JSON.parse(
    await readFile(toolchain, "utf8"),
  );
  if (!/^[a-f0-9]{40}$/u.test(revision) || !/^\d+\.\d+\.\d+$/u.test(version))
    throw new Error("Missing Clockgrove media release information");
  const spec = name + "@" + version;
  const repair = "npm install --save-dev --save-exact " + spec;
  /** @param {string} directory */
  async function checked(directory) {
    const folder = join(directory, "node_modules", name);
    const command = join(folder, "clockgrove-media.mjs");
    const message = `Expected ${spec} from engine ${revision}. Run: ${repair}`;
    let manifest;
    try {
      manifest = JSON.parse(await readFile(join(folder, "package.json"), "utf8"));
    } catch {
      throw new Error(message);
    }
    if (
      manifest?.name !== name ||
      manifest.version !== version ||
      manifest.clockgroveRevision !== revision ||
      !existsSync(command)
    )
      throw new Error(message);
    return command;
  }
  const project = process.cwd();
  if (existsSync(join(project, "node_modules", name))) return checked(project);
  const cache = resolve(
    process.env.XDG_CACHE_HOME || join(homedir(), ".cache"),
    "clockgrove",
    "media",
  );
  const target = join(cache, revision, version);
  if (!existsSync(target)) {
    await mkdir(join(cache, revision), { recursive: true });
    const stage = await mkdtemp(target + "-");
    try {
      // npm runs outside the world. Never pass a gateway key or run dependency scripts.
      const { PATH, HOME, npm_config_registry, npm_config_cache, SystemRoot } = process.env;
      try {
        await promisify(execFile)(
          "npm",
          [
            "install",
            "--prefix",
            stage,
            "--ignore-scripts",
            "--no-fund",
            "--no-audit",
            "--include=optional",
            "--no-package-lock",
            spec,
          ],
          { cwd: stage, env: { PATH, HOME, npm_config_registry, npm_config_cache, SystemRoot } },
        );
      } catch {
        throw new Error(`Could not install ${spec}. Run: ${repair}`);
      }
      await checked(stage);
      try {
        await rename(stage, target);
      } catch (error) {
        // Another launcher may have finished the same installation first.
        if (!existsSync(target)) throw error;
      }
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }
  return checked(target);
}
