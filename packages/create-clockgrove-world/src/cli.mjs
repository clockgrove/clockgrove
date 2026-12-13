#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, cp, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { parseArgs } from "node:util";

const packageRoot = path.resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
// Repository-local variables from git rev-parse --local-env-vars must not
// redirect this command or Git subprocesses started by Assetgrove and npm.
const localGitVariables = new Set([
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_OBJECT_DIRECTORY",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_COMMON_DIR",
]);
const childEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !localGitVariables.has(key) && !/^GIT_CONFIG_(KEY|VALUE)_/u.test(key),
  ),
);
const run = (command, args, cwd, inherit = false) => {
  try {
    return execFileSync(command, args, {
      cwd,
      env: childEnv,
      encoding: "utf8",
      stdio: inherit ? "inherit" : "pipe",
    });
  } catch (error) {
    if (!inherit) process.stderr.write(error.stdout || error.stderr || "");
    throw error;
  }
};
try {
  const { values } = parseArgs({
    options: {
      brief: { type: "string" },
      look: { type: "string" },
      dir: { type: "string" },
      author: { type: "string" },
      help: { type: "boolean" },
    },
    strict: true,
  });
  if (values.help) {
    console.log(
      "create-clockgrove-world --brief <file> [--look <file>] --dir <path> [--author <name>]",
    );
  } else {
    if (!values.brief || !values.dir) throw new Error("--brief and --dir are required");
    const destination = path.resolve(values.dir);
    try {
      if ((await readdir(destination)).length) throw new Error("--dir must be empty");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    try {
      run("git", ["lfs", "version"]);
    } catch {
      throw new Error(
        "Git LFS is required. Install it from https://git-lfs.com/ before creating a world.",
      );
    }
    const toolchain = path.join(packageRoot, "toolchain.tgz");
    const toolchainRoot = path.join(packageRoot, "node_modules/@clockgrove/world-toolchain");
    const cli = path.join(toolchainRoot, "bin/clockgrove.mjs");
    const checked = JSON.parse(
      run(process.execPath, [cli, "brief", "check", "--brief", path.resolve(values.brief)]),
    );
    const brief = checked.result.brief;
    const look = values.look ? path.resolve(values.look) : undefined;
    if (look) await readFile(look);
    await mkdir(destination, { recursive: true });
    run("git", ["init", "--initial-branch=main", destination]);
    const verifyRepository = async () => {
      const root = run("git", ["rev-parse", "--show-toplevel"], destination).trim();
      if ((await realpath(root)) !== (await realpath(destination)))
        throw new Error("Git repository root does not match --dir");
    };
    await verifyRepository();
    run("git", ["config", "--local", "core.hooksPath", ".git/hooks"], destination);
    run("git", ["lfs", "install", "--local"], destination);
    const configured = (key) => {
      try {
        return run("git", ["config", "--get", key], destination).trim();
      } catch {
        return "";
      }
    };
    const identityMissing = !configured("user.name") || !configured("user.email");
    if (identityMissing && !values.author?.trim())
      throw new Error(
        "Git has no complete identity; supply --author <name> to use a repository-local placeholder address.",
      );
    if (identityMissing) {
      run("git", ["config", "--local", "user.name", values.author.trim()], destination);
      run("git", ["config", "--local", "user.email", "world-author@users.invalid"], destination);
    }
    await mkdir(path.join(destination, ".clockgrove"));
    await copyFile(toolchain, path.join(destination, ".clockgrove/toolchain.tgz"));
    await copyFile(
      path.join(packageRoot, "playwright-core.tgz"),
      path.join(destination, ".clockgrove/playwright-core.tgz"),
    );
    await copyFile(path.resolve(values.brief), path.join(destination, "world-brief.yaml"));
    for (const name of ["check.mjs", "replay-world.mjs", "browser.mjs"])
      await copyFile(
        path.join(packageRoot, "templates", name),
        path.join(destination, ".clockgrove", name),
      );
    const init = [
      require
        .resolve("@clockgrove/assetgrove/package.json")
        .replace(/package\.json$/u, "dist/cli.js"),
      "init",
      "--directory",
      destination,
      "--world",
      brief.name,
    ];
    if (look) init.push("--look", look);
    else if (brief.look.preset !== "neutral") init.push("--style-preset", brief.look.preset);
    run(process.execPath, init, destination, true);
    const worldTemplate = path.join(packageRoot, "templates/world");
    for (const entry of await readdir(worldTemplate, { withFileTypes: true })) {
      const source = path.join(worldTemplate, entry.name);
      // npm excludes .gitignore, so template dotfiles use a leading underscore.
      const target = path.join(destination, entry.name.replace(/^_/u, "."));
      if (entry.isDirectory()) await cp(source, target, { recursive: true });
      else await writeFile(target, await readFile(source), { flag: "a" });
    }
    const pinned = JSON.parse(await readFile(path.join(toolchainRoot, "package.json"), "utf8"));
    const digest = createHash("sha256")
      .update(await readFile(toolchain))
      .digest("hex");
    await writeFile(
      path.join(destination, "package.json"),
      `${JSON.stringify({ name: "clockgrove-world", private: true, type: "module", scripts: { check: "node .clockgrove/check.mjs" }, dependencies: { "@clockgrove/world-toolchain": "file:.clockgrove/toolchain.tgz", "playwright-core": "file:.clockgrove/playwright-core.tgz" }, clockgrove: { version: pinned.version, revision: pinned.clockgroveRevision, sha256: digest } }, null, 2)}\n`,
    );
    await writeFile(
      path.join(destination, "README.md"),
      `# ${brief.name}\n\n${brief.pitch}\n\nRun npm ci --ignore-scripts, install Chromium with npx --no-install playwright-core install chromium, then npm run check.\n\nThe original brief is world-brief.yaml, editable source is pack/, and the web target builds in web/. Replay screenshots stay outside Git. Reference-only images belong in reference-images/.\n\nClockgrove ${pinned.version} at ${pinned.clockgroveRevision} is pinned by the vendored toolchain tarball (SHA-256 ${digest}). No globally installed Clockgrove is used. Assetgrove initialized the style bible and target profile.\n`,
    );
    run(
      process.execPath,
      [cli, "pack", "from-brief", "--brief", "world-brief.yaml", "--out", "pack"],
      destination,
      true,
    );
    run(
      "npm",
      ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"],
      destination,
      true,
    );
    run("npm", ["run", "check"], destination, true);
    await verifyRepository();
    run("git", ["add", "."], destination);
    run("git", ["commit", "-m", "Create Clockgrove world"], destination);
    console.log(`World created and quest replay passed: ${destination}`);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
