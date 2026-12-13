import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it("packed portable recipes preserve literal separate protections after equal or nested source paths", async () => {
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
    const currentConfig = path.join(scratch, "developer-$$config-$&-$`-$'-<stateDir>");
    const currentState = path.join(scratch, "developer-$$ledger-$&-$`-$'-<configDir>-<game>");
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
