import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it("packed plugin installs each harness layout with real bundled tools and preserves existing skills", async () => {
  const scratch = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "world-plugin-"));
  const run = (command: string, args: string[]) =>
    execFileSync(command, args, {
      cwd: scratch,
      encoding: "utf8",
      env: {
        ...process.env,
        npm_config_cache: process.env.SCAFFOLD_TEST_NPM_CACHE!,
        npm_config_offline: "true",
      },
      timeout: 30_000,
    });
  const bin = (name: string, args: string[]) =>
    run(path.join(scratch, "node_modules/.bin", name), args);
  try {
    run("npm", [
      "install",
      "--offline",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      process.env.SCAFFOLD_TEST_TARBALL!,
    ]);
    const installed = path.join(scratch, "node_modules/create-clockgrove-world");
    const original = await readFile(
      path.join(installed, "plugin/skills/make-a-world/SKILL.md"),
      "utf8",
    );
    expect(
      JSON.parse(await readFile(path.join(installed, "plugin/.claude-plugin/plugin.json"), "utf8"))
        .name,
    ).toBe("make-a-world");
    expect(bin("create-clockgrove-world", ["--help"])).toContain("--brief");
    expect(bin("assetgrove", ["--help"])).toContain("init");
    const prices = JSON.parse(bin("assetgrove-prices", ["--json"]));
    expect(prices.length).toBeGreaterThan(0);
    expect(
      prices.every(
        (price: { usd: number; listedOn: string }) =>
          Number.isFinite(price.usd) && price.listedOn.length > 0,
      ),
    ).toBe(true);
    const brief = path.resolve(import.meta.dirname, "../../../worlds/fixture/world-brief.yaml");
    expect(
      JSON.parse(bin("clockgrove", ["brief", "check", "--brief", brief])).result.brief.name,
    ).toBe("Fixture lighthouse hall");
    for (const [harness, location] of [
      ["claude", ".clockgrove/make-a-world/plugin/skills/make-a-world"],
      ["codex", ".agents/skills/make-a-world"],
      ["copilot", ".github/skills/make-a-world"],
    ] as const) {
      const project = path.join(scratch, harness);
      const args = ["--harness", harness, "--directory", project];
      const result = JSON.parse(bin("make-a-world-install", args));
      expect(result.harness).toBe(harness);
      expect(await readFile(path.join(project, location, "SKILL.md"), "utf8")).toBe(original);
      const tools = JSON.parse(
        await readFile(path.join(project, location, "references/installed-tools.json"), "utf8"),
      );
      expect(run(tools.assetgrove[0], [...tools.assetgrove.slice(1), "--help"])).toContain("init");
      if (harness === "claude")
        expect(result.launch).toEqual([
          "claude",
          "--plugin-dir",
          path.join(project, ".clockgrove/make-a-world/plugin"),
        ]);
      expect(() => bin("make-a-world-install", args)).toThrow();
      expect(await readFile(path.join(project, location, "SKILL.md"), "utf8")).toBe(original);
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
