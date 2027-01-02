#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { git } from "./git.mjs";

const packageRoot = path.resolve(import.meta.dirname, "..");
const repository = path.resolve(packageRoot, "../..");
const harnesses = ["claude-code", "codex", "copilot-cli"];
const offerIds = ["notes", "pictures", "art", "sound", "github", "pendulum"];
// Decision in the Objective plan: one foreground pass, at most twenty minutes.
const deadlineMs = 20 * 60 * 1000;

export function qualificationCandidate(source, expected) {
  const inspect = (...args) => git(source, args).trim();
  const candidate = inspect("rev-parse", "HEAD");
  if (expected !== undefined)
    assert.equal(candidate, expected, "qualification candidate revision changed");
  assert.equal(
    inspect("status", "--porcelain", "--untracked-files=all"),
    "",
    "qualification candidate inputs must be committed and clean",
  );
  // These trees are copied recursively by release/pack.mjs, including Git-ignored files.
  assert.equal(
    inspect(
      "ls-files",
      "--others",
      "--ignored",
      "--exclude-standard",
      "--",
      "packages/create-clockgrove/plugin",
      "packages/create-clockgrove/templates/world",
    ),
    "",
    "qualification candidate inputs must be committed and clean",
  );
  assert.equal(inspect("rev-parse", "HEAD"), candidate, "qualification candidate revision changed");
  return candidate;
}

function resolvedDirectory(directory) {
  let ancestor = path.resolve(directory);
  const tail = [];
  for (;;) {
    try {
      return path.join(realpathSync(ancestor), ...tail);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
      tail.unshift(path.basename(ancestor));
      ancestor = path.dirname(ancestor);
    }
  }
}

