import { execFileSync } from "node:child_process";
import { readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertNoSecretValues, shownValue } from "../check-secrets.mjs";

// Node built-ins only at load: the release workflow's admission and selection steps import this
// module on a fresh checkout with no dependencies installed. The Zod schema is loaded only to
// validate an environment.
const root = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

// Clockgrove's no-account modes; their files stay in infra/environments/, never in a world.
export const reservedEnvironments = ["local", "ci"];
// A world's environment name: lower-case letters and digits in runs joined by single hyphens, so
// it holds no `--` and ends in no `-`, the boundary of the resource prefix below.
export const environmentName = /^(?=.{1,31}$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
const commit = /^[0-9a-f]{40}$/;

// The pack SDK's world identity (packages/world-pack-sdk/src/validation/shape.ts, IDENTITY) and
// version (SEMVER): every id the SDK accepts is a world the deploy can name.
const worldId = /^[a-z][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)+$/u;
const packVersion = /^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/u;
// A slug is lower-case letters and digits in runs joined by single hyphens: no `--`, no outer `-`.
export const slugShape = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

// A world's slug names its state namespace and prefixes its resources, and is one-to-one with the
// id. An id of one plain namespace and a name (`clockgrove.test-world`) keeps its words: the `.`
// becomes `-` (`clockgrove-test-world`), and the namespace has no hyphen, so the first `-` marks
// it. Any other id is escaped behind a leading `0`, which no plain slug has: letters stay, `.`
// becomes `-`, a digit d becomes `0d` and a hyphen `0x` (`acme.red--fox` is `0acme-red0x0xfox`).
const plainId = /^[a-z][a-z0-9]*\.[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const escapeCharacter = (character) =>
  character === "."
    ? "-"
    : character === "-"
      ? "0x"
      : /[0-9]/u.test(character)
        ? `0${character}`
        : character;

// The world's id from its slug, the inverse of worldSlug; undefined for no slug.
export function worldIdOf(slug) {
  if (typeof slug !== "string" || !slugShape.test(slug)) return undefined;
  if (!slug.startsWith("0")) {
    const at = slug.indexOf("-");
    return at < 0 ? undefined : `${slug.slice(0, at)}.${slug.slice(at + 1)}`;
  }
  let id = "";
  for (let index = 1; index < slug.length; index += 1) {
    const character = slug[index];
    if (character === "-") id += ".";
    else if (character !== "0") id += character;
    else {
      const next = slug[(index += 1)];
      if (next === "x") id += "-";
      else if (next !== undefined && /[0-9]/u.test(next)) id += next;
      else return undefined;
    }
  }
  return id;
}

// A manifest's metadata, refused by field and never quoted: a value pasted there by mistake may be
// a credential.
function screen(value, field, shape, rule) {
  if (typeof value !== "string" || !shape.test(value))
    throw new Error(`manifest.json's ${field} is not ${rule}; its value is withheld`);
  assertNoSecretValues(value, `manifest.json's ${field}`);
  return value;
}

export function worldSlug(id) {
  screen(id, "id", worldId, "a world id the pack SDK accepts");
  const slug = plainId.test(id)
    ? id.replace(".", "-")
    : `0${[...id].map(escapeCharacter).join("")}`;
  // The slug names only this id: decoding it gives the id back.
  if (!slugShape.test(slug) || worldIdOf(slug) !== id)
    throw new Error("manifest.json's id has no one-to-one slug; its value is withheld");
  return slug;
}

// Every name a deploy owns starts with this prefix, unique to the (world, environment) pair so two
// worlds in one account never share a resource. Neither a world's slug nor its environment name
// holds `--` or ends in `-`, so `--` closes each: no pair's prefix begins another's (`acme.harbour`
// with `blue-staging` is `clockgrove-acme-harbour--blue-staging--`, `acme.harbour-blue` with
// `staging` is `clockgrove-acme-harbour-blue--staging--`). Clockgrove's no-account `local` and `ci`
// have no world. infra/opentofu/main.tf builds the same prefix.
export const resourcePrefix = (world, environment) =>
  world === undefined ? `clockgrove-${environment}-` : `clockgrove-${world}--${environment}--`;

// The AI Gateway's id is the one name Cloudflare refuses with `--` in it (its API's id pattern is
// `^[a-z0-9_]+(?:-[a-z0-9_]+)*$`, at most 64 characters; code 7001, "not valid ID format"), so it
// takes this prefix instead: `_` closes the slug and the environment name, which hold none
// (`clockgrove-clockgrove-test-world_staging_`). It is as unique to the pair as resourcePrefix and,
// shorter by two characters, within every limit that prefix meets.
export const gatewayPrefix = (world, environment) =>
  world === undefined ? resourcePrefix(world, environment) : `clockgrove-${world}_${environment}_`;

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

// `commit`, when given, is the Clockgrove commit being deployed (a trusted admission step reads the
// world from a checkout at another commit); by default it is this checkout's HEAD.
export async function readWorld(directory, { commit: deployed } = {}) {
  const absolute = path.resolve(directory);
  const manifestFile = path.join(absolute, "manifest.json");
  const manifest = parseJsonFile(await readFile(manifestFile, "utf8"), manifestFile);
  // Both are checked before any message or report names them.
  const slug = worldSlug(manifest.id);
  screen(manifest.version, "version", packVersion, "a pack version (major.minor.patch)");
  let pin;
  try {
    pin = (await readFile(path.join(absolute, "CLOCKGROVE_COMMIT"), "utf8")).replace(/\n$/, "");
  } catch (error) {
    if (!absent(error)) throw error;
    // A world inside the Clockgrove checkout, such as worlds/fixture, is pinned to the checkout itself.
    const relative = path.relative(root, absolute);
    if (relative.startsWith("..") || path.isAbsolute(relative))
      throw new Error(`${absolute}: no CLOCKGROVE_COMMIT pin`);
    pin = deployed ?? head();
  }
  if (!commit.test(pin))
    throw new Error(
      `${absolute}: CLOCKGROVE_COMMIT must hold one 40-character lowercase hex commit`,
    );
  if (deployed !== undefined) {
    if (pin !== deployed)
      throw new Error(`${manifest.id} pins Clockgrove ${pin} but the candidate is ${deployed}`);
  } else {
    const checkout = head();
    if (pin !== checkout)
      throw new Error(
        `${manifest.id} pins Clockgrove ${pin} but the checkout is ${checkout}; check Clockgrove out at the pinned commit`,
      );
  }
  return {
    directory: absolute,
    id: manifest.id,
    slug,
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
    throw new Error(
      `${world.id}: ${shownValue(name)} is no world environment name (${environmentName})`,
    );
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
  // The Worker, its bindings and its workflows are the ones the environment declares, under the
  // pair's prefix and Cloudflare's name limit, before anything reads them to deploy or retire.
  if (validate) {
    const { checkWorldWrangler } = await import("../../infra/check-configuration.mjs");
    await checkWorldWrangler(world, config, wrangler, files.wrangler);
  }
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

// A world directory a caller of the reusable deploy names, relative to its repository's checkout:
// `.` or a normalized relative path (no `.` or `..` segment, no leading, doubled or trailing
// slash). Each directory then has one spelling, which keys the deploy's concurrency group, and lies
// inside that checkout, so a caller never reaches Clockgrove's checkout and its in-repository pin.
const worldInput = /^(?:\.|[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*)$/u;

// Returns the admitted directory as `checkout`/`input`; refuses any other spelling, and a path any
// of whose components is a symbolic link: its real path must be the literal one, so every admitted
// spelling names the world's one real directory, inside `checkout`.
export async function admittedWorldDirectory(input, checkout) {
  if (typeof input !== "string" || !worldInput.test(input))
    throw new Error(
      `deployment admission: world ${shownValue(input)} must be "." or a normalized relative directory`,
    );
  const directory = input === "." ? checkout : path.posix.join(checkout, input);
  let base;
  let resolved;
  try {
    [base, resolved] = await Promise.all([realpath(checkout), realpath(directory)]);
  } catch (error) {
    if (absent(error)) throw new Error(`deployment admission: world ${input} not found`);
    throw error;
  }
  if (resolved !== (input === "." ? base : path.join(base, input)))
    throw new Error(`deployment admission: world ${input} passes through a symbolic link`);
  return directory;
}
