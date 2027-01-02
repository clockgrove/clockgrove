#!/usr/bin/env node
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

const usage = "Usage: node scripts/check-world-pack.mjs --pack <pack-directory>";

let options;
try {
  const { values, tokens } = parseArgs({
    options: { pack: { type: "string" } },
    strict: true,
    allowPositionals: false,
    tokens: true,
  });
  if (tokens.length !== 1 || !values.pack || values.pack.startsWith("--")) throw new Error(usage);
  options = { pack: resolve(values.pack) };
  if (!(await stat(options.pack)).isDirectory())
    throw new Error(`Not a directory: ${options.pack}`);
} catch (error) {
  console.error(`${error.message}\n${usage}`);
  process.exitCode = 2;
}

if (options && process.exitCode === undefined) {
  await import("../packages/simulator/cli/typescript-hooks.mjs");
  const { checkExternalPackWithFindings } = await import(
    "../packages/simulator/test/conformance/external.ts"
  );
  const { ConformanceFailure } = await import("../packages/simulator/test/conformance/failure.ts");
  try {
    const result = await checkExternalPackWithFindings(options.pack);
    console.info(JSON.stringify({ status: "ok", ...result }));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = error instanceof ConformanceFailure ? 1 : 70;
  }
}
