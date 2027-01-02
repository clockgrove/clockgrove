#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFile,
  cp,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { parseArgs } from "node:util";
import { gitEnvironment } from "./git.mjs";

const packageRoot = path.resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
const childEnv = gitEnvironment();
/**
 * @param {string} command
 * @param {string[]} args
 * @param {string} [cwd]
 * @param {boolean} [inherit]
 * @param {string} [input]
 */
const run = (command, args, cwd, inherit = false, input = undefined) => {
  try {
    return execFileSync(command, args, {
      cwd,
      env: childEnv,
      encoding: "utf8",
      input,
      // The brief checker echoes the whole normalized brief, and briefs have no size bound.
      maxBuffer: Number.POSITIVE_INFINITY,
      stdio: inherit ? "inherit" : "pipe",
    });
  } catch (error) {
    if (!inherit) process.stderr.write(error.stdout || error.stderr || "");
    throw error;
  }
};
const runForeground = (command, args, cwd, capture = false) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: childEnv,
      stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
    });
    let output = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      output += chunk;
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve(output);
      else
        reject(
          new Error(`Command failed: ${command} ${args.join(" ")}${signal ? ` (${signal})` : ""}`),
        );
    });
  });
const publishing = process.argv[2] === "publish";
const createUsage =
  "create-clockgrove --brief <file> [--look <file>] --dir <path> [--author <name>] [--harness <id>] [--github <owner>/<name>]";
const publishUsage = "create-clockgrove publish --github <owner>/<name>";

