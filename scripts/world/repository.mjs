import { execFileSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { environmentSchema, secretSchema } from "../../infra/environment-schema.ts";
import { root } from "../ci/evidence.mjs";

// Clockgrove's no-account modes; their files stay in infra/environments/, never in a world.
export const reservedEnvironments = ["local", "ci"];
const environmentName = /^[a-z][a-z0-9-]{0,30}$/;
const commit = /^[0-9a-f]{40}$/;

const head = () =>
  execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();

const absent = (error) => error?.code === "ENOENT";

export async function readWorld(directory) {
  const absolute = path.resolve(directory);
  const manifest = JSON.parse(await readFile(path.join(absolute, "manifest.json"), "utf8"));
  if (typeof manifest.id !== "string" || typeof manifest.version !== "string")
    throw new Error(`${absolute}: manifest.json names no world id and version`);
  let pin;
  try {
    pin = (await readFile(path.join(absolute, "CLOCKGROVE_COMMIT"), "utf8")).replace(/\n$/, "");
  } catch (error) {
    if (!absent(error)) throw error;
    // A world inside the Clockgrove checkout, such as worlds/fixture, is pinned to the checkout itself.
    const relative = path.relative(root, absolute);
    if (relative.startsWith("..") || path.isAbsolute(relative))
      throw new Error(`${absolute}: no CLOCKGROVE_COMMIT pin`);
    pin = head();
  }
  if (!commit.test(pin))
    throw new Error(
      `${absolute}: CLOCKGROVE_COMMIT must hold one 40-character lowercase hex commit`,
    );
  const checkout = head();
  if (pin !== checkout)
    throw new Error(
      `${manifest.id} pins Clockgrove ${pin} but the checkout is ${checkout}; check Clockgrove out at the pinned commit`,
    );
  return {
    directory: absolute,
    id: manifest.id,
    packVersion: manifest.version,
    clockgroveCommit: pin,
  };
}

export async function readWorldEnvironment(world, name) {
  if (reservedEnvironments.includes(name))
    throw new Error(`${world.id}: ${name} is Clockgrove's environment, not a world's`);
  if (typeof name !== "string" || !environmentName.test(name))
    throw new Error(`${world.id}: ${name} is no environment name (${environmentName})`);
  const files = {
    config: `deploy/environments/${name}.json`,
    secrets: `deploy/environments/${name}.secrets.json`,
    wrangler: `deploy/wrangler/${name}.json`,
  };
  const read = async (file) => {
    try {
      return JSON.parse(await readFile(path.join(world.directory, file), "utf8"));
    } catch (error) {
      if (absent(error)) throw new Error(`${world.id}: no ${name} environment (${file})`);
      throw error;
    }
  };
  const config = environmentSchema.parse(await read(files.config));
  const secrets = secretSchema.parse(await read(files.secrets));
  const wrangler = await read(files.wrangler);
  if (config.environment !== name || secrets.environment !== name)
    throw new Error(
      `${world.id}: ${files.config} and ${files.secrets} must declare environment ${name}`,
    );
  return { name, config, secrets, wrangler, files };
}

export async function worldEnvironments(world) {
  let entries;
  try {
    entries = await readdir(path.join(world.directory, "deploy/environments"));
  } catch (error) {
    if (absent(error)) return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.endsWith(".json") && !entry.endsWith(".secrets.json"))
    .map((entry) => entry.slice(0, -".json".length))
    .sort();
}
