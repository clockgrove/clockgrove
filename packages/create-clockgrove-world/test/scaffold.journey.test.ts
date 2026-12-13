import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { writeServiceSeams } from "./service-seams.js";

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
      `[core]\n\thooksPath = ${sharedHooks}\n\texcludesFile = ${globalIgnore}\n`,
    );
    await mkdir(path.dirname(env.ASSETGROVE_CONFIG));
    await writeFile(
      env.ASSETGROVE_CONFIG,
      JSON.stringify({
        format: "assetgrove-settings/2",
        stateDir: path.join(scratch, "original-state"),
      }),
    );
    const tarball = process.env.SCAFFOLD_TEST_TARBALL!;
    const world = path.join(scratch, "world");
    const fixture = await readFile(path.join(root, "worlds/fixture/world-brief.yaml"), "utf8");
    // A schema-valid name that starts with "-" must reach Assetgrove as a value, not an option.
    const brief = path.join(scratch, "world-brief.yaml");
    await writeFile(brief, fixture.replace("name: Fixture", "name: -Fixture"));
    const skillLook = path.resolve(
      import.meta.dirname,
      "../plugin/skills/make-a-world/references/look.json",
    );

    const cli = (args: string[], extraEnv = {}) =>
      run(
        "npm",
        [
          "exec",
          "--offline",
          "--yes",
          "--package",
          tarball,
          "--",
          "create-clockgrove-world",
          ...args,
        ],
        scratch,
        extraEnv,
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
    const created = await promisify(execFile)(
      "npm",
      [
        "exec",
        "--offline",
        "--yes",
        "--package",
        tarball,
        "--",
        "create-clockgrove-world",
        ...["--brief", brief, "--look", skillLook, "--dir", world, "--author", "Fixture author"],
        ...["--github", "octocat/world"],
      ],
      {
        cwd: scratch,
        encoding: "utf8",
        timeout: 30_000,
        env: {
          ...env,
          NODE_OPTIONS: `--import=${await writeServiceSeams(scratch)}`,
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
      },
    );
    expect(created.stdout).toContain("World created and quest replay passed");
    expect(created.stdout).toContain("Published private world: https://github.com/octocat/world\n");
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
    expect(run("npm", ["run", "check"], world)).toContain("Quest replay passed: 17 steps");
    expect(run("git", ["status", "--porcelain"], world).trim()).toBe("");
    expect(run("git", ["ls-files", ".clockgrove"], world).trim().split("\n")).toEqual([
      ".clockgrove/assetgrove-0.3.10.tgz",
      ".clockgrove/assetgrove-key-recipe.json",
      ".clockgrove/browser.mjs",
      ".clockgrove/check.mjs",
      ".clockgrove/key-recipe.mjs",
      ".clockgrove/playwright-core.tgz",
      ".clockgrove/replay-world.mjs",
      ".clockgrove/toolchain.tgz",
    ]);
    expect(run("git", ["ls-files", "--others", "--exclude-per-directory=.gitignore"], world)).toBe(
      "",
    );
    const profilePath = path.join(world, ".assetgrove/profile.json");
    const profile = JSON.parse(await readFile(profilePath, "utf8"));
    profile.spend = { ...profile.spend, projectLimitUsd: 3 };
    await writeFile(profilePath, `${JSON.stringify(profile, null, 2)}\n`);
    const savedRecipe = await readFile(
      path.join(world, ".clockgrove/assetgrove-key-recipe.json"),
      "utf8",
    );
    expect(savedRecipe).not.toContain(scratch);
    const saved = JSON.parse(savedRecipe);
    expect(
      saved.steps.find((step: { id: string }) => step.id === "claude-code.deny-read").rules,
    ).toEqual({
      permissionsDeny: ["Read(~/.claude.json)", "Read(//<configDir>/**)", "Read(//<stateDir>/**)"],
      sandboxDenyRead: ["~/.claude.json", "<configDir>", "<stateDir>"],
    });
    const currentConfig = path.join(scratch, "current-config");
    const currentState = path.join(scratch, "current-state");
    await mkdir(currentConfig);
    const settingsPath = path.join(currentConfig, "settings.json");
    await writeFile(
      settingsPath,
      JSON.stringify({ format: "assetgrove-settings/2", stateDir: currentState }),
    );
    const recipe = JSON.parse(
      run(process.execPath, [".clockgrove/key-recipe.mjs"], world, {
        ASSETGROVE_CONFIG: settingsPath,
      }),
    );
    expect(
      recipe.steps.find((step: { id: string }) => step.id === "claude-code.deny-read").rules,
    ).toEqual({
      permissionsDeny: [
        "Read(~/.claude.json)",
        `Read(/${currentConfig}/**)`,
        `Read(/${currentState}/**)`,
      ],
      sandboxDenyRead: ["~/.claude.json", currentConfig, currentState],
    });
    expect(
      recipe.steps.find((step: { id: string }) => step.id === "claude-code.deny-edit").rules,
    ).toEqual({
      permissionsDeny: [`Edit(/${currentConfig}/**)`, `Edit(/${currentState}/**)`],
    });
    expect(await readFile(path.join(world, ".clockgrove/assetgrove-key-recipe.json"), "utf8")).toBe(
      savedRecipe,
    );
    expect(recipe.harness).toBe("claude-code");
    const registration = recipe.steps.find(
      (step: { id: string }) => step.id === "claude-code.user-scope",
    );
    expect(registration.detail).toContain(
      `node ${world}/node_modules/@clockgrove/assetgrove/dist/cli.js mcp`,
    );
    const registrationBinary = registration.detail.match(/node (.+) mcp/u)![1];
    const pinnedAssetgrove = JSON.parse(
      await readFile(path.resolve(import.meta.dirname, "../package.json"), "utf8"),
    ).dependencies["@clockgrove/assetgrove"];
    expect(
      JSON.parse(
        await readFile(
          path.join(world, "node_modules/@clockgrove/assetgrove/package.json"),
          "utf8",
        ),
      ).version,
    ).toBe(pinnedAssetgrove);
    expect(run(process.execPath, [registrationBinary, "--version"], world).trim()).toBe(
      pinnedAssetgrove,
    );
    expect(JSON.parse(await readFile(profilePath, "utf8")).spend.projectLimitUsd).toBe(3);
    run("git", ["add", ".assetgrove/profile.json"], world);
    run("git", ["commit", "-m", "Set world budget before key setup"], world);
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
    expect(() => cli(["--brief", brief, "--dir", world])).toThrow("--dir must be empty");
    const installed = (await readdir(path.join(env.npm_config_cache, "_npx")))[0];
    if (!installed) throw new Error("The packed CLI was not installed in the invocation cache");
    const bin = path.join(
      env.npm_config_cache,
      "_npx",
      installed,
      "node_modules/create-clockgrove-world/bin/cli.mjs",
    );
    const gitOnly = path.join(scratch, "git-only");
    await mkdir(gitOnly);
    await symlink(run("which", ["git"]).trim(), path.join(gitOnly, "git"));
    const noLfs = path.join(scratch, "no-lfs");
    expect(() =>
      run(process.execPath, [bin, "--brief", brief, "--dir", noLfs], scratch, {
        PATH: gitOnly,
        GIT_EXEC_PATH: gitOnly,
      }),
    ).toThrow("Git LFS is required");
    await expect(readdir(noLfs)).rejects.toMatchObject({ code: "ENOENT" });
    const look = path.join(scratch, "look.json");
    await writeFile(look, JSON.stringify({ perspectiveDescription: "Fixture look override" }));
    const failed = path.join(scratch, "failed-world");
    expect(() =>
      cli(["--brief", brief, "--look", look, "--dir", failed, "--author", "Fixture author"], {
        PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: path.join(scratch, "missing-chromium"),
      }),
    ).toThrow("Quest replay failed while loading the world; no screenshot was captured");
    expect(() => run("git", ["rev-parse", "--verify", "HEAD"], failed)).toThrow();
    expect(
      await readFile(path.join(failed, ".assetgrove/art-direction/BIBLE.md"), "utf8"),
    ).toContain("Fixture look override");
    expect(await readFile(env.ASSETGROVE_CONFIG, "utf8")).toBe(
      JSON.stringify({
        format: "assetgrove-settings/2",
        stateDir: path.join(scratch, "original-state"),
      }),
    );
    // The checker echoes the whole brief; a valid brief over 1 MiB must get past the check.
    const large = path.join(scratch, "large.yaml");
    await writeFile(
      large,
      fixture.replace(/^pitch: .*$/mu, `pitch: ${"A lighthouse keeper waits. ".repeat(60_000)}`),
    );
    const missingLook = path.join(scratch, "missing-look.json");
    expect(() =>
      cli(["--brief", large, "--look", missingLook, "--dir", path.join(scratch, "large-world")]),
    ).toThrow(`ENOENT: no such file or directory, open '${missingLook}'`);
    const invalid = path.join(scratch, "invalid.yaml");
    await writeFile(
      invalid,
      (await readFile(brief, "utf8")).replace("dimension: 2d", "dimension: invalid"),
    );
    expect(() => cli(["--brief", invalid, "--dir", path.join(scratch, "invalid-world")])).toThrow(
      '"path":"view.dimension"',
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(scratch, { recursive: true, force: true });
  }
});

