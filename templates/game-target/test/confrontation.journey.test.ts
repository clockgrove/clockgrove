import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { it } from "vitest";

it("plays both fixture confrontation outcomes in Chromium and restores consequences across reload", async () => {
  const output = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "confrontation-browser-"));
  try {
    execFileSync(
      process.execPath,
      [path.resolve(import.meta.dirname, "../scripts/confrontation-proof.mjs"), output],
      { timeout: 30_000, stdio: ["ignore", "inherit", "inherit"] },
    );
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});
