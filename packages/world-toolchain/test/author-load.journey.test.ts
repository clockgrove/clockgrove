// test-tier: 1
// test-seconds: 4.2
// test-claim: Author commands, conformance and the in-page host share the built pack and genesis state.
// test-reason: Seeds a world and starts the in-page host in a fresh Node module graph.
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, onTestFinished } from "vitest";

it("runs author tools and the in-page host from one pack", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "author-load-"));
  onTestFinished(() => rm(scratch, { recursive: true, force: true }));
  const output = execFileSync(
    process.execPath,
    [
      "--import",
      "./packages/simulator/cli/typescript-hooks.mjs",
      "packages/world-toolchain/test/author-load.mjs",
      scratch,
    ],
    {
      cwd: resolve(import.meta.dirname, "../../.."),
      encoding: "utf8",
    },
  );
  expect(output).toContain("Chart gallery ");
  expect(output).toContain("limit");
});
