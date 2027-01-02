// Releases the public npm packages from main (docs/runbooks/release.md).
//   build <dir> [release]  pack each package, keep those whose contents differ from npm's latest release,
//                  give each the next version and record them in <dir>/release.json
//   publish <dir>  verify and publish what build recorded, then wait until npm serves it
//   dry-run <dir>  pack at the source versions and preview each npm publish (pull requests)
//   dry-run <dir> <release>  preview the actual build selection without setting publish outputs
// Only this script sets released versions; the source manifests keep 0.0.0.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const client = "@clockgrove/client";
const factory = "@clockgrove/media-factory";
const tools = "clockgrove";
const generator = "create-clockgrove";
/** Release order: the generator embeds the toolchain, so the toolchain is decided first. */
const PACKAGES = [
  [client, "packages/client"],
  [factory, "apps/media-factory"],
  [tools, "packages/world-toolchain"],
  [generator, "packages/create-clockgrove"],
];
const registry = "https://registry.npmjs.org";
const stable = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
const compare = (a, b) => a.localeCompare(b, "en", { numeric: true });

export function isNewRelease(version, versions) {
  assert.match(version, stable);
  return Object.keys(versions).every(
    (published) => !stable.test(published) || compare(version, published) > 0,
  );
}

/** The highest stable version on npm, or undefined before the first release. */
export function latestRelease(versions) {
  return Object.keys(versions)
    .filter((version) => stable.test(version))
    .sort(compare)
    .at(-1);
}

/** A single maintainer classification covers the largest change in the release. */
export function nextRelease(versions, release = "auto") {
  const latest = latestRelease(versions);
  const [major, minor, patch] = (latest ?? "0.0.0").split(".").map(Number);
  if (major === 0) {
    if (release === "1.0.0") return release;
    assert.equal(release, "auto", "Before 1.0 use auto or request 1.0.0");
    return `0.${minor + 1}.0`;
  }
  switch (release) {
    case "major":
      return `${major + 1}.0.0`;
    case "minor":
      return `${major}.${minor + 1}.0`;
    case "patch":
      return `${major}.${minor}.${patch + 1}`;
    default:
      throw new Error(`${latest}: choose major, minor or patch`);
  }
}

export function registryPackageUrl(name) {
  return `${registry}/${encodeURIComponent(name)}`;
}

async function publishedVersions(name) {
  const response = await fetch(registryPackageUrl(name), {
    headers: { accept: "application/vnd.npm.install-v1+json" },
  });
  if (response.status === 404) return {};
  assert.equal(response.status, 200, `Cannot read ${name} from npm: ${response.status}`);
  const result = await response.json();
  assert.equal(result.name, name);
  assert.ok(
    result.versions && typeof result.versions === "object" && !Array.isArray(result.versions),
  );
  return result.versions;
}

/**
 * Waits until npm lists a version it accepted and serves its archive, which can come minutes later.
 * A read that fails is asked again: the version is out.
 */
export async function untilServed(name, version, delayMs = 15_000) {
  for (;;) {
    const served = await publishedVersions(name)
      .then(async (versions) => {
        const archive = versions[version]?.dist.tarball;
        return Boolean(archive) && (await fetch(archive, { method: "HEAD" })).ok;
      })
      .catch((error) => {
        console.log(`npm did not answer: ${error.cause?.message ?? error.message}`);
        return false;
      });
    if (served) break;
    console.log(`Waiting for npm to serve ${name}@${version}`);
    await sleep(delayMs);
  }
  console.log(`npm serves ${name}@${version}`);
}

async function digest(file) {
  return createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
}

const archiveName = (name, version) => `${name.replace("@", "").replace("/", "-")}-${version}.tgz`;

function manifestOf(file) {
  return JSON.parse(
    execFileSync("tar", ["-xzOf", file, "package/package.json"], { encoding: "utf8" }),
  );
}

/** Downloads a published archive into its own new directory under scratch. */
async function publishedArchive(name, version, scratch) {
  const directory = join(scratch, `npm-${archiveName(name, version)}`);
  await mkdir(directory, { recursive: true });
  const archive = execFileSync(
    "npm",
    ["pack", `${name}@${version}`, "--silent", "--ignore-scripts", "--registry", registry],
    { cwd: directory, encoding: "utf8" },
  ).trim();
  return join(directory, archive);
}

async function files(directory) {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(directory, join(entry.parentPath, entry.name)))
    .sort();
}

/**
 * Whether two archives hold the same release apart from what each release stamps: the version
 * and the toolchain's source revision in the top manifest. Nested archives compare by contents,
 * since npm versions order their entries differently. Exported for its regression test.
 */
