import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import "./replay-browser.mjs";

it("scaffolds another free world when an add-on is installed only in the first world", async () => {
  const scratch = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "optional-world-"));
  const settings = path.join(scratch, "config/settings.json");
  const env = {
    ...process.env,
    ASSETGROVE_CONFIG: settings,
    npm_config_offline: "true",
    npm_config_cache: process.env.SCAFFOLD_TEST_NPM_CACHE!,
    GIT_CONFIG_GLOBAL: path.join(scratch, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const run = (command: string, args: string[]) => {
    try {
      return execFileSync(command, args, {
        cwd: scratch,
        env,
        encoding: "utf8",
        timeout: 30_000,
      });
    } catch (thrown) {
      const error = thrown as NodeJS.ErrnoException & { stdout: string; stderr: string };
      // A command killed at its limit names no step: show how far it came.
      if (error.code === "ETIMEDOUT")
        error.message += `\nIts output ended:\n${error.stdout.slice(-500)}${error.stderr}`;
      throw error;
    }
  };
  try {
    await mkdir(path.dirname(settings));
    await writeFile(env.GIT_CONFIG_GLOBAL, "");
    const config = {
      format: "assetgrove-settings/2",
      stateDir: path.join(scratch, "state"),
      extensions: [] as string[],
    };
    await writeFile(settings, JSON.stringify(config));
    run("npm", [
      "install",
      "--offline",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      process.env.SCAFFOLD_TEST_TARBALL!,
    ]);
    const cli = path.join(scratch, "node_modules/.bin/create-clockgrove");
    let look = path.resolve(
      import.meta.dirname,
      "../plugin/skills/make-a-world/references/look.json",
    );
    const create = (name: string) =>
      run(cli, [
        "--brief",
        path.resolve(import.meta.dirname, "../../../worlds/fixture/world-brief.yaml"),
        "--look",
        look,
        "--dir",
        path.join(scratch, name),
        "--author",
        "Fixture author",
      ]);
    expect(create("first")).toContain("World created and quest replay passed");
    config.extensions.push("@clockgrove/assetgrove-icons");
    await writeFile(settings, JSON.stringify(config));
    const before = await readFile(settings, "utf8");
    const world = path.join(scratch, "first");
    // The first world's own Assetgrove, with an add-on in the settings that it lacks so far.
    const inWorld = (...args: string[]) => {
      const result = spawnSync(path.join(world, "node_modules/.bin/assetgrove"), args, {
        cwd: world,
        env,
        encoding: "utf8",
        timeout: 30_000,
      });
      expect(result.error).toBeUndefined();
      return result.stdout;
    };
    const { dependencies } = JSON.parse(
      await readFile(path.resolve(import.meta.dirname, "../package.json"), "utf8"),
    );
    expect(inWorld("--version").trim()).toBe(dependencies["@clockgrove/assetgrove"]);
    expect(JSON.parse(inWorld("extensions", "--json")).error.code).toBe("extension_unavailable");
    // The name is refused before the registry is read, once the add-on context has loaded.
    expect(JSON.parse(inWorld("extensions", "add", "../outside", "--json")).error.code).toBe(
      "invalid_input",
    );
    const measured = JSON.parse(
      inWorld(
        "look",
        "sample",
        "--image",
        `${path.resolve(import.meta.dirname, "fixtures/skill-picture.png")}#use=local`,
        "--segment",
        "none",
        "--json",
      ),
    );
    expect(measured.exitCode).toBe(0);
    expect(measured.measured).toMatchObject({ width: 192, height: 192 });
    look = path.join(scratch, "measured-look.json");
    await writeFile(
      look,
      JSON.stringify({
        ...measured.look,
        perspectiveDescription: "Overhead garden",
      }),
    );
    const preview = JSON.parse(
      inWorld("bible", "preview", "--look", look, "--style-preset", "cozy-storybook", "--json"),
    );
    expect(preview.exitCode).toBe(0);
    expect(preview.fromLook).toContain("tokens.palette");
    const icons = path.dirname(
      createRequire(import.meta.url).resolve("@clockgrove/assetgrove-icons/package.json"),
    );
    await symlink(
      icons,
      path.join(scratch, "first/node_modules/@clockgrove/assetgrove-icons"),
      "dir",
    );
    expect(create("second")).toContain("World created and quest replay passed");
    expect(await readFile(settings, "utf8")).toBe(before);
    expect(
      JSON.parse(await readFile(path.join(scratch, "second/.assetgrove/profile.json"), "utf8"))
        .format,
    ).toBe("assetgrove-target-profile/2");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