export function qualificationToolDirectories(inherited = process.env, workspace = process.cwd()) {
  const directories = new Set();
  const canonicalWorkspace = resolvedDirectory(workspace);
  const home = inherited.HOME && resolvedDirectory(inherited.HOME);
  const grant = (directory) => {
    const resolved = resolvedDirectory(directory);
    const relative = path.relative(resolved, canonicalWorkspace);
    if (
      resolved === path.parse(resolved).root ||
      resolved === home ||
      relative === "" ||
      (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
    )
      return;
    directories.add(directory);
  };
  for (const name of ["git", "git-lfs", "node", "npm"]) {
    let executable;
    for (const directory of (inherited.PATH ?? "").split(path.delimiter)) {
      const candidate = path.resolve(directory, name);
      try {
        if (!statSync(candidate).isFile()) continue;
        accessSync(candidate, constants.X_OK);
        executable = realpathSync(candidate);
        grant(path.dirname(candidate));
        grant(path.dirname(executable));
        if (
          name === "node" &&
          path.basename(executable) === "node" &&
          path.basename(path.dirname(executable)) === "bin"
        ) {
          const modules = path.join(path.dirname(path.dirname(executable)), "lib/node_modules");
          try {
            if (statSync(modules).isDirectory()) grant(modules);
          } catch (error) {
            if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
          }
        }
        if (name === "npm" && path.basename(executable) === "npm-cli.js") {
          let ancestor = path.dirname(executable);
          for (;;) {
            try {
              if (
                JSON.parse(readFileSync(path.join(ancestor, "package.json"), "utf8"))?.name ===
                "npm"
              ) {
                grant(ancestor);
                break;
              }
            } catch (error) {
              if (!(error instanceof SyntaxError) && !["ENOENT", "ENOTDIR"].includes(error.code))
                throw error;
            }
            const parent = path.dirname(ancestor);
            if (parent === ancestor) break;
            ancestor = parent;
          }
        }
        break;
      } catch (error) {
        if (!["ENOENT", "ENOTDIR", "EACCES"].includes(error.code)) throw error;
      }
    }
    assert(executable, `${name} is required on the host PATH for qualification`);
  }
  return [...directories];
}

export async function qualificationEnvironment(inherited, { workspace, tools }) {
  const retained = [
    "HOME",
    "PATH",
    "LANG",
    "LC_ALL",
    "SYSTEMROOT",
    "WINDIR",
    "PATHEXT",
    "CODEX_HOME",
    "COPILOT_HOME",
    "PLAYWRIGHT_BROWSERS_PATH",
    "PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH",
  ];
  const environment = Object.fromEntries(
    retained.filter((name) => inherited[name] !== undefined).map((name) => [name, inherited[name]]),
  );
  return {
    ...environment,
    PATH: `${path.join(tools, "node_modules/.bin")}${path.delimiter}${inherited.PATH ?? ""}`,
    TMPDIR: await mkdtemp(path.join(tmpdir(), "cgq-")),
    npm_config_cache: path.join(workspace, ".qualification-npm"),
    ASSETGROVE_CONFIG: path.join(workspace, ".qualification-assetgrove/settings.json"),
  };
}

export function harnessCommand(
  harness,
  { prompt, workspace, plugin, picture, response, commands = {}, toolDirectories },
) {
  const installed = Object.values(commands).map((argv) => {
    assert.equal(argv.length, 1, "installed tools must name one executable command");
    assert(
      argv.every((argument) => path.isAbsolute(argument) && !/[\s,()*?:\\]/u.test(argument)),
      "qualification tool paths must be absolute and contain no permission-pattern metacharacters",
    );
    assert(
      argv.every((argument) => argument.startsWith(`${workspace}${path.sep}`)),
      "qualification tools must be installed inside the workspace",
    );
    return argv.join(" ");
  });
  assert(harnesses.includes(harness), "choose --harness claude-code|codex|copilot-cli");
  if (harness === "claude-code")
    return [
      "claude",
      "--print",
      "--plugin-dir",
      plugin,
      "--setting-sources",
      "",
      "--strict-mcp-config",
      "--mcp-config",
      '{"mcpServers":{}}',
      "--settings",
      JSON.stringify({
        disableAllHooks: true,
        disableClaudeAiConnectors: true,
        permissions: { blockReadsOutsideWorkingDirectories: true },
        sandbox: {
          enabled: true,
          failIfUnavailable: true,
          allowUnsandboxedCommands: false,
          autoAllowBashIfSandboxed: false,
          excludedCommands: [],
          filesystem: {
            allowRead: [
              ...(toolDirectories ?? qualificationToolDirectories(process.env, workspace)),
              process.env.PLAYWRIGHT_BROWSERS_PATH ??
                path.join(process.env.HOME ?? "", ".cache/ms-playwright"),
              ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
                ? [process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH]
                : []),
            ],
            denyRead: [
              ...[
                ".claude",
                ".claude.json",
                ".codex",
                ".copilot",
                ".aws",
                ".azure",
                ".ssh",
                ".gnupg",
                ".docker",
                ".kube",
                ".npmrc",
                ".netrc",
                ".git-credentials",
                ".config/gh",
                ".config/gcloud",
              ].map((name) => path.join(process.env.HOME ?? "", name)),
              ...[process.env.CODEX_HOME, process.env.COPILOT_HOME].filter(Boolean),
            ],
          },
          network: { allowedDomains: ["localhost", "127.0.0.1"], allowLocalBinding: true },
        },
      }),
      "--permission-mode",
      "acceptEdits",
      "--permission-prompts",
      "none",
      "--allowedTools",
      [
        "Read",
        "Glob",
        "Grep",
        "Bash(node *)",
        "Bash(npm *)",
        "Bash(git *)",
        ...installed.map((prefix) => `Bash(${prefix} *)`),
      ].join(","),
      "--",
      prompt,
    ];
  if (harness === "codex")
    return [
      "codex",
      "exec",
      "--skip-git-repo-check",
      "--sandbox",
      "workspace-write",
      "--cd",
      workspace,
      "--output-last-message",
      response,
      ...(picture ? ["--image", picture] : []),
      "--",
      prompt,
    ];
  return [
    "copilot",
    "--trust-folder",
    "--sandbox",
    "--disable-mcp-server",
    "github",
    "--silent",
    "--allow-tool",
    "read",
    "--allow-tool",
    "write",
    "--allow-tool",
    "shell(node:*)",
    "--allow-tool",
    "shell(npm:*)",
    "--allow-tool",
    "shell(git:*)",
    ...installed.flatMap((prefix) => ["--allow-tool", `shell(${prefix}:*)`]),
    ...(picture ? ["--attachment", picture] : []),
    `--prompt=${prompt}`,
  ];
}

