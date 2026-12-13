import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it("packed world preserves the budget and resolves the saved key recipe for the current developer", async () => {
  const scratch = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "key-budget-"));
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
  try {
    await writeFile(env.GIT_CONFIG_GLOBAL, "");
    await mkdir(path.dirname(env.ASSETGROVE_CONFIG));
    await writeFile(
      env.ASSETGROVE_CONFIG,
      JSON.stringify({
        format: "assetgrove-settings/2",
        stateDir: path.join(scratch, "original-state"),
      }),
    );
    const world = path.join(scratch, "world");
    expect(
      run("npm", [
        "exec",
        "--offline",
        "--yes",
        "--package",
        process.env.SCAFFOLD_TEST_TARBALL!,
        "--",
        "create-clockgrove-world",
        "--brief",
        path.resolve(import.meta.dirname, "../../../worlds/fixture/world-brief.yaml"),
        "--look",
        path.resolve(import.meta.dirname, "../plugin/skills/make-a-world/references/look.json"),
        "--dir",
        world,
        "--author",
        "Fixture author",
      ]),
    ).toContain("World created and quest replay passed");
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
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
