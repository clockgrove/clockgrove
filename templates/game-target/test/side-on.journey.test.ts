import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { it } from "vitest";

it("plays the side-on fixture in Chromium with ground walking and facing interaction", async () => {
  const output = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "side-on-browser-"));
  try {
    execFileSync(
      process.execPath,
      [path.resolve(import.meta.dirname, "../scripts/replay-side-on.mjs"), output],
      { timeout: 30_000, stdio: "pipe" },
    );
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});
