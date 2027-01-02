import type { TestProject } from "vitest/node";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local JavaScript helpers have no declaration file.
import startServer from "../../../packages/testkit/src/postgres.mjs";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local JavaScript helpers have no declaration file.
import bundleRuntime from "../../../packages/testkit/src/runtime.mjs";
import buildLocalWorker from "./local-worker-setup.js";

type Teardown = (() => Promise<void>) | undefined;

declare module "vitest" {
  interface ProvidedContext {
    /** The project's local worlds share one build of the local Worker. */
    buildsLocalWorker: boolean;
  }
}

/** Vitest global setup: the run's server and Worker builds, made at once, for no test runs until all are. */
export default async function setup(project: TestProject) {
  const parts = await Promise.allSettled<Teardown>([
    startServer(),
    bundleRuntime(project),
    project.config.provide?.buildsLocalWorker ? buildLocalWorker() : undefined,
  ]);
  const teardown = async () => {
    for (const part of parts) if (part.status === "fulfilled") await part.value?.();
  };
  const failed = parts.find((part) => part.status === "rejected");
  if (failed) {
    await teardown();
    throw failed.reason;
  }
  return teardown;
}
