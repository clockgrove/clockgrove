import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const scratch = await mkdtemp(
  path.join(process.env.TMPDIR ?? tmpdir(), "create-world-test-package-"),
);
try {
  const tarball = execFileSync(
    process.execPath,
    [path.resolve(import.meta.dirname, "../release/pack.mjs"), scratch],
    { encoding: "utf8" },
  ).trim();
  const npmCache = path.join(scratch, "npm-cache");
  execFileSync(
    "npm",
    [
      "exec",
      "--offline",
      "--yes",
      "--ignore-scripts",
      "--cache",
      npmCache,
      "--package",
      tarball,
      "--",
      "create-clockgrove-world",
      "--help",
    ],
    { cwd: scratch, stdio: "inherit" },
  );
  execFileSync("vitest", ["run", "--config", "vitest.config.ts"], {
    stdio: "inherit",
    env: { ...process.env, SCAFFOLD_TEST_TARBALL: tarball, SCAFFOLD_TEST_NPM_CACHE: npmCache },
  });
} finally {
  await rm(scratch, { recursive: true, force: true });
}
