#!/usr/bin/env node
// Verifies a packed @clockgrove/client: node packages/client/release/verify.mjs <tarball>
//
// 1. Its SHA-256 matches `<tarball>.sha256`, written by pack.mjs; on a mismatch it stops here.
// 2. It holds only package.json, README.md, LICENSE, dist JS and declarations and the two
//    realtime-projection golden files, byte-equal to the contract tests' fixtures; no test file,
//    TypeScript source, engine contract, `workspace:` reference, workspace import, build path or
//    monorepo source path.
// 3. Its manifest is public, has no dependencies or scripts, and names its licence, repository,
//    homepage, bugs and Node engines.
// 4. It installs, offline, into an empty project outside the workspace; TypeScript type-checks
//    release/consumer/client.ts and the README's example against the installed declarations
//    alone, and Node runs the consumer.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  allowedImport,
  ENGINE_CONTRACTS,
  importSpecifiers,
  npm,
  PACKAGE_NAME,
  RUNNER,
  tsc,
} from "./rules.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const tarball = process.argv[2] && resolve(process.argv[2]);
if (!tarball) {
  console.error("usage: node packages/client/release/verify.mjs <tarball>");
  process.exit(2);
}

const failures = [];
const fail = (message) => failures.push(message);
const work = await mkdtemp(join(tmpdir(), "clockgrove-client-verify-"));
try {
  await verify();
} finally {
  await rm(work, { recursive: true, force: true });
}
if (failures.length > 0) {
  for (const failure of failures) console.error(`verify: ${failure}`);
  process.exit(1);
}
console.log(`verified ${basename(tarball)}`);

