import { resolve } from "node:path";
import { validateNativeSoakHorizon } from "../../../../packages/testkit/src/soak/native.mjs";
import { nativeQualificationContext } from "./native-qualification-context.ts";

const [directory, horizon] = process.argv.slice(2);
if (process.argv.length !== 4 || !directory)
  throw new Error("Usage: native-soak-cli.mjs <output-directory> <horizon-days:1..365>");
const horizonDays = validateNativeSoakHorizon(Number(horizon));

await nativeQualificationContext.run(
  { file: "apps/runtime/test/world-owner/native-soak-cli.mjs", run: "native fixture soak" },
  async () => {
    const { runNativeSoak } = await import("./native-soak.ts");
    await runNativeSoak(resolve(directory), horizonDays);
  },
);