try {
  const { values } = parseArgs({
    args: process.argv.slice(publishing ? 3 : 2),
    options: {
      brief: { type: "string" },
      look: { type: "string" },
      dir: { type: "string" },
      author: { type: "string" },
      github: { type: "string" },
      harness: { type: "string" },
      help: { type: "boolean" },
    },
    strict: true,
  });
  if (values.help) {
    console.log([createUsage, publishUsage].join("\n"));
  } else if (publishing) {
    const { publishingToken, publishWorld } = await import("./publish.mjs");
    console.log(
      await publishWorld({
        directory: process.cwd(),
        github: values.github,
        token: publishingToken(),
      }),
    );
  } else {
    const publisher = values.github ? await import("./publish.mjs") : undefined;
    if (publisher) {
      publisher.githubName(values.github);
      publisher.publishingToken();
    }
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
    const toolchainRoot = path.join(packageRoot, "node_modules/clockgrove");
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
    if (identityMissing) {
      if (!values.author?.trim())
        throw new Error(
          "Git has no complete identity; supply --author <name> to use a repository-local placeholder address.",
        );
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
    for (const name of ["check.mjs", "replay-world.mjs", "browser.mjs", "key-recipe.mjs"])
      await copyFile(
        path.join(packageRoot, "templates", name),
        path.join(destination, ".clockgrove", name),
      );
    const assetgrove = require
      .resolve("@clockgrove/assetgrove/package.json")
      .replace(/package\.json$/u, "dist/cli.js");
    const assetManifest = JSON.parse(
      await readFile(require.resolve("@clockgrove/assetgrove/package.json"), "utf8"),
    );
    const assetTarball = `assetgrove-${assetManifest.version}.tgz`;
    const pinned = JSON.parse(await readFile(path.join(toolchainRoot, "package.json"), "utf8"));
    const digest = createHash("sha256")
      .update(await readFile(toolchain))
      .digest("hex");
    const creator = JSON.parse(await readFile(path.join(packageRoot, "package.json"), "utf8"));
    const manifest = {
      name: "clockgrove-world",
      private: true,
      type: "module",
      scripts: { check: "node .clockgrove/check.mjs" },
      dependencies: {
        "@clockgrove/assetgrove": `file:.clockgrove/${assetTarball}`,
        clockgrove: "file:.clockgrove/toolchain.tgz",
        "playwright-core": "file:.clockgrove/playwright-core.tgz",
      },
      clockgrove: {
        creatorVersion: creator.version,
        protocolVersion: pinned.clockgroveProtocolVersion,
        version: pinned.version,
        revision: pinned.clockgroveRevision,
        sha256: digest,
      },
    };
    const writeJson = (file, value) =>
      writeFile(path.join(destination, file), `${JSON.stringify(value, null, 2)}\n`);
    await writeJson("package.json", manifest);
    await writeFile(
      path.join(destination, "README.md"),
      `# ${brief.name}\n\n${brief.pitch}\n\nRun npm ci --ignore-scripts, install Chromium with npx --no-install playwright-core install chromium, then npm run check.\n\nThe original brief is world-brief.yaml, editable source is pack/, and the web target builds in web/. Replay screenshots stay outside Git. Reference-only images belong in reference-images/.

## Crisis support

Before launch, check the wording and crisis number for your players’ country. The starter uses [988 in the United States](https://www.samhsa.gov/mental-health/988). Find brief.crisis-referral in pack/manifest.json and edit the file at its path under pack/resources/.

Test the deployment settings from the project root with \`npx clockgrove world dev --pack pack --environment staging --spend-cap 1\`. This reads deploy/environments/staging.json and uses OPENROUTER_API_KEY for OpenRouter or VERCEL_AI_GATEWAY_API_KEY for Vercel.

When setting up deployment, copy the crisisJudge field from deploy/crisis-judge.json into the top level of each deploy/environments/<name>.json. The starter uses a Vercel decision model and conservative price ceilings. For OpenRouter choose a chat model supporting structured output. Verify the model and prices with your gateway and configure its key as a deployment secret.

## Before you deploy

1. Finish changes to the look, picture assets and recorded plays.
2. If your world uses a paid painter, run \`cd pack\` from the project root. Run both commands here, alongside manifest.json. Set WORLD_MEDIA to a JSON object with the same paid, look and files settings as your deployment and run \`npx clockgrove media scenes --limit-microusd 0\` for a free inventory. To paint missing scenes, supply AI_GATEWAY_API_KEY and run \`npx clockgrove media scenes --limit-microusd 360000\` ($0.36 example cap per run). Review the results and commit the image and JSON pairs in pack/picture/scenes/ relative to the project root.
3. From the project root, check the deploy plan for remaining gaps, then deploy the world.

Created by create-clockgrove ${creator.version} with clockgrove ${pinned.version} (scene protocol ${pinned.clockgroveProtocolVersion}, revision ${pinned.clockgroveRevision}). The npm lock pins the registry release. For offline installs, run npm cache add .clockgrove/toolchain.tgz before npm ci (archive SHA-256 ${digest}). No globally installed Clockgrove is used. Assetgrove initialized the style bible and target profile.\n`,
    );
    // Archiving and installation own the vendored dependency and node_modules; initialization writes source.
    // Await both terminal results even when a prerequisite or generation step refuses.
    const prepared = await Promise.allSettled([
      (async () => {
        const archives = path.join(destination, ".clockgrove");
        const packed = await runForeground(
          "npm",
          [
            "pack",
            path.dirname(require.resolve("@clockgrove/assetgrove/package.json")),
            "--offline",
            "--ignore-scripts",
            "--silent",
            "--pack-destination",
            archives,
          ],
          destination,
          true,
        );
        await rename(path.join(archives, packed.trim()), path.join(archives, assetTarball));
        await runForeground(
          "npm",
          [
            "install",
            "--offline",
            "--ignore-scripts",
            "--no-audit",
            "--no-fund",
            "--package-lock",
            "--lockfile-version=3",
          ],
          destination,
        );
      })(),
      (async () => {
        const init = ["init", "--directory", destination, `--world=${brief.name}`];
        if (look) init.push("--look", look);
        else if (brief.look.preset !== "neutral") init.push("--style-preset", brief.look.preset);
        init.push("--harness", values.harness ?? "claude-code", "--json");
        run(
          process.execPath,
          [path.join(import.meta.dirname, "assetgrove-init.mjs"), destination, ...init],
          destination,
        );
        await writeFile(
          path.join(destination, ".clockgrove/assetgrove-key-recipe.json"),
          `${JSON.stringify(
            JSON.parse(
              await readFile(
                path.join(path.dirname(assetgrove), "cli/portable-key-recipes.json"),
                "utf8",
              ),
            )[values.harness ?? "claude-code"],
            null,
            2,
          )}\n`,
        );
        const worldTemplate = path.join(packageRoot, "templates/world");
        for (const entry of await readdir(worldTemplate, { withFileTypes: true })) {
          const source = path.join(worldTemplate, entry.name);
          // npm excludes .gitignore, so template dotfiles use a leading underscore.
          const target = path.join(destination, entry.name.replace(/^_/u, "."));
          if (entry.isDirectory()) await cp(source, target, { recursive: true });
          else await writeFile(target, await readFile(source), { flag: "a" });
        }
        await runForeground(
          process.execPath,
          [cli, "pack", "from-brief", "--brief", "world-brief.yaml", "--out", "pack"],
          destination,
        );
      })(),
    ]);
    for (const result of prepared) if (result.status === "rejected") throw result.reason;
    // Bootstrap offline, then pin the same bytes on npm for fresh clones.
    const lock = JSON.parse(await readFile(path.join(destination, "package-lock.json"), "utf8"));
    manifest.dependencies.clockgrove = pinned.version;
    lock.packages[""].dependencies.clockgrove = pinned.version;
    lock.packages["node_modules/clockgrove"].resolved =
      `https://registry.npmjs.org/clockgrove/-/clockgrove-${pinned.version}.tgz`;
    await writeJson("package.json", manifest);
    await writeJson("package-lock.json", lock);
    run(process.execPath, [path.join(destination, ".clockgrove/check.mjs")], destination, true);
    await verifyRepository();
    // Commit everything the world's own .gitignore allows. Plain `git add .` would also apply the
    // person's global excludes and could leave out scaffold files such as .clockgrove/*.tgz.
    const committed = run(
      "git",
      ["ls-files", "-z", "--others", "--exclude-per-directory=.gitignore"],
      destination,
    );
    run(
      "git",
      ["--literal-pathspecs", "add", "--force", "--pathspec-from-file=-", "--pathspec-file-nul"],
      destination,
      false,
      committed,
    );
    run("git", ["commit", "-m", "Create Clockgrove world"], destination);
    console.log(`World created and quest replay passed: ${destination}`);
    if (publisher)
      console.log(
        await publisher.publishWorld({
          directory: destination,
          github: values.github,
          token: publisher.publishingToken(),
        }),
      );
  }
} catch (error) {
  console.error(error.message);
  if (error.code?.startsWith("ERR_PARSE_ARGS_"))
    console.error("Usage:", publishing ? publishUsage : createUsage);
  process.exitCode = 1;
}
