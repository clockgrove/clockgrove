import { execFileSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Node built-ins only at load: the release workflow's admission and selection steps import this
// module on a fresh checkout with no dependencies installed. The Zod schema is loaded only to
// validate an environment.
const root = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

// Clockgrove's no-account modes; their files stay in infra/environments/, never in a world.
export const reservedEnvironments = ["local", "ci"];
const environmentName = /^[a-z][a-z0-9-]{0,30}$/;
const commit = /^[0-9a-f]{40}$/;

// A world's slug names its state namespace and prefixes its resources: the manifest id with each `.`
// or `_` as `-`, so `clockgrove.test-world` becomes `clockgrove-test-world`. An id the slug would not
// identify up to that one mapping (upper case, another character, an empty or leading-digit segment)
// is refused rather than rewritten.
const worldId = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/u;
export function worldSlug(id) {
  if (typeof id !== "string" || !worldId.test(id))
    throw new Error(
      `${JSON.stringify(id)} is no world id a deploy can name: lower-case letters and digits, single . _ or - between them, starting with a letter`,
    );
  return id.replaceAll(/[._]/gu, "-");
}

const head = () =>
  execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();

const absent = (error) => error?.code === "ENOENT";

// JSON.parse's own error quotes the input; a world file may hold a secret pasted by mistake, so the
// diagnostic names only the file and the place it stopped.
export function parseJsonFile(text, file) {
  try {
    return JSON.parse(text);
  } catch (error) {
    const where = /position \d+(?: \(line \d+ column \d+\))?/u.exec(error?.message ?? "")?.[0];
    throw new Error(
      `${file} is not valid JSON${where ? ` at ${where}` : ""}; its contents are withheld`,
    );
  }
}

export async function readWorld(directory) {
  const absolute = path.resolve(directory);
  const manifestFile = path.join(absolute, "manifest.json");
  const manifest = parseJsonFile(await readFile(manifestFile, "utf8"), manifestFile);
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
    slug: worldSlug(manifest.id),
    packVersion: manifest.version,
    clockgroveCommit: pin,
  };
}

// The world's environment, its configuration and secret declaration validated by the schema;
// `validate: false` reads the files as they are, with no dependency loaded.
export async function readWorldEnvironment(world, name, { validate = true } = {}) {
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
      return parseJsonFile(await readFile(path.join(world.directory, file), "utf8"), file);
    } catch (error) {
      if (absent(error)) throw new Error(`${world.id}: no ${name} environment (${file})`);
      throw error;
    }
  };
  const schema = validate ? await import("../../infra/environment-schema.ts") : undefined;
  const config = schema
    ? schema.worldEnvironmentSchema(world.slug).parse(await read(files.config))
    : await read(files.config);
  const secrets = schema
    ? schema.secretSchema.parse(await read(files.secrets))
    : await read(files.secrets);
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
