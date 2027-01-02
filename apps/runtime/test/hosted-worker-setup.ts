import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleLocalWorker, HOSTED_ENTRY } from "../local/world.js";

// Build once before the offline journeys compete for CPU. Each still starts its own Worker.
export default async function setup() {
  const owner = await mkdtemp(join(tmpdir(), "clockgrove-hosted-worker-"));
  const cleanup = () => rm(owner, { recursive: true, force: true });
  try {
    process.env.CLOCKGROVE_TEST_HOSTED_WORKER = await bundleLocalWorker(owner, HOSTED_ENTRY);
  } catch (error) {
    await cleanup();
    throw error;
  }
  return async () => {
    delete process.env.CLOCKGROVE_TEST_HOSTED_WORKER;
    await cleanup();
  };
}
