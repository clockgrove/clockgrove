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
  execFileSync("vitest", ["run", "--config", "vitest.config.ts"], {
    stdio: "inherit",
    env: { ...process.env, SCAFFOLD_TEST_TARBALL: tarball },
  });
} finally {
  await rm(scratch, { recursive: true, force: true });
}
