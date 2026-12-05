// The bundled Worker of a Vitest run (issue 723). The run's global setup bundles the Worker the
// project provides as `runtimeWorker` once, with the wrangler its entry resolves, and hands the
// bundle to every test process through `CLOCKGROVE_RUNTIME_BUNDLE`; a test reads the bundle and
// never writes into it. A run with no `runtimeWorker` bundles nothing.
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { ownedSubprocess } from "../../../scripts/lib/subprocess.mjs";

export const runtimeBundleVariable = "CLOCKGROVE_RUNTIME_BUNDLE";

/**
 * Bundles the Worker at `main` into `<outdir>/bundle` with `wrangler deploy --dry-run`, using the
 * wrangler resolved from `main`'s directory. Returns the bundle's directory and its one script.
 */
export async function bundleWorker({
  name = "worker",
  main,
  compatibilityDate,
  compatibilityFlags = [],
  outdir,
}) {
  const wranglerPackage = createRequire(main).resolve("wrangler/package.json");
  const config = path.join(outdir, "wrangler.json");
  const output = path.join(outdir, "bundle");
  await writeFile(
    config,
    JSON.stringify({
      name,
      main,
      compatibility_date: compatibilityDate,
      compatibility_flags: compatibilityFlags,
    }),
  );
  const bundled = await ownedSubprocess(
    process.execPath,
    [
      path.join(path.dirname(wranglerPackage), "bin/wrangler.js"),
      "deploy",
      "--dry-run",
      "--config",
      config,
      "--outdir",
      output,
    ],
    {
      // Wrangler's own state and metrics stay out of the user's home.
      env: {
        PATH: process.env.PATH,
        HOME: outdir,
        XDG_CONFIG_HOME: outdir,
        WRANGLER_SEND_METRICS: "false",
        CI: "true",
      },
    },
  );
  if (bundled.error !== undefined || bundled.status !== 0)
    throw new Error(
      `bundling ${main} failed (${bundled.error ?? bundled.status}): ${bundled.stderr}`,
    );
  const entries = (await readdir(output)).filter((file) => file.endsWith(".js"));
  if (entries.length !== 1)
    throw new Error(`bundling ${main} made ${entries.length} scripts, not one: ${bundled.stderr}`);
  return { output, entry: entries[0] };
}

/** Vitest global setup: one bundle per run; a nested run uses the one it inherits. */
export default async function setup(project) {
  if (process.env[runtimeBundleVariable]) return;
  const worker = project.config.provide?.runtimeWorker;
  if (worker === undefined) return;
  const outdir = await mkdtemp(path.join(os.tmpdir(), "clockgrove-runtime-bundle-"));
  try {
    const { output, entry } = await bundleWorker({ ...worker, outdir });
    process.env[runtimeBundleVariable] = JSON.stringify({ output, entry });
  } catch (error) {
    await rm(outdir, { recursive: true, force: true });
    throw error;
  }
  return async () => {
    delete process.env[runtimeBundleVariable];
    await rm(outdir, { recursive: true, force: true });
  };
}
