import { execFileSync } from "node:child_process";
import { copyFile, cp, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { build } from "esbuild";

export async function stageLocalWorld(root, scratch, stage, inputs) {
  // database/lib.mjs resolves db/schema and db/migrations two levels above its module.
  const local = path.join(stage, "bin/local");
  const host = await build({
    absWorkingDir: root,
    entryPoints: ["scripts/dev-world.mjs"],
    outfile: path.join(local, "dev-world.mjs"),
    bundle: true,
    metafile: true,
    minify: true,
    platform: "node",
    format: "esm",
    target: "node24",
    define: { CLOCKGROVE_STANDALONE: "true" },
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
  });
  for (const directory of ["db/schema", "db/migrations"])
    await cp(path.join(root, directory), path.join(stage, directory), { recursive: true });
  const config = path.join(scratch, "wrangler.json");
  const output = path.join(scratch, "worker");
  const meta = path.join(scratch, "worker.json");
  await writeFile(
    config,
    JSON.stringify({
      name: "clockgrove-world",
      main: path.join(root, "apps/runtime/local/world-entry.ts"),
      compatibility_date: "2026-10-01",
      compatibility_flags: ["nodejs_compat"],
    }),
  );
  const wrangler = createRequire(import.meta.url).resolve("wrangler/package.json");
  execFileSync(
    process.execPath,
    [
      path.join(path.dirname(wrangler), "bin/wrangler.js"),
      "deploy",
      "--dry-run",
      "--config",
      config,
      "--outdir",
      output,
      "--metafile",
      meta,
      "--minify",
    ],
    {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        HOME: scratch,
        TMPDIR: scratch,
        XDG_CONFIG_HOME: scratch,
        WRANGLER_SEND_METRICS: "false",
        CI: "true",
      },
    },
  );
  await copyFile(path.join(output, "world-entry.js"), path.join(local, "world-entry.js"));
  const worker = JSON.parse(await readFile(meta, "utf8"));
  for (const [manifest, base] of [
    [host.metafile, root],
    [worker, scratch],
  ]) {
    for (const file of Object.values(manifest.outputs))
      for (const [name, contribution] of Object.entries(file.inputs))
        if (contribution.bytesInOutput > 0) inputs.add(path.resolve(base, name));
  }
}
