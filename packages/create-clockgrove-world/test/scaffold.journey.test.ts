import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it("packed create bin scaffolds a real checked world and stores committed art in LFS", async () => {
  const scratch = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "scaffold-consumer-"));
  const root = path.resolve(import.meta.dirname, "../../..");
  const env = {
    ...process.env,
    npm_config_offline: "true",
    npm_config_cache: process.env.SCAFFOLD_TEST_NPM_CACHE!,
    GIT_CONFIG_GLOBAL: path.join(scratch, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    ASSETGROVE_CONFIG: path.join(scratch, "developer-settings.json"),
  };
  const run = (command: string, args: string[], cwd = scratch, extraEnv = {}) =>
    execFileSync(command, args, {
      cwd,
      env: { ...env, ...extraEnv },
      encoding: "utf8",
      timeout: 30_000,
    });
  try {
    const sharedHooks = path.join(scratch, "shared-hooks");
    await mkdir(sharedHooks);
    await writeFile(path.join(sharedHooks, "sentinel"), "shared hooks stay unchanged\n");
    await writeFile(env.GIT_CONFIG_GLOBAL, `[core]\n\thooksPath = ${sharedHooks}\n`);
    await writeFile(env.ASSETGROVE_CONFIG, '{"format":"assetgrove-settings/2"}\n');
    const tarball = process.env.SCAFFOLD_TEST_TARBALL!;
    const world = path.join(scratch, "world");
    const brief = path.join(root, "worlds/fixture/world-brief.yaml");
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
    expect(
      cli(["--brief", brief, "--dir", world, "--author", "Fixture author"], {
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
      }),
    ).toContain("World created and quest replay passed");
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
    expect(run("git", ["log", "-1", "--format=%an <%ae>"], world).trim()).toBe(
      "Fixture author <world-author@users.invalid>",
    );
    expect(await readFile(path.join(world, "world-brief.yaml"))).toEqual(await readFile(brief));
    expect(
      await readFile(path.join(world, ".assetgrove/art-direction/BIBLE.md"), "utf8"),
    ).toContain("Fixture lighthouse hall");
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
    await mkdir(path.join(world, "art"));
    const image = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aBZkAAAAASUVORK5CYII=",
      "base64",
    );
    await writeFile(path.join(world, "art/proof.png"), image);
    run("git", ["add", "art/proof.png"], world);
    run("git", ["commit", "-m", "Prove LFS"], world);
    expect(run("git", ["show", "HEAD:art/proof.png"], world)).toMatch(
      /^version https:\/\/git-lfs.github.com\/spec\/v1\noid sha256:[a-f0-9]{64}\nsize 68\n$/u,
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
      '{"format":"assetgrove-settings/2"}\n',
    );
    const invalid = path.join(scratch, "invalid.yaml");
    await writeFile(
      invalid,
      (await readFile(brief, "utf8")).replace("dimension: 2d", "dimension: invalid"),
    );
    expect(() => cli(["--brief", invalid, "--dir", path.join(scratch, "invalid-world")])).toThrow(
      '"path":"view.dimension"',
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
