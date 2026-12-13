#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { parseArgs } from "node:util";

const packageRoot = path.resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
const run = (command, args, cwd, inherit = false) => {
  try {
    return execFileSync(command, args, {
      cwd,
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
    for (const name of ["check.mjs", "replay-world.mjs"])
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
    await writeFile(
      path.join(destination, ".gitignore"),
      "node_modules/\n.env\n.env.*\nreference-images/\nreplay-screenshots/\nweb/\n",
      { flag: "a" },
    );
    await writeFile(
      path.join(destination, ".gitattributes"),
      "\nart/** filter=lfs diff=lfs merge=lfs -text\naudio/** filter=lfs diff=lfs merge=lfs -text\n",
      { flag: "a" },
    );
    const pinned = JSON.parse(await readFile(path.join(toolchainRoot, "package.json"), "utf8"));
    const digest = createHash("sha256")
      .update(await readFile(toolchain))
      .digest("hex");
    await writeFile(
      path.join(destination, "package.json"),
      `${JSON.stringify({ name: "clockgrove-world", private: true, type: "module", scripts: { check: "node .clockgrove/check.mjs" }, dependencies: { "@clockgrove/world-toolchain": "file:.clockgrove/toolchain.tgz", "playwright-core": "file:.clockgrove/playwright-core.tgz" }, clockgrove: { version: pinned.version, revision: pinned.clockgroveRevision, sha256: digest } }, null, 2)}\n`,
    );
    await mkdir(path.join(destination, ".github/workflows"), { recursive: true });
    await writeFile(
      path.join(destination, ".github/workflows/check.yml"),
      "name: World check\non: [push, pull_request]\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          lfs: true\n      - uses: actions/setup-node@v4\n        with:\n          node-version: '24'\n      - run: npm ci --ignore-scripts\n      - run: npx --no-install playwright-core install --with-deps chromium\n      - run: npm run check\n",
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
    run("git", ["add", "."], destination);
    run("git", ["commit", "-m", "Create Clockgrove world"], destination);
    console.log(`World created and quest replay passed: ${destination}`);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