export async function sameContents(left, right, scratch, stamped = true, paired = false) {
  const trees = [];
  for (const archive of [left, right]) {
    const directory = await mkdtemp(join(scratch, "contents-"));
    execFileSync("tar", ["-xzf", archive, "-C", directory]);
    trees.push(directory);
  }
  const [a, b] = await Promise.all(trees.map(files));
  if (JSON.stringify(a) !== JSON.stringify(b)) return false;
  for (const path of a) {
    const [x, y] = trees.map((tree) => join(tree, path));
    if (path.endsWith(".tgz")) {
      if (!(await sameContents(x, y, scratch, false))) return false;
      continue;
    }
    const [p, q] = await Promise.all([readFile(x), readFile(y)]);
    if (stamped && path === "package/package.json") {
      const [m, n] = [p, q].map((text) => {
        const { version, clockgroveRevision, ...rest } = JSON.parse(text);
        // Only disregard the pin when both the current and previous pairs were checked.
        if (paired) delete rest.clockgroveMediaVersion;
        return JSON.stringify(rest);
      });
      if (m !== n) return false;
    } else if (!p.equals(q)) return false;
  }
  return true;
}

/** Sets the version in the checkout's manifest; the build job's checkout is discarded after. */
async function stamp(directory, version) {
  const file = join(directory, "package.json");
  const manifest = JSON.parse(await readFile(file, "utf8"));
  manifest.version = version;
  await writeFile(file, `${JSON.stringify(manifest, null, 2)}\n`);
}

function pack(name, directory, output, toolchain) {
  execFileSync(
    process.execPath,
    [
      name === factory ? "scripts/ci/media-factory-pack.mjs" : join(directory, "release/pack.mjs"),
      output,
      ...(name === generator ? [toolchain] : []),
    ],
    { stdio: "inherit" },
  );
}

function matchesFactory(cli, media) {
  const { clockgroveRevision, clockgroveMediaVersion } = manifestOf(cli);
  const manifest = manifestOf(media);
  return (
    manifest.name === factory &&
    manifest.version === clockgroveMediaVersion &&
    /^[0-9a-f]{40}$/u.test(clockgroveRevision) &&
    manifest.clockgroveRevision === clockgroveRevision
  );
}

async function verify(file, name, version, toolchain, media) {
  const checksum = `${await digest(file)}  ${basename(file)}\n`;
  assert.equal(await readFile(`${file}.sha256`, "utf8"), checksum);
  const manifest = manifestOf(file);
  assert.equal(manifest.name, name);
  assert.equal(manifest.version, version);
  assert.equal(manifest.private, undefined);
  assert.equal(manifest.repository.url, "git+https://github.com/clockgrove/clockgrove.git");
  if (name === tools)
    assert.ok(media && matchesFactory(file, media), "The toolchain requires its engine's factory");
  if (name === generator) {
    assert.equal(manifest.dependencies[tools], manifestOf(toolchain).version);
    assert.equal(
      createHash("sha256")
        .update(
          execFileSync("tar", ["-xzOf", file, "package/toolchain.tgz"], {
            maxBuffer: 1024 * 1024 * 1024,
          }),
        )
        .digest("hex"),
      await digest(toolchain),
      "The generator must embed the exact toolchain published on npm",
    );
  }
  return manifest;
}

function npmPublish(file, preview) {
  execFileSync(
    "npm",
    [
      "publish",
      ...(preview ? ["--dry-run", "--offline"] : ["--provenance"]),
      "--access",
      "public",
      "--ignore-scripts",
      "--registry",
      registry,
      file,
    ],
    { stdio: "inherit" },
  );
}

async function dryRun(output) {
  let toolchain;
  let media;
  for (const [name, directory] of PACKAGES) {
    const { version } = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
    const file = join(output, archiveName(name, version));
    pack(name, directory, output, toolchain);
    if (name === generator)
      await writeFile(`${file}.sha256`, `${await digest(file)}  ${basename(file)}\n`);
    if (name === client)
      execFileSync(process.execPath, ["packages/client/release/verify.mjs", file], {
        stdio: "inherit",
      });
    const manifest = await verify(file, name, version, toolchain, media);
    // The publish job receives only the verified archives and installs no dependencies.
    const { checkPage } = await import("./npm-page.mjs");
    checkPage(file, manifest, directory);
    if (name === client) execFileSync("node_modules/.bin/attw", [file], { stdio: "inherit" });
    if (name === factory) media = file;
    if (name === tools) toolchain = file;
    npmPublish(file, true);
  }
}