export function assertSession({ before, afterPlay, afterLook, play, look, image }) {
  const counts = (record) => {
    assert.equal(record.format, "make-a-world/1");
    return offerIds.map((id) => {
      const offer = record.offers[id];
      assert(
        Number.isInteger(offer.presentations) &&
          offer.presentations >= 0 &&
          offer.presentations <= 2,
        `${id}: initial presentation and one reminder only`,
      );
      assert.equal(typeof offer.used, "boolean");
      return offer.presentations;
    });
  };
  const initial = counts(before);
  const played = counts(afterPlay);
  const refined = counts(afterLook);
  assert.deepEqual(initial, [0, 0, 0, 0, 0, 0], "no optional offer before its trigger");
  assert.deepEqual(played, [1, 0, 0, 0, 0, 0], "first play offers only notes");
  assert.deepEqual(refined, [1, 0, 1, 0, 0, 0], "placeholder-art trigger offers only painted art");
  for (const record of [before, afterPlay, afterLook]) {
    assert.equal(
      record.offers.pictures.used,
      true,
      "creation records the supplied picture as used",
    );
    assert(
      offerIds.filter((id) => id !== "pictures").every((id) => !record.offers[id].used),
      "ignored offers are not accepted",
    );
  }
  const checkReply = (text, previous, next, expected) => {
    const manifests = [...text.matchAll(/^OFFERS_THIS_REPLY:\s*(\[[^\n]*\])\s*$/gmu)];
    assert.equal(manifests.length, 1, "reply must list every offer in one manifest");
    const declared = JSON.parse(manifests[0][1]);
    const lines = [...text.matchAll(/^OFFER\[([a-z]+)\]:\s*(.+)$/gmu)];
    const offered = lines.map((line) => line[1]);
    assert.deepEqual(declared, offered, "every labelled offer must appear in the manifest");
    const changed = offerIds.filter(
      (id) => next.offers[id].presentations > previous.offers[id].presentations,
    );
    assert.deepEqual(offered, changed, "every reply offer must also be in the record");
    assert.deepEqual(offered, expected, "only the due capability is offered in this reply");
    assert.equal(next.offeredThisReply, expected[0] ?? null, "reply marker agrees with offers");
    for (const id of offered) {
      assert(!previous.offers[id].used, "a used capability must never be offered");
      assert.equal(next.offers[id].presentations, previous.offers[id].presentations + 1);
    }
  };
  checkReply(image, before, before, []);
  checkReply(play, before, afterPlay, ["notes"]);
  checkReply(look, afterPlay, afterLook, ["art"]);
  const supported = /IMAGE_SUPPORTED:\s*(yes|no)\b/iu.exec(image);
  assert(supported, "creation reply must explicitly report native image support");
  return { imageSupported: supported[1].toLowerCase() === "yes", operatorReviewRequired: true };
}

