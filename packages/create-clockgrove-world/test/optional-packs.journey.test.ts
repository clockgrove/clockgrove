import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it("scaffolds another free world when search is enabled only in the first world", async () => {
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
  const run = (command: string, args: string[], cwd = scratch) =>
    execFileSync(command, args, {
      cwd,
      env,
      encoding: "utf8",
      timeout: 30_000,
    });
  try {
    await mkdir(path.dirname(settings));
    await writeFile(env.GIT_CONFIG_GLOBAL, "");
    const config = {
      format: "assetgrove-settings/2",
      stateDir: path.join(scratch, "state"),
      extensions: [] as string[],
      providers: { gateway: { adapter: "vercel-ai-gateway" } },
      // The real planner checks inherited proxy variables even without a provider call.
      environment: { allow: ["NODE_USE_ENV_PROXY", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"] },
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
    const cli = path.join(scratch, "node_modules/.bin/create-clockgrove-world");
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
    const search = path.dirname(
      createRequire(import.meta.url).resolve("@clockgrove/assetgrove-search/package.json"),
    );
    await symlink(
      search,
      path.join(scratch, "first/node_modules/@clockgrove/assetgrove-search"),
      "dir",
    );
    config.extensions.push("@clockgrove/assetgrove-search");
    await writeFile(settings, JSON.stringify(config));
    const before = await readFile(settings, "utf8");
    const assetgrove = path.join(scratch, "node_modules/.bin/assetgrove");
    const measured = JSON.parse(
      run(assetgrove, [
        "look",
        "sample",
        "--image",
        `${path.resolve(import.meta.dirname, "fixtures/skill-picture.png")}#use=local`,
        "--segment",
        "none",
        "--json",
      ]),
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
      run(assetgrove, [
        "bible",
        "preview",
        "--look",
        look,
        "--style-preset",
        "cozy-storybook",
        "--json",
      ]),
    );
    expect(preview.exitCode).toBe(0);
    expect(preview.fromLook).toContain("tokens.palette");
    expect(create("second")).toContain("World created and quest replay passed");
    const second = path.join(scratch, "second");
    const document = (args: string[]) => {
      const result = spawnSync(assetgrove, [...args, "--json"], {
        cwd: second,
        env,
        encoding: "utf8",
        timeout: 30_000,
      });
      expect(result.error).toBeUndefined();
      return JSON.parse(result.stdout);
    };
    // Invalid pack names are refused before registry access, after the real CLI context loads.
    expect(document(["extensions", "add", "../outside"]).error.code).toBe("invalid_input");
    const spec = path.join(second, "lantern.json");
    await writeFile(
      spec,
      JSON.stringify({
        kind: "still",
        assetId: "lantern",
        animationFamily: "idle",
        subject: "garden lantern",
      }),
    );
    const estimate = [
      "estimate",
      "plan",
      "--args",
      JSON.stringify({
        spec,
        bible: path.join(second, ".assetgrove/art-direction/BIBLE.md"),
        profile: path.join(second, ".assetgrove/profile.json"),
        out: path.join(second, "lantern-plan.json"),
      }),
    ];
    expect(document(estimate).error.code).toBe("extension_unavailable");
    // Restore only the real published package locally; no settings confirmation or model setup.
    run(
      "npm",
      ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--save-dev", search],
      second,
    );
    const forecast = document(estimate);
    expect(forecast.error).toBeUndefined();
    expect(forecast.exitCode).toBe(0);
    expect(forecast.forecastUsd).toBe(0.529392);
    expect(forecast.spend.limits[0].spentUsd).toBe(0);
    expect(forecast.nearMatches).toMatchObject({ searched: false, reason: "library-empty" });
    expect(await readFile(settings, "utf8")).toBe(before);
    expect(
      JSON.parse(await readFile(path.join(scratch, "second/.assetgrove/profile.json"), "utf8"))
        .format,
    ).toBe("assetgrove-target-profile/2");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
