import "../feature-lists.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { workerVariables } from "./deploy.mjs";
import { root } from "./evidence.mjs";

export async function compressedBytes({ config, wrangler }) {
  const directory = await mkdtemp(path.join(tmpdir(), "wave3-bundle-"));
  try {
    const build = path.join(directory, "build");
    const env = {
      PATH: process.env.PATH,
      HOME: directory,
      TMPDIR: directory,
      WRANGLER_SEND_METRICS: "false",
    };
    const release = spawnSync(process.execPath, ["scripts/ci/build.mjs", build], {
      cwd: root,
      stdio: "ignore",
      env,
    });
    assert(release.status === 0, "release bundle failed");
    // deploy.mjs publishes these prebuilt modules. Secret and Hyperdrive bindings
    // are deployment metadata and do not enter the compressed module bytes.
    const file = path.join(directory, "wrangler.json");
    await writeFile(
      file,
      JSON.stringify({
        ...wrangler,
        main: path.join(build, "worker/cloudflare-entry.js"),
        account_id: config.safeIds.cloudflareAccountId,
        vars: workerVariables(config, wrangler.vars),
      }),
    );
    const output = path.join(directory, "wrangler.jsonl");
    const published = spawnSync(
      path.join(root, "node_modules/.bin/wrangler"),
      [
        "deploy",
        "--config",
        file,
        "--no-bundle",
        "--dry-run",
        "--outdir",
        path.join(directory, "publish"),
      ],
      {
        cwd: root,
        stdio: "ignore",
        env: { ...env, WRANGLER_OUTPUT_FILE_PATH: output },
      },
    );
    assert(published.status === 0, "staging publication dry run failed");
    const records = (await readFile(output, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const bytes = records.find(
      (r) => r.type === "deploy" && r.worker_name === config.resources.worker,
    )?.bundle_size?.gzip_bytes;
    assert(Number.isSafeInteger(bytes) && bytes > 0, "missing staging bundle size");
    return bytes;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