it("packed portable recipes preserve separate protections after equal or nested source paths", async () => {
  const scratch = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "recipe-overlap-"));
  try {
    const cache = process.env.SCAFFOLD_TEST_NPM_CACHE!;
    const installed = (await readdir(path.join(cache, "_npx")))[0];
    const asset = path.join(
      cache,
      "_npx",
      installed!,
      "node_modules/create-clockgrove-world/node_modules/@clockgrove/assetgrove/dist",
    );
    const helper = path.join(asset, "cli/key-recipe.js");
    const currentConfig = path.join(scratch, "developer-config");
    const currentState = path.join(scratch, "developer-state");
    await mkdir(currentConfig);
    await writeFile(
      path.join(currentConfig, "settings.json"),
      JSON.stringify({ format: "assetgrove-settings/2", stateDir: currentState }),
    );
    for (const nested of [false, true]) {
      const originalConfig = path.join(scratch, nested ? "nested" : "equal");
      await mkdir(originalConfig);
      const originalSettings = path.join(originalConfig, "settings.json");
      await writeFile(
        originalSettings,
        JSON.stringify({
          format: "assetgrove-settings/2",
          stateDir: nested ? path.join(originalConfig, "state") : originalConfig,
        }),
      );
      for (const harness of ["claude-code", "copilot-cli"]) {
        const world = path.join(scratch, `${nested}-${harness}`);
        await mkdir(world);
        execFileSync("git", ["init", "--initial-branch=main"], { cwd: world });
        const env = { ...process.env, ASSETGROVE_CONFIG: originalSettings };
        const initialized = JSON.parse(
          execFileSync(
            process.execPath,
            [
              path.join(asset, "cli.js"),
              "init",
              "--directory",
              world,
              "--world=Fixture",
              "--harness",
              harness,
              "--json",
            ],
            { cwd: world, env, encoding: "utf8" },
          ),
        );
        const saved = execFileSync(process.execPath, [helper, "--portable"], {
          cwd: world,
          env,
          encoding: "utf8",
          input: JSON.stringify({
            harness,
            steps: initialized.steps.filter((step: { id: string }) =>
              step.id.startsWith(`${harness}.`),
            ),
          }),
        });
        expect(saved).not.toContain(originalConfig);
        await mkdir(path.join(world, ".clockgrove"));
        await writeFile(path.join(world, ".clockgrove/assetgrove-key-recipe.json"), saved);
        const resolved = JSON.parse(
          execFileSync(process.execPath, [helper], {
            cwd: world,
            env: { ...env, ASSETGROVE_CONFIG: path.join(currentConfig, "settings.json") },
            encoding: "utf8",
          }),
        );
        const deny = resolved.steps.find(
          (step: { id: string }) => step.id === `${harness}.deny-read`,
        );
        if (harness === "claude-code") {
          expect(deny.rules).toEqual({
            permissionsDeny: [
              "Read(~/.claude.json)",
              `Read(/${currentConfig}/**)`,
              `Read(/${currentState}/**)`,
            ],
            sandboxDenyRead: ["~/.claude.json", currentConfig, currentState],
          });
        } else {
          expect(deny.rules.sandboxDenyRead).toEqual([
            "~/.copilot/mcp-config.json",
            currentConfig,
            currentState,
          ]);
          expect(deny.detail).toContain(currentConfig);
          expect(deny.detail).toContain(currentState);
        }
      }
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
