import { resolve } from "node:path";
import { nativeQualificationContext } from "./native-qualification-context.ts";

const [directory, horizon] = process.argv.slice(2);
const horizonDays = Number(horizon);
if (
  process.argv.length !== 4 ||
  !directory ||
  !Number.isInteger(horizonDays) ||
  horizonDays < 1 ||
  horizonDays > 365
)
  throw new Error("Usage: native-soak-cli.mjs <output-directory> <horizon-days:1..365>");

await nativeQualificationContext.run(
  { file: "apps/runtime/test/world-owner/native-soak-cli.mjs", run: "native fixture soak" },
  async () => {
    const { runNativeSoak } = await import("./native-soak.ts");
    await runNativeSoak(resolve(directory), horizonDays);
  },
);
