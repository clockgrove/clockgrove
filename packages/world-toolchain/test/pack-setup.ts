import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  interface ProvidedContext {
    toolchainTarball: string;
  }
}

export default async function setup(project: TestProject) {
  const scratch = await mkdtemp(join(tmpdir(), "toolchain-archive-"));
  const cleanup = () => rm(scratch, { recursive: true, force: true });
  try {
    const tarball = execFileSync(
      process.execPath,
      [join(import.meta.dirname, "../release/pack.mjs"), scratch],
      {
        cwd: scratch,
        encoding: "utf8",
        timeout: 30_000,
        env: { ...process.env, NODE_PATH: "", TMPDIR: scratch },
      },
    ).trim();
    project.provide("toolchainTarball", tarball);
    return cleanup;
  } catch (error) {
    await cleanup();
    throw error;
  }
}
