// `pnpm run measure:step` (issue 2169): how long an act with a one-minute step after it takes in the
// Workers runtime, and a night of eight hours in one step, in Wickerfold, in Tallowmere and in the
// five-thing fixture world. It prints times and holds nothing to them. To compare two commits, run
// it in a checkout of each, one after the other, on a quiet machine.
import "./feature-lists.mjs";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { availableParallelism, cpus } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const WORLDS = ["wickerfold", "tallowmere", "fixture"];
const RUNS = 15;
const NIGHTS = 5;

const require = createRequire(path.join(root, "apps/runtime/package.json"));
const wrangler = createRequire(require.resolve("wrangler/package.json"));
const { Miniflare, convertV4MiniflareOptions } = wrangler("miniflare");
const bundled = await build({
  entryPoints: [path.join(root, "scripts/measure-step.worker.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "neutral",
  mainFields: ["module", "main"],
  conditions: ["workerd"],
  external: ["node:*"],
});
const worker = new Miniflare(
  convertV4MiniflareOptions({
    name: "measure-step",
    modules: true,
    script: bundled.outputFiles[0].text,
    compatibilityDate: "2026-10-01",
    compatibilityFlags: ["nodejs_compat"],
    // The worker reads nothing of where it was called from, so nothing is fetched to say it.
    cf: false,
  }),
);

/** The worker's answer, with the milliseconds until it came. */
async function ask(operation, body) {
  const from = performance.now();
  const response = await worker.dispatchFetch(
    `http://worker/${encodeURIComponent(operation)}`,
    body && { method: "POST", body: JSON.stringify(body) },
  );
  const text = await response.text();
  if (!response.ok) throw new Error(text);
  return { ms: performance.now() - from, ...JSON.parse(text) };
}

async function packOf(world) {
  const directory = path.join(root, "worlds", world);
  const base64 = (file) => readFile(path.join(directory, file), "base64");
  const files = { "manifest.json": await base64("manifest.json") };
  const under = path.join(directory, "resources");
  for (const entry of await readdir(under, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.relative(directory, path.join(entry.parentPath, entry.name));
    files[path.relative(under, path.join(directory, file))] = await base64(file);
  }
  return files;
}

const median = (values) => [...values].sort((a, b) => a - b)[values.length >> 1];

try {
  const lines = [];
  for (const world of WORLDS) {
    const { things } = await ask("open", await packOf(world));
    // A first day, untimed, warms the compiler.
    await ask("start");
    for (let run = 0; run < RUNS; run += 1) await ask("act and minute");
    await ask("night");
    const took = { "act and minute": [], night: [] };
    const time = async (operation) => {
      const idle = await ask("nothing");
      const { ms, events } = await ask(operation);
      took[operation].push({ ms: ms - idle.ms, events });
    };
    for (let night = 0; night < NIGHTS; night += 1) {
      await ask("start");
      for (let run = 0; run < RUNS / NIGHTS; run += 1) await time("act and minute");
      await time("night");
    }
    const cells = Object.values(took).flatMap((runs) => [
      median(runs.map(({ ms }) => ms)).toFixed(1),
      median(runs.map(({ events }) => events)),
    ]);
    lines.push(`| ${world} | ${things} | ${cells.join(" | ")} |`);
  }
  console.log(`Median milliseconds in workerd on ${cpus()[0].model} (${availableParallelism()} threads).

| World | Things | An act and a one-minute step | Their events | A night | Its events |
| --- | ---: | ---: | ---: | ---: | ---: |
${lines.join("\n")}`);
} finally {
  await worker.dispose();
}
