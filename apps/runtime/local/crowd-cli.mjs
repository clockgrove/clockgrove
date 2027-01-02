import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { nativeQualificationContext } from "../test/world-owner/native-qualification-context.ts";

const args = process.argv.slice(2);
if (args.length > 1 || (args.length && args[0] !== "--smoke"))
  throw new Error("Usage: pnpm run qualify:visitor-crowd [--smoke]");
const mode = args.length ? "smoke" : "qualification";

await nativeQualificationContext.run(
  { file: "apps/runtime/local/crowd-cli.mjs", run: `visitor crowd ${mode}` },
  async () => {
    const { qualifyCrowd } = await import("./crowd.ts");
    await withDisposableDatabase((fixture) => qualifyCrowd(fixture, mode), {
      deadlineMs: mode === "smoke" ? 45_000 : 25 * 60_000,
    });
  },
);
