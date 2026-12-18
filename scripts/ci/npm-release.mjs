import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const client = "@clockgrove/client";
const tools = "clockgrove";
const generator = "create-clockgrove";
const registry = "https://registry.npmjs.org";
const stable = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;

export function isNewRelease(version, versions) {
  assert.match(version, stable);
  return Object.keys(versions).every(
    (published) =>
      !stable.test(published) || version.localeCompare(published, "en", { numeric: true }) > 0,
  );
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

async function digest(file) {
  return createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
}

async function verify(file, name, version, scratch, toolchain) {
  const checksum = `${await digest(file)}  ${basename(file)}\n`;
  assert.equal(await readFile(`${file}.sha256`, "utf8"), checksum);
  const manifest = JSON.parse(
    execFileSync("tar", ["-xzOf", file, "package/package.json"], { encoding: "utf8" }),
  );
  assert.equal(manifest.name, name);
  assert.equal(manifest.version, version);
  assert.equal(manifest.private, undefined);
  assert.equal(manifest.repository.url, "git+https://github.com/clockgrove/clockgrove.git");
  if (name === generator) {
    execFileSync("tar", ["-xzf", file, "-C", scratch, "package/toolchain.tgz"]);
    assert.equal(
      await digest(join(scratch, "package/toolchain.tgz")),
      await digest(toolchain),
      "The generator must embed the exact toolchain published on npm",
    );
  }
  return manifest;
}

function publishedToolchain(version, scratch) {
  const archive = execFileSync(
    "npm",
    ["pack", `${tools}@${version}`, "--silent", "--ignore-scripts", "--registry", registry],
    { cwd: scratch, encoding: "utf8" },
  ).trim();
  return join(scratch, archive);
}

async function release(mode, output, scratch) {
  const preview = mode === "dry-run";
  const publishing = mode === "publish";
  // The publish job intentionally runs without workspace dependencies.
  const pages = preview ? await import("./npm-pages.mjs") : undefined;
  const commands = new Set();
  let ready = false;
  let toolchain;
  let toolVersion;
  for (const [name, directory] of [
    [client, "packages/client"],
    [tools, "packages/world-toolchain"],
    [generator, "packages/create-clockgrove"],
  ]) {
    const source = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
    assert.equal(source.name, name);
    const version = source.version;
    assert.match(version, stable);
    if (name === tools) toolVersion = version;
    const file = join(output, `${name.replace("@", "").replace("/", "-")}-${version}.tgz`);
    if (publishing && !existsSync(file)) continue;
    if (!preview && !isNewRelease(version, await publishedVersions(name))) {
      console.log(`Skipping ${name}@${version}: no version increase`);
      continue;
    }
    // A generator-only release must preserve the registry digest in generated lockfiles.
    if (name === generator) toolchain ??= publishedToolchain(toolVersion, scratch);
    if (!publishing) {
      execFileSync(
        process.execPath,
        [join(directory, "release/pack.mjs"), output, ...(name === generator ? [toolchain] : [])],
        { stdio: "inherit" },
      );
      if (name === generator) {
        await writeFile(`${file}.sha256`, `${await digest(file)}  ${basename(file)}\n`);
      }
      if (name === client)
        execFileSync(process.execPath, ["packages/client/release/verify.mjs", file], {
          stdio: "inherit",
        });
    }
    const manifest = await verify(file, name, version, scratch, toolchain);
    if (pages) {
      pages.checkPage(file, directory, source, manifest);
      for (const command of Object.keys(manifest.bin ?? {})) {
        assert.ok(!commands.has(command), `Duplicate npm command: ${command}`);
        commands.add(command);
      }
      if (name === generator) pages.checkGlobalInstall(scratch, toolchain, file);
    }
    if (name === client && !preview)
      execFileSync(process.execPath, ["packages/client/release/check.mjs", file], {
        stdio: "inherit",
      });
    if (name === tools) toolchain = file;
    if (preview || publishing) {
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
    ready = true;
  }
  if (mode === "build" && ready) await appendFile(process.env.GITHUB_OUTPUT, "ready=true\n");
}

if (import.meta.main) {
  const [mode, directory] = process.argv.slice(2);
  assert.ok(["dry-run", "build", "publish"].includes(mode) && directory);
  const output = resolve(directory);
  if (mode !== "publish") await mkdir(output, { recursive: true });
  const scratch = await mkdtemp(join(tmpdir(), "npm-release-"));
  try {
    await release(mode, output, scratch);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
