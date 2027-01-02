import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { tierEntry } from "../../scripts/test-tiers.mjs";

test("nightly soak command exposes the complete engine and route matrix", async () => {
  const root = new URL("../../", import.meta.url);
  const pkg = JSON.parse(await readFile(new URL("package.json", root), "utf8"));
  expect(pkg.scripts["test:soak"]).toBe("node packages/testkit/src/soak/suite.mjs");
  expect(tierEntry(fileURLToPath(import.meta.url))?.tier).toBe(2);
  const run = spawnSync(process.execPath, ["packages/testkit/src/soak/suite.mjs", "--help"], {
    cwd: root,
    encoding: "utf8",
  });
  expect(run.status, run.stderr).toBe(0);
  expect(run.stdout).toContain("scenario/native × off/scripted; default horizon 365 days.");
});