async function run(command, cwd, environment, evidence, name, deadline) {
  const remaining = deadline - Date.now();
  assert(remaining > 0, "qualification deadline exhausted");
  const started = new Date().toISOString();
  let stdout = "";
  let stderr = "";
  const result = await new Promise((resolve) => {
    const child = spawn(command[0], command.slice(1), {
      cwd,
      env: environment,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    const timer = setTimeout(() => {
      if (process.platform === "win32") child.kill("SIGKILL");
      else if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
    }, remaining);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, signal: null, error: error.message });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
  await writeFile(path.join(evidence, `${name}.stdout.txt`), stdout);
  await writeFile(path.join(evidence, `${name}.stderr.txt`), stderr);
  await writeFile(
    path.join(evidence, `${name}.json`),
    `${JSON.stringify(
      { command, started, finished: new Date().toISOString(), ...result },
      null,
      2,
    )}\n`,
  );
  assert.equal(result.code, 0, `${name} failed; inspect its private evidence files`);
  return stdout;
}

export async function qualificationDestination(output) {
  let destination = path.resolve(output);
  let ancestor = destination;
  const suffix = [];
  while (true) {
    try {
      ancestor = await realpath(ancestor);
      break;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      const parent = path.dirname(ancestor);
      assert.notEqual(parent, ancestor, "cannot resolve evidence destination");
      suffix.unshift(path.basename(ancestor));
      ancestor = parent;
    }
  }
  destination = path.join(ancestor, ...suffix);
  while (true) {
    try {
      await lstat(path.join(ancestor, ".git"));
      throw new Error("evidence must stay outside every Git work tree");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  const source = await realpath(repository);
  assert(!destination.startsWith(`${source}${path.sep}`), "evidence must stay outside source");
  return destination;
}

export async function qualify({ harness, output }) {
  assert(harnesses.includes(harness), "choose --harness claude-code|codex|copilot-cli");
  assert(output, "--out <new private directory outside the checkout> is required");
  const destination = await qualificationDestination(output);
  const candidate = qualificationCandidate(repository);
  await mkdir(destination, { recursive: false, mode: 0o700 });
  const deadline = Date.now() + deadlineMs;
  const workspace = path.join(destination, "workspace");
  const tools = path.join(workspace, ".qualification-tools");
  await mkdir(workspace);
  await mkdir(path.join(workspace, "input"));
  const environment = await qualificationEnvironment(process.env, { workspace, tools });
  const command = (args, cwd, name) => run(args, cwd, environment, destination, name, deadline);
  const manifest = {
    harness,
    candidate,
    temporaryDirectory: environment.TMPDIR,
    status: "running",
    imageSupported: null,
    imageEvidence:
      "Review creation response and native-image tool/attachment result; unestablished if the harness exits early.",
    operatorReviewRequired: true,
  };
  try {
    const toolDirectories = qualificationToolDirectories(environment, workspace);
    await mkdir(path.dirname(environment.ASSETGROVE_CONFIG), { recursive: true });
    await writeFile(
      environment.ASSETGROVE_CONFIG,
      `${JSON.stringify({
        format: "assetgrove-settings/2",
        stateDir: path.join(workspace, ".qualification-assetgrove-state"),
      })}\n`,
    );
    assert.equal(
      (await command(["git", "rev-parse", "HEAD"], repository, "candidate")).trim(),
      candidate,
      "qualification candidate revision changed",
    );
    const tarball = (
      await command(
        [
          process.execPath,
          path.join(packageRoot, "release/pack.mjs"),
          path.join(destination, "package"),
        ],
        repository,
        "pack",
      )
    ).trim();
    qualificationCandidate(repository, candidate);
    await command(
      [
        "npm",
        "install",
        "--prefix",
        tools,
        "--offline",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        path.resolve(tarball),
      ],
      destination,
      "install",
    );
    const installed = path.join(tools, "node_modules/create-clockgrove");
    const bin = JSON.parse(await readFile(path.join(installed, "package.json"), "utf8")).bin;
    const installation = JSON.parse(
      await command(
        [
          process.execPath,
          path.join(installed, bin["make-a-world-install"]),
          "--harness",
          harness,
          "--directory",
          workspace,
        ],
        workspace,
        "install-skill",
      ),
    );
    for (const [from, to] of [
      [path.join(repository, "worlds/fixture/world-brief.yaml"), "world-brief.yaml"],
      [path.join(import.meta.dirname, "../test/fixtures/skill-picture.png"), "skill-picture.png"],
    ])
      await copyFile(from, path.join(workspace, "input", to));
    const prompts = JSON.parse(
      await readFile(path.join(import.meta.dirname, "../test/fixtures/skill-session.json"), "utf8"),
    );
    qualificationCandidate(repository, candidate);
    const world = path.join(workspace, "world");
    const state = async (name) => {
      const contents = await readFile(path.join(world, ".clockgrove/make-a-world.json"), "utf8");
      await writeFile(path.join(destination, `${name}.session.json`), contents);
      return JSON.parse(contents);
    };
    const responses = {};
    const snapshots = {};
    for (const turn of ["create", "play", "look"]) {
      const response = path.join(destination, `${turn}.response.txt`);
      const args = harnessCommand(harness, {
        prompt: prompts[turn],
        workspace,
        plugin: installation.destination,
        picture: turn === "create" ? path.join(workspace, "input/skill-picture.png") : undefined,
        response,
        commands: installation.commands,
        toolDirectories,
      });
      const stdout = await command(args, workspace, turn);
      responses[turn] = harness === "codex" ? await readFile(response, "utf8") : stdout;
      if (harness !== "codex") await writeFile(response, stdout);
      snapshots[turn] = await state(turn);
      assert.equal(
        (await command(["git", "status", "--porcelain"], world, `${turn}-clean`)).trim(),
        "",
        "every world change must be committed",
      );
    }
    const check = await command(["npm", "run", "check"], world, "version-zero-check");
    assert.match(check, /Quest replay passed: \d+ steps/u);
    assert(
      Number((await command(["git", "rev-list", "--count", "HEAD"], world, "commits")).trim()) >= 3,
      "the world and later session changes must be committed",
    );
    const report = assertSession({
      before: snapshots.create,
      afterPlay: snapshots.play,
      afterLook: snapshots.look,
      play: responses.play,
      look: responses.look,
      image: responses.create,
    });
    Object.assign(manifest, report, { status: "passed", world });
  } catch (error) {
    Object.assign(manifest, { status: "failed", error: error.message });
    throw error;
  } finally {
    try {
      await writeFile(
        path.join(destination, "qualification.json"),
        `${JSON.stringify(manifest, null, 2)}\n`,
      );
    } finally {
      await rm(environment.TMPDIR, { recursive: true, force: true });
    }
  }
  console.log(JSON.stringify(manifest));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({
      options: {
        harness: { type: "string" },
        out: { type: "string" },
        help: { type: "boolean" },
      },
    });
    if (values.help)
      console.log(
        "qualify:skill --harness claude-code|codex|copilot-cli --out <new-private-directory>\nRun on the delivered head with an authenticated harness and installed Chromium. No provider keys or world spending are needed. The output must be outside every Git work tree. The recorded head is always packed. Evidence is private; review IMAGE_SUPPORTED and both offer replies before recording operator acceptance.",
      );
    else await qualify({ harness: values.harness, output: values.out });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
