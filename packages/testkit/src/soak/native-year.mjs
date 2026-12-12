import "../../../simulator/cli/typescript-hooks.mjs";
import { mkdir, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { nativeQualificationContext } from "../../../../apps/runtime/test/world-owner/native-qualification-context.ts";
export async function qualifyNativeYear(directory, { horizonDays = 365 } = {}) {
  if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > 365)
    throw new Error("Native soak horizon must be 1..365 days");
  await mkdir(directory, { recursive: true });
  if ((await readdir(directory)).length !== 0)
    throw new Error("Qualification output must be empty");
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
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
  await qualifyNativeYear(resolve(process.argv[2] ?? ".qualification/native-soak"), {
    horizonDays: process.argv[3] === undefined ? 365 : Number(process.argv[3]),
  });
