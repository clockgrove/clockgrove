import assert from "node:assert/strict";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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
    [
      "--import",
      fileURLToPath(new URL("../../../simulator/cli/typescript-hooks.mjs", import.meta.url)),
      fileURLToPath(
        new URL("../../../../apps/runtime/test/world-owner/native-soak-cli.mjs", import.meta.url),
      ),
      resolve(directory),
      String(horizonDays),
    ],
    {
      timeoutMs: 52 * 60_000,
      tee: true,
    },
  );
  assert.equal(result.error, undefined, result.stderr);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(await readFile(resolve(directory, "manifest.json"), "utf8"));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (
    process.argv.length > 4 ||
    process.argv.slice(2).some((argument) => argument.startsWith("--"))
  )
    throw new Error("Usage: native-year.mjs [output-directory] [horizon-days]");
  await qualifyNativeYear(resolve(process.argv[2] ?? ".qualification/native-soak"), {
    horizonDays: process.argv[3] === undefined ? 365 : Number(process.argv[3]),
  });
}