async function verify() {
  const [expected, name] = (await readFile(`${tarball}.sha256`, "utf8")).trim().split(/\s+/u);
  const actual = createHash("sha256")
    .update(await readFile(tarball))
    .digest("hex");
  // A tarball that is not the one pack.mjs wrote is never unpacked or installed.
  if (name !== basename(tarball) || expected !== actual)
    return fail(`checksum ${actual} does not match ${basename(tarball)}.sha256`);

  const unpacked = join(work, "unpacked");
  await mkdir(unpacked);
  execFileSync("tar", ["-xzf", tarball, "-C", unpacked]);
  const files = (await readdir(unpacked, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => relative(unpacked, join(entry.parentPath, entry.name)).split(sep).join("/"));
  const fixed = ["package/package.json", "package/README.md", "package/LICENSE"];
  for (const file of fixed) if (!files.includes(file)) fail(`${file} is missing`);
  const commonJs = ["package/dist/index.cjs", "package/dist/index.d.cts"];
  for (const file of [
    "package/dist/index.js",
    "package/dist/index.d.ts",
    `package/${RUNNER}`,
    ...commonJs,
  ])
    if (!files.includes(file)) fail(`${file} is missing`);
  const golden = ["snapshot.golden.json", "patch.golden.json"].map(
    (name) => `package/golden/realtime-projection/${name}`,
  );
  for (const file of golden) {
    if (!files.includes(file)) {
      fail(`${file} is missing`);
      continue;
    }
    const repository = join(
      root,
      "packages/contracts/test/fixtures/realtime-projection",
      basename(file),
    );
    if (!(await readFile(join(unpacked, file))).equals(await readFile(repository)))
      fail(`${file} differs from ${relative(root, repository)}`);
  }
  const engine = new RegExp(
    `^package/dist/protocol/(?:${ENGINE_CONTRACTS.join("|")})(?:/|\\.)`,
    "u",
  );
  const leaks = [root, tmpdir(), "workspace:"];
  // A monorepo source path (`apps/runtime/src/...`, `packages/contracts/...`) or migration number.
  const sourcePaths = /(?:^|[^\w@/-])(?:apps|packages|scripts|db)\/[\w.-]+|\bmigrations? \d{4}\b/u;
  for (const file of files) {
    if (fixed.includes(file)) continue;
    if (
      !commonJs.includes(file) &&
      !golden.includes(file) &&
      !/^package\/dist\/[\w./-]+(?<!\.d)\.js$|^package\/dist\/[\w./-]+\.d\.ts$/u.test(file)
    )
      fail(`${file} is not built JavaScript or a declaration`);
    if (/(?:^|[/.])(?:test|tests|spec)(?:[/.]|$)/u.test(file)) fail(`${file} is a test file`);
    if (engine.test(file)) fail(`${file} is an engine contract`);
    const text = await readFile(join(unpacked, file), "utf8");
    for (const leak of leaks) if (text.includes(leak)) fail(`${file} contains "${leak}"`);
    const source = sourcePaths.exec(text);
    if (source) fail(`${file} names the monorepo's "${source[0].trim()}"`);
    const path = file.slice("package/".length);
    if (path === RUNNER && !text.startsWith("#!/usr/bin/env node\n"))
      fail(`${file} has no Node shebang`);
    for (const specifier of importSpecifiers(text))
      if (!allowedImport(path, specifier)) fail(`${file} imports "${specifier}"`);
  }

  const manifest = JSON.parse(await readFile(join(unpacked, "package/package.json"), "utf8"));
  if (manifest.name !== PACKAGE_NAME) fail(`the manifest names ${manifest.name}`);
  if (!/^\d+\.\d+\.\d+$/u.test(manifest.version)) fail(`version ${manifest.version} is not x.y.z`);
  if (manifest.bin?.["clockgrove-conformance"] !== RUNNER || Object.keys(manifest.bin).length !== 1)
    fail("the manifest must expose only clockgrove-conformance");
  if (manifest.license !== "MIT") fail("the licence is not MIT");
  for (const field of ["repository", "homepage", "bugs", "description"])
    if (!manifest[field]) fail(`the manifest has no ${field}`);
  if (!manifest.engines?.node) fail("the manifest has no Node engines range");
  for (const field of [
    "private",
    "scripts",
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
    "bundleDependencies",
  ])
    if (manifest[field] !== undefined) fail(`the manifest sets ${field}`);
  if (!(await readFile(join(unpacked, "package/LICENSE"), "utf8")).startsWith("MIT License"))
    fail("LICENSE is not the MIT licence");

  await consume(join(unpacked, "package", "README.md"));
}

/** Install the tarball into an empty project outside the workspace and run a small client. */
async function consume(readme) {
  const project = join(work, "consumer");
  if (!relative(root, project).startsWith("..")) fail(`${project} is inside the workspace`);
  await mkdir(join(project, "src"), { recursive: true });
  await writeFile(
    join(project, "package.json"),
    `${JSON.stringify({ name: "consumer", private: true, type: "module" })}\n`,
  );
  npm(["install", "--offline", "--no-audit", "--no-fund", "--ignore-scripts", tarball], {
    scratch: work,
    cwd: project,
  });
  const installed = JSON.parse(
    await readFile(join(project, "node_modules", PACKAGE_NAME, "package.json"), "utf8"),
  );
  const modules = await readdir(join(project, "node_modules"));
  if (modules.some((name) => !name.startsWith(".") && name !== "@clockgrove"))
    fail(`installing it brought other packages: ${modules.join(", ")}`);
  await copyFile(join(here, "consumer", "client.ts"), join(project, "src", "client.ts"));
  await copyFile(join(here, "consumer", "tsconfig.json"), join(project, "tsconfig.json"));
  // The README's example is type-checked too (not run: it dials a real world).
  const examples = [...(await readFile(readme, "utf8")).matchAll(/^```ts\n([\s\S]*?)^```$/gmu)];
  if (examples.length !== 1) fail(`README.md has ${examples.length} TypeScript examples, not 1`);
  else await writeFile(join(project, "src", "readme-example.ts"), examples[0][1]);
  await copyFile(
    join(root, "packages/client/test/fixtures/scene-messages.json"),
    join(project, "src", "scene-messages.json"),
  );
  try {
    tsc(["--project", project], {
      cwd: project,
      encoding: "utf8",
    });
  } catch (error) {
    fail(`the consumer does not type-check against ${installed.version}:\n${error.stdout}`);
    return;
  }
  try {
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import { strictEqual } from "node:assert";
      import { createRequire } from "node:module";
      import * as client from "@clockgrove/client";
      strictEqual(createRequire(import.meta.url)("@clockgrove/client"), client);
    `,
      ],
      { cwd: project, stdio: "pipe" },
    );
    process.stdout.write(
      execFileSync(process.execPath, [join(project, "dist", "client.js")], {
        cwd: project,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
  } catch (error) {
    fail(`the consumer failed with Node:\n${error.stdout}${error.stderr}`);
  }
}