async function build(output, scratch, release, preview) {
  // Validate the entire registry snapshot before stamping even the first package.
  const candidates = await Promise.all(
    PACKAGES.map(async ([name, directory]) => {
      const versions = await publishedVersions(name);
      return {
        name,
        directory,
        latest: latestRelease(versions),
        version: nextRelease(versions, release),
      };
    }),
  );
  const staged = [];
  let previousMedia;
  let toolchain;
  let media;
  for (const { name, directory, latest, version } of candidates) {
    await stamp(directory, version);
    const file = join(output, archiveName(name, version));
    pack(name, directory, output, toolchain);
    if (name === generator)
      await writeFile(`${file}.sha256`, `${await digest(file)}  ${basename(file)}\n`);
    const previous =
      release !== "1.0.0" && latest && (await publishedArchive(name, latest, scratch));
    // Decide the factory and CLI together. A change in either needs both stamped
    // from this HEAD, even when the two npm version sequences differ.
    if (name === factory) {
      await verify(file, name, version, toolchain, media);
      media = file;
      previousMedia = previous;
      continue;
    }
    const pair = name === tools;
    const unchanged =
      previous &&
      (!pair ||
        (previousMedia &&
          matchesFactory(previous, previousMedia) &&
          matchesFactory(file, media) &&
          (await sameContents(media, previousMedia, scratch)))) &&
      (await sameContents(file, previous, scratch, true, pair));
    if (unchanged) {
      console.log(`${name}@${latest} on npm already holds this build`);
      await stamp(directory, latest);
      if (pair) {
        toolchain = previous;
        await stamp("apps/media-factory", manifestOf(previousMedia).version);
      }
      for (const unused of pair ? [file, media] : [file]) {
        await rm(unused);
        await rm(`${unused}.sha256`);
      }
      continue;
    }
    if (pair)
      staged.push({ name: factory, version: manifestOf(media).version, file: basename(media) });
    if (name === client) {
      execFileSync(process.execPath, ["packages/client/release/verify.mjs", file], {
        stdio: "inherit",
      });
      execFileSync(process.execPath, ["packages/client/release/check.mjs", file], {
        stdio: "inherit",
      });
    }
    await verify(file, name, version, toolchain, media);
    if (name === tools) toolchain = file;
    console.log(`${name}@${version} will be published (npm's latest is ${latest ?? "none"})`);
    staged.push({ name, version, file: basename(file) });
  }
  if (preview) {
    console.log("Dry run:", JSON.stringify(staged, null, 2));
    return;
  }
  await writeFile(join(output, "release.json"), `${JSON.stringify(staged, null, 2)}\n`);
  if (staged.length) await appendFile(process.env.GITHUB_OUTPUT, "ready=true\n");
}

async function publish(output, scratch) {
  const staged = JSON.parse(await readFile(join(output, "release.json"), "utf8"));
  assert.ok(staged.length > 0);
  let toolchain;
  let media;
  for (const { name, version, file: archive } of staged) {
    assert.ok(
      PACKAGES.some(([known]) => known === name),
      `${name} is not released here`,
    );
    const file = join(output, archive);
    if (name === generator)
      toolchain ??= await publishedArchive(tools, manifestOf(file).dependencies[tools], scratch);
    await verify(file, name, version, toolchain, media);
    const versions = await publishedVersions(name);
    const resume = version === "1.0.0" && latestRelease(versions) === version;
    if (resume) {
      // A rerun downloads the original artifacts. Keep verified partners for later checks.
      const hash = createHash("sha512")
        .update(await readFile(file))
        .digest("base64");
      assert.equal(
        versions[version]?.dist?.integrity,
        `sha512-${hash}`,
        `${name}@${version} integrity mismatch`,
      );
    } else {
      assert.ok(isNewRelease(version, versions), `${name}@${version} is not new`);
    }
    if (name === client)
      execFileSync(process.execPath, ["packages/client/release/check.mjs", file], {
        stdio: "inherit",
      });
    if (!resume) npmPublish(file, false);
    if (name === factory) media = file;
    if (name === tools) toolchain = file;
  }
  // The next run's build reads npm; hold this run's concurrency group until npm serves every
  // version published here, so that build never decides against a stale listing.
  for (const { name, version } of staged) await untilServed(name, version);
}

if (import.meta.main) {
  const [mode, directory, release, ...extra] = process.argv.slice(2);
  assert.ok(
    !extra.length && !(mode === "publish" && release !== undefined),
    "Unexpected release arguments",
  );
  assert.ok(["dry-run", "build", "publish"].includes(mode) && directory);
  const output = resolve(directory);
  if (mode !== "publish") await mkdir(output, { recursive: true });
  const scratch = await mkdtemp(join(tmpdir(), "npm-release-"));
  try {
    if (mode === "publish") await publish(output, scratch);
    else if (mode === "build") await build(output, scratch, release, false);
    else if (release === undefined) await dryRun(output);
    else {
      const originals = await Promise.all(
        PACKAGES.map(async ([, directory]) => {
          const file = join(directory, "package.json");
          return [file, await readFile(file)];
        }),
      );
      try {
        await build(output, scratch, release, true);
      } finally {
        await Promise.all(originals.map(([file, contents]) => writeFile(file, contents)));
      }
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
