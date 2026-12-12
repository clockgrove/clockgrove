import "../../../simulator/cli/typescript-hooks.mjs";
import assert from "node:assert/strict";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { nativeQualificationContext } from "../../../../apps/runtime/test/world-owner/native-qualification-context.ts";
import { ownedSubprocess } from "../../../../scripts/lib/subprocess.mjs";
export async function qualifyNativeYear(directory, { horizonDays = 365 } = {}) {
  if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > 365)
    throw new Error("Native soak horizon must be 1..365 days");
  await mkdir(directory, { recursive: true });
  if ((await readdir(directory)).length !== 0)
    throw new Error("Qualification output must be empty");
  // Two25-minute route deadlines plus bootstrap/cleanup; the parent forcibly settles descendants.
  const result = await ownedSubprocess(
    process.execPath,
    [fileURLToPath(import.meta.url), "--native-child", resolve(directory), String(horizonDays)],
    {
      timeoutMs: 52 * 60_000,
      tee: true,
    },
  );
  assert.equal(result.error, undefined, result.stderr);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(await readFile(resolve(directory, "manifest.json"), "utf8"));
}

async function runNativeYear(directory, horizonDays) {
  return nativeQualificationContext.run(
    { file: "packages/testkit/src/soak/native-year.mjs", run: "native fixture soak" },
    async () => {
      const { runNativeSoak } = await import(
        "../../../../apps/runtime/test/world-owner/native-soak.ts"
      );
      return runNativeSoak(resolve(directory), horizonDays);
    },
  );
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv[2] === "--native-child")
    await runNativeYear(resolve(process.argv[3]), Number(process.argv[4]));
  else
    await qualifyNativeYear(resolve(process.argv[2] ?? ".qualification/native-soak"), {
      horizonDays: process.argv[3] === undefined ? 365 : Number(process.argv[3]),
    });
}
