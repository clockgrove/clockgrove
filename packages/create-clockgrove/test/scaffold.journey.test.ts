import {
  type ExecFileOptionsWithStringEncoding,
  execFile,
  execFileSync,
  spawnSync,
} from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { reuseBootstrap } from "./installed-world.js";
import "./replay-browser.mjs";
import { writeServiceSeams } from "./service-seams.js";

// The release run sets the published versions; the archives under test carry the source ones.
const sourceVersion = async (directory: string) =>
  JSON.parse(
    await readFile(path.resolve(import.meta.dirname, "../..", directory, "package.json"), "utf8"),
  ).version as string;

// Wait for sibling processes before scratch cleanup, even when an assertion fails.
async function together<T>(first: Promise<T>, ...others: Promise<unknown>[]) {
  for (const result of await Promise.allSettled([first, ...others])) {
    if (result.status === "rejected") throw result.reason;
  }
  return first;
}

it("packed create bin scaffolds a real checked world and stores committed art in LFS", async () => {
  const scratch = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "scaffold-consumer-"));
  const root = path.resolve(import.meta.dirname, "../../..");
  const env = {
    ...process.env,
    npm_config_offline: "true",
    npm_config_cache: process.env.SCAFFOLD_TEST_NPM_CACHE!,
    GIT_CONFIG_GLOBAL: path.join(scratch, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    ASSETGROVE_CONFIG: path.join(scratch, "original-config/settings.json"),
  };
  const run = (command: string, args: string[], cwd = scratch, extraEnv = {}) =>
    execFileSync(command, args, {
      cwd,
      env: { ...env, ...extraEnv },
      encoding: "utf8",
      timeout: 30_000,
    });
  // Loopback stand-in for the GitHub API calls of a first publish; Git and LFS go to a bare repository.
  let repositoryExists = false;
  const server = createServer((request, response) => {
    const route = new URL(request.url!, "http://localhost").pathname;
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (request.headers.authorization !== "token fixture-token-not-a-secret")
      return send(401, { message: "Bad credentials" });
    if (route === "/user") return send(200, { login: "octocat", id: 42 });
    const repository = { id: 100, private: true, full_name: "octocat/world" };
    if (request.method === "POST" && route === "/user/repos") {
      repositoryExists = true;
      return send(201, repository);
    }
    if (route === "/repos/octocat/world")
      return repositoryExists ? send(200, repository) : send(404, { message: "Not Found" });
    if (route === "/repos/octocat/world/git/ref/heads/main") return send(409, { message: "empty" });
    if (request.method === "GET" && route === "/repos/octocat/world/issues") return send(200, []);
    return send(500, { message: `Unexpected ${request.method} ${route}` });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const sharedHooks = path.join(scratch, "shared-hooks");
    await mkdir(sharedHooks);
    await writeFile(path.join(sharedHooks, "sentinel"), "shared hooks stay unchanged\n");
    // A person's global excludes must not drop scaffold files from the first commit.
    const globalIgnore = path.join(scratch, "global-ignore");
    await writeFile(globalIgnore, "*.tgz\n");
    await writeFile(
      env.GIT_CONFIG_GLOBAL,
      `[core]\n\tcompression = 0\n\thooksPath = ${sharedHooks}\n\texcludesFile = ${globalIgnore}\n[pack]\n\twindow = 0\n`,
    );
    await mkdir(path.dirname(env.ASSETGROVE_CONFIG));
    await writeFile(
      env.ASSETGROVE_CONFIG,
      JSON.stringify({
        format: "assetgrove-settings/2",
        stateDir: path.join(scratch, "original-state"),
      }),
    );
    const world = path.join(scratch, "world");
    // test/run.mjs installed the packed creator in this private npm exec cache.
    const [installed] = await readdir(path.join(env.npm_config_cache, "_npx"));
    if (!installed) throw new Error("Missing packed creator installation");
    const bin = path.join(
      env.npm_config_cache,
      "_npx",
      installed,
      "node_modules/.bin/create-clockgrove",
    );
    const fixture = await readFile(path.join(root, "worlds/fixture/world-brief.yaml"), "utf8");
    // A schema-valid name that starts with "-" must reach Assetgrove as a value, not an option.
    const brief = path.join(scratch, "world-brief.yaml");
    await writeFile(brief, fixture.replace("name: Fixture", "name: -Fixture"));
    const skillLook = path.resolve(
      import.meta.dirname,
      "../plugin/skills/make-a-world/references/look.json",
    );

    const foreign = path.join(scratch, "foreign");
    run("git", ["init", "--initial-branch=main", foreign]);
    await writeFile(path.join(foreign, "staged.txt"), "caller staged content\n");
    run("git", ["add", "staged.txt"], foreign);
    const foreignGit = path.join(foreign, ".git");
    const foreignState = await Promise.all(
      ["index", "config", "HEAD"].map((name) => readFile(path.join(foreignGit, name))),
    );
    // Scaffold-time publishing through the packed CLI; the hook swaps only its API and remote.
    const remote = path.join(scratch, "remote.git");
    run("git", ["init", "--bare", "--initial-branch=main", remote]);
    // Leave the vendored archives in the incoming Git pack on the bare remote.
    run("git", ["config", "receive.unpackLimit", "1"], remote);
    const execute = promisify(execFile);
    // A child killed at its timeout has no message of its own: say so and show its output so far.
    const exec = (command: string, args: string[], options: ExecFileOptionsWithStringEncoding) => {
      const running = execute(command, args, options);
      const reported = running.catch((error) => {
        if (error.killed)
          error.message += `\nKilled (${error.signal}) after ${options.timeout} ms. Output so far:\n${error.stdout}${error.stderr}`;
        throw error;
      });
      return Object.assign(reported, { child: running.child });
    };
    const cli = (args: string[], extraEnv = {}) =>
      exec(process.execPath, [bin, ...args], {
        cwd: scratch,
        encoding: "utf8",
        timeout: 30_000,
        env: { ...env, ...extraEnv },
      });
    const toolchain = path.resolve(path.dirname(await realpath(bin)), "../toolchain.tgz");
    // The offline bootstrap caches the toolchain by integrity for the fresh registry-pinned ci.
    const clean = { ...env, npm_config_cache: path.join(scratch, "world-cache") };
    const look = path.join(scratch, "look.json");
    await writeFile(look, JSON.stringify({ perspectiveDescription: "Fixture look override" }));
    const failed = path.join(scratch, "failed-world");
    const failedConfig = path.join(scratch, "failed-settings.json");
    const failedSettings = JSON.stringify({
      format: "assetgrove-settings/2",
      stateDir: path.join(scratch, "failed-state"),
    });
    await writeFile(failedConfig, failedSettings);
    const fresh = path.join(scratch, "fresh");
    const refusal = await reuseBootstrap(world, failed);
    // Exercise the generated npm script and out-of-tree invocation in the same replay.
    const parent = path.join(scratch, "parent.mjs");
    await writeFile(
      parent,
      `
if (process.argv[1] === ${JSON.stringify(path.join(fresh, ".clockgrove/check.mjs"))}) {
  process.chdir(${JSON.stringify(scratch)});
  console.log("Checker cwd:", process.cwd());
}
`,
    );
    await writeFile(path.join(scratch, "artifact.json"), "unrelated parent artifact\n");
    const gitOnly = path.join(scratch, "git-only");
    await mkdir(gitOnly);
    await symlink(run("which", ["git"]).trim(), path.join(gitOnly, "git"));
    const noLfs = path.join(scratch, "no-lfs");
    // The checker echoes the whole brief; a valid brief over 1 MiB must get past the check.
    const large = path.join(scratch, "large.yaml");
    await writeFile(
      large,
      fixture.replace(/^pitch: .*$/mu, `pitch: ${"A lighthouse keeper waits. ".repeat(60_000)}`),
    );
    const missingLook = path.join(scratch, "missing-look.json");
    const invalid = path.join(scratch, "invalid.yaml");
    await writeFile(
      invalid,
      (await readFile(brief, "utf8")).replace("dimension: 2d", "dimension: invalid"),
    );
    // The creator has pinned its lock and completed generation when it starts the checker.
    const hook = await writeServiceSeams(scratch);
    await appendFile(
      hook,
      `
if (process.argv[1] === ${JSON.stringify(path.join(world, ".clockgrove/check.mjs"))})
  console.log("scaffold inputs ready");
`,
    );
    const ready = Promise.withResolvers<void>();
    const creation = cli(
      [
        "--brief",
        brief,
        "--look",
        skillLook,
        "--dir",
        world,
        "--author",
        "Fixture author",
        "--github",
        "octocat/world",
      ],
      {
        npm_config_cache: clean.npm_config_cache,
        NODE_OPTIONS: `--import=${hook}`,
        GH_TOKEN: "fixture-token-not-a-secret",
        CLOCKGROVE_TEST_API: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        CLOCKGROVE_TEST_REMOTE: remote,
        GIT_DIR: foreignGit,
        GIT_COMMON_DIR: foreignGit,
        GIT_WORK_TREE: foreign,
        GIT_INDEX_FILE: path.join(foreignGit, "index"),
        GIT_OBJECT_DIRECTORY: path.join(foreignGit, "objects"),
        GIT_CONFIG: path.join(foreignGit, "config"),
        GIT_CONFIG_PARAMETERS: "'core.hooksPath'='" + sharedHooks + "'",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.hooksPath",
        GIT_CONFIG_VALUE_0: sharedHooks,
      },
    );
    let output = `[${performance.now()} ms] started`;
    creation.child.stdout?.on("data", (chunk) => {
      output += `\n[${performance.now()} ms] ${chunk}`;
      if (output.includes("scaffold inputs ready")) ready.resolve();
    });
    // A creator killed at its time limit names no step itself: say how far it came, and when.
    creation.catch((error) => {
      error.message += `\nSignal ${error.signal}; its output until then:\n${output}`;
    });
    void creation.then(() => ready.reject(new Error("Checker did not start")), ready.reject);
    const cleanReplay = async () => {
      await ready.promise;
      // The first checker may already be writing its outputs when the inputs are copied.
      for (const name of await readdir(world)) {
        if ([".git", "node_modules", "artifact.json", "web", "replay-screenshots"].includes(name))
          continue;
        await cp(path.join(world, name), path.join(fresh, name), { recursive: true });
      }
      await exec("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], {
        cwd: fresh,
        encoding: "utf8",
        env: clean,
        timeout: 30_000,
      });
      await writeFile(path.join(fresh, "artifact.json"), "{}\n");
      return exec("npm", ["run", "check"], {
        cwd: fresh,
        encoding: "utf8",
        env: { ...clean, NODE_OPTIONS: `--import=${parent}` },
        timeout: 30_000,
      });
    };
    const checkPublication = async () => {
      const created = await creation;
      expect(created.stdout).toContain("World created and quest replay passed");
      expect(created.stdout).toContain(
        "Published private world: https://github.com/octocat/world\n",
      );
      expect(repositoryExists).toBe(true);

      expect(
        await Promise.all(
          ["index", "config", "HEAD"].map((name) => readFile(path.join(foreignGit, name))),
        ),
      ).toEqual(foreignState);
      expect(await readdir(sharedHooks)).toEqual(["sentinel"]);
      expect(await readFile(path.join(sharedHooks, "sentinel"), "utf8")).toBe(
        "shared hooks stay unchanged\n",
      );
      expect(run("git", ["config", "--local", "--get", "core.hooksPath"], world).trim()).toBe(
        ".git/hooks",
      );
      expect(await readFile(path.join(world, ".git/hooks/pre-push"), "utf8")).toContain(
        "git lfs pre-push",
      );
      expect(run("git", ["branch", "--show-current"], world).trim()).toBe("main");
      expect(run("git", ["rev-list", "--count", "HEAD"], world).trim()).toBe("1");
      // The scaffold commits with the placeholder address; publishing rewrites it to the noreply one.
      expect(run("git", ["log", "-1", "--format=%an <%ae>", "main@{1}"], world).trim()).toBe(
        "Fixture author <world-author@users.invalid>",
      );
      expect(run("git", ["log", "-1", "--format=%an <%ae>"], world).trim()).toBe(
        "Fixture author <42+octocat@users.noreply.github.com>",
      );
      expect(run("git", ["rev-parse", "main"], remote).trim()).toBe(
        run("git", ["rev-parse", "HEAD"], world).trim(),
      );
      expect(await readFile(path.join(world, "world-brief.yaml"))).toEqual(await readFile(brief));
      expect(
        await readFile(path.join(world, ".assetgrove/art-direction/BIBLE.md"), "utf8"),
      ).toContain("-Fixture lighthouse hall");
      expect(
        JSON.parse(await readFile(path.join(world, ".assetgrove/profile.json"), "utf8")),
      ).toMatchObject({
        format: "assetgrove-target-profile/2",
        frames: { width: 32, height: 32 },
        style: { edges: "crisp" },
      });
      expect(await readFile(path.join(world, "assets/source/.gitattributes"), "utf8")).toContain(
        "filter=lfs",
      );
      expect(await readFile(path.join(world, ".github/workflows/check.yml"), "utf8")).toContain(
        "npm run check",
      );
      const pack = JSON.parse(run("git", ["show", "HEAD:pack/manifest.json"], world));
      const referral = pack.policies.find(
        ({ id }: { id: string }) => id === "brief.crisis-referral",
      );
      expect(
        JSON.parse(run("git", ["show", `HEAD:pack/resources/${referral.path}`], world)),
      ).toMatchObject({
        type: "clockgrove.crisis-referral-policy",
        resource: "In the United States, call or text 988 for the Suicide & Crisis Lifeline.",
      });
      expect(JSON.parse(run("git", ["show", "HEAD:deploy/crisis-judge.json"], world))).toEqual({
        crisisJudge: {
          modelAlias: "operator.crisis-referral",
          model: "google/gemini-2.5-flash-lite",
          priceUsdPerMTok: { input: 0.1, output: 0.4 },
          maxOutputTokens: 64,
        },
      });
      const manifest = JSON.parse(run("git", ["show", "HEAD:package.json"], world));
      expect(
        run(path.join(world, "node_modules/.bin/assetgrove"), ["--version"], world).trim(),
      ).toBe("1.8.4");
      const toolchainVersion = await sourceVersion("world-toolchain");
      expect(manifest.dependencies.clockgrove).toBe(toolchainVersion);
      expect(manifest.clockgrove).toMatchObject({
        creatorVersion: await sourceVersion("create-clockgrove"),
        protocolVersion: 1,
        version: toolchainVersion,
      });
      const lock = JSON.parse(run("git", ["show", "HEAD:package-lock.json"], world));
      const archive = await readFile(path.join(world, ".clockgrove/toolchain.tgz"));
      expect(archive.equals(await readFile(toolchain))).toBe(true);
      expect(lock.packages["node_modules/clockgrove"]).toMatchObject({
        version: toolchainVersion,
        resolved: `https://registry.npmjs.org/clockgrove/-/clockgrove-${toolchainVersion}.tgz`,
        integrity: `sha512-${createHash("sha512").update(archive).digest("base64")}`,
      });
      expect(await readFile(env.ASSETGROVE_CONFIG, "utf8")).toBe(
        JSON.stringify({
          format: "assetgrove-settings/2",
          stateDir: path.join(scratch, "original-state"),
        }),
      );
      expect(run("git", ["status", "--porcelain"], world).trim()).toBe("");
      expect(run("git", ["ls-files", ".clockgrove"], world).trim().split("\n")).toEqual([
        ".clockgrove/assetgrove-1.8.4.tgz",
        ".clockgrove/assetgrove-key-recipe.json",
        ".clockgrove/browser.mjs",
        ".clockgrove/check.mjs",
        ".clockgrove/key-recipe.mjs",
        ".clockgrove/playwright-core.tgz",
        ".clockgrove/replay-world.mjs",
        ".clockgrove/toolchain.tgz",
      ]);
      expect(
        run("git", ["ls-files", "--others", "--exclude-per-directory=.gitignore"], world),
      ).toBe("");
    };
    const replay = await together(
      cleanReplay(),
      checkPublication(),
      ready.promise.then(() =>
        together(
          expect(
            cli(["--brief", brief, "--look", look, "--dir", failed, "--author", "Fixture author"], {
              ...refusal,
              ASSETGROVE_CONFIG: failedConfig,
              PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: path.join(scratch, "missing-chromium"),
            }),
          ).rejects.toThrow(
            "Quest replay failed while loading the world; no screenshot was captured",
          ),
          expect(cli(["--brief", brief, "--dir", world])).rejects.toThrow("--dir must be empty"),
        ),
      ),
      expect(
        cli(["--brief", brief, "--dir", noLfs], { PATH: gitOnly, GIT_EXEC_PATH: gitOnly }),
      ).rejects.toThrow("Git LFS is required"),
      expect(
        cli(["--brief", large, "--look", missingLook, "--dir", path.join(scratch, "large-world")]),
      ).rejects.toThrow(`ENOENT: no such file or directory, open '${missingLook}'`),
      expect(
        cli(["--brief", invalid, "--dir", path.join(scratch, "invalid-world")]),
      ).rejects.toThrow('"path":"view.dimension"'),
    );
    run("git", [`--work-tree=${fresh}`, "diff", "--exit-code", "HEAD"], world);
    expect(
      run(
        "git",
        [`--work-tree=${fresh}`, "ls-files", "--others", "--exclude-per-directory=.gitignore"],
        world,
      ),
    ).toBe("");
    expect(await readFile(failedConfig, "utf8")).toBe(failedSettings);
    expect(() => run("git", ["rev-parse", "--verify", "HEAD"], failed)).toThrow();
    expect(
      await readFile(path.join(failed, ".assetgrove/art-direction/BIBLE.md"), "utf8"),
    ).toContain("Fixture look override");
    expect(replay.stdout).toContain(`Checker cwd: ${await realpath(scratch)}`);
    expect(replay.stdout).toContain("Quest replay passed: 17 steps");
    await expect(readdir(noLfs)).rejects.toMatchObject({ code: "ENOENT" });
    await mkdir(path.join(world, "art"));
    const image = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aBZkAAAAASUVORK5CYII=",
      "base64",
    );
    await writeFile(path.join(world, "art/proof.png"), image);
    run("git", ["add", "art/proof.png"], world);
    run("git", ["commit", "-m", "Prove LFS"], world);
    expect(run("git", ["show", "HEAD:art/proof.png"], world)).toBe(
      `version https://git-lfs.github.com/spec/v1\noid sha256:${createHash("sha256").update(image).digest("hex")}\nsize 68\n`,
    );
    expect(run("git", ["lfs", "ls-files"], world)).toContain("art/proof.png");
    await writeFile(path.join(world, "world-brief.yaml"), await readFile(invalid));
    const checked = spawnSync(process.execPath, [path.join(world, ".clockgrove/check.mjs")], {
      cwd: scratch,
      env,
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(checked.status).toBe(1);
    expect(checked.stdout).toContain('"path":"view.dimension"');
    expect(await readFile(path.join(scratch, "artifact.json"), "utf8")).toBe(
      "unrelated parent artifact\n",
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(scratch, { recursive: true, force: true, maxRetries: 10 });
  }
});
