// test-tier: 0
// test-seconds: 2
// test-claim: Two syntax checks share each parse and identical dependency scans share one result.
import assert from "node:assert/strict";
import path from "node:path";
import { it } from "vitest";
import { scanDependencies, withBoundaryRun } from "../../scripts/boundary-run.mjs";
import { runtimeClockProblems } from "../../scripts/check-runtime-clock.mjs";
import { assertCloudflareBoundary } from "../../scripts/cloudflare-boundaries.mjs";

it("shares parses across clock and Cloudflare checks and scans only identical requests once", async () => {
  const root = path.resolve(import.meta.dirname, "../..");
  const files = ["one", "two"].map((name) => [
    `apps/runtime/src/${name}.ts`,
    "Date.now(); type State = DurableObjectState;",
  ]);
  const parsed = [];
  let scans = 0;
  await withBoundaryRun(
    root,
    async () => {
      assert.deepEqual(
        runtimeClockProblems(files),
        files.map(
          ([file]) =>
            `${file}:1: reads the wall clock directly; use apps/runtime/src/clock.ts (issue 625)`,
        ),
      );
      for (const [file, source] of files) {
        assert.throws(() => assertCloudflareBoundary(source, file), {
          message: `${file}: Cloudflare structural type DurableObjectState is confined to adapters`,
        });
      }
      assert.deepEqual(
        parsed,
        files.map(([file]) => path.resolve(root, file)),
      );
      const [file] = files[0];
      assert.deepEqual(runtimeClockProblems([[file, "const ok = true;"]]), []);
      assert.equal(parsed.length, 3);

      const entry = "tests/dependency-boundaries/forbidden-product-to-testkit.ts";
      const scan = () => scanDependencies([entry], { baseDir: root, maxDepth: 1 });
      const first = await scan();
      assert.ok(first.output.modules.some((module) => module.source === entry));
      assert.equal(await scan(), first);
      assert.equal(scans, 1);
      await scanDependencies([entry], { baseDir: root, maxDepth: 1 }, { mainFields: ["main"] });
      assert.equal(scans, 2);
    },
    { onParse: (file) => parsed.push(file), onScan: () => scans++ },
  );
});
