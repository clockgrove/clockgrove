import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    toolchainTarball: string;
  }
}

// Share only the release archive. Each consumer installs into its own empty project.
export default async function setup(project: TestProject) {
  const scratch = await mkdtemp(join(tmpdir(), "toolchain-release-"));
  const cleanup = () => rm(scratch, { recursive: true, force: true });
  try {
    const tarball = execFileSync(
      process.execPath,
      [join(import.meta.dirname, "../release/pack.mjs"), scratch],
      {
        cwd: scratch,
        encoding: "utf8",
        env: { ...process.env, NODE_PATH: "", TMPDIR: scratch },
        timeout: 30_000,
      },
    ).trim();
    project.provide("toolchainTarball", tarball);
    return cleanup;
  } catch (error) {
    await cleanup();
    throw error;
  }
}
