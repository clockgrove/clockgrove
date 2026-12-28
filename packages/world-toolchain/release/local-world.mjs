import { execFileSync } from "node:child_process";
import { copyFile, cp, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { build } from "esbuild";

export async function stageLocalWorld(root, scratch, stage, inputs) {
  // database/lib.mjs resolves db/schema and db/migrations two levels above its module.
  const local = path.join(stage, "bin/local");
  // Keep native codecs and the provider library replaceable. Use exactly the
  // command's published dependencies, bundling only workspace code and the entry.
  const manifest = JSON.parse(
    await readFile(path.join(root, "apps/media-factory/package.json"), "utf8"),
  );
  const optionalDependencies = Object.fromEntries(
    Object.entries(manifest.dependencies).filter(
      ([, version]) => !version.startsWith("workspace:"),
    ),
  );
  const media = await build({
    absWorkingDir: root,
    stdin: {
      contents: 'import {main} from "./apps/media-factory/src/command.ts"; await main();',
      resolveDir: root,
    },
    outfile: path.join(local, "clockgrove-media"),
    external: Object.keys(optionalDependencies),
    platform: "node",
    format: "esm",
    target: "node24",
    metafile: true,
    bundle: true,
    minify: true,
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
  });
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
    [media.metafile, root],
    [host.metafile, root],
    [worker, scratch],
  ]) {
    for (const file of Object.values(manifest.outputs))
      for (const [name, contribution] of Object.entries(file.inputs))
        if (contribution.bytesInOutput > 0) inputs.add(path.resolve(base, name));
  }
  return optionalDependencies;
}
