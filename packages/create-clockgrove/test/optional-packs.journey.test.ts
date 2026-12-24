import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it("measures a picture, previews a style and scaffolds a free world when enabled search is not installed", async () => {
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
  const run = (command: string, args: string[]) =>
    execFileSync(command, args, {
      cwd: scratch,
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
      extensions: ["@clockgrove/assetgrove-search"],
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
    const look = path.join(scratch, "measured-look.json");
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
    const created = run(path.join(scratch, "node_modules/.bin/create-clockgrove"), [
      "--brief",
      path.resolve(import.meta.dirname, "../../../worlds/fixture/world-brief.yaml"),
      "--look",
      look,
      "--dir",
      path.join(scratch, "world"),
      "--author",
      "Fixture author",
    ]);
    expect(created).toContain("World created and quest replay passed");
    expect(await readFile(settings, "utf8")).toBe(before);
    expect(
      JSON.parse(await readFile(path.join(scratch, "world/.assetgrove/profile.json"), "utf8"))
        .format,
    ).toBe("assetgrove-target-profile/2");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
