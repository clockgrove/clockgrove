import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleLocalWorker } from "../local/world.js";

// The staging commands run in child processes, so they need the same path as the journeys, and share
// what they compile of the repository's sources (packages/simulator/cli/typescript-hooks.mjs).
export default async function setup() {
  if (process.env.CLOCKGROVE_TEST_LOCAL_WORKER) return;
  const owner = await mkdtemp(join(tmpdir(), "clockgrove-local-worker-"));
  const cleanup = () => rm(owner, { recursive: true, force: true });
  try {
    const compiled = join(owner, "compiled");
    await mkdir(compiled);
    process.env.CLOCKGROVE_TYPESCRIPT_CACHE = compiled;
    process.env.CLOCKGROVE_TEST_LOCAL_WORKER = await bundleLocalWorker(owner);
  } catch (error) {
    delete process.env.CLOCKGROVE_TYPESCRIPT_CACHE;
    await cleanup();
    throw error;
  }
  return async () => {
    delete process.env.CLOCKGROVE_TEST_LOCAL_WORKER;
    delete process.env.CLOCKGROVE_TYPESCRIPT_CACHE;
    await cleanup();
  };
}
