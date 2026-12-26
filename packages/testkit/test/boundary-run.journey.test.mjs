// test-tier: 0
// test-seconds: 2
// test-claim: Two syntax checks share each parse and identical dependency scans share one result.
import assert from "node:assert/strict";
import path from "node:path";
import { it } from "vitest";
import { scanDependencies, withBoundaryRun } from "../../../scripts/boundary-run.mjs";
import { assertCapabilitySourceNeutral } from "../../../scripts/capability-boundaries.mjs";
import { assertCloudflareBoundary } from "../../../scripts/cloudflare-boundaries.mjs";

it("shares parses across capability and Cloudflare checks and scans only identical requests once", async () => {
  const root = path.resolve(import.meta.dirname, "../../..");
  const files = ["one", "two"].map((name) => [
    `packages/application/src/${name}.ts`,
    "type State = DurableObjectState; import 'outside';",
  ]);
  const parsed = [];
  let scans = 0;
  await withBoundaryRun(
    root,
    async () => {
      // Each check is the first reader of one file, so bypassing the
      // shared parser in either one fails the intermediate count.
      const [second, text] = files[1];
      const refuseProvider = (file, source) => {
        assert.throws(() => assertCloudflareBoundary(source, file), {
          message: `${file}: Cloudflare structural type DurableObjectState is confined to adapters`,
        });
      };
      refuseProvider(second, text);
      assert.deepEqual(parsed, [path.resolve(root, second)]);
      for (const [file, source] of files) {
        const absolute = path.resolve(root, file);
        assert.throws(() => assertCapabilitySourceNeutral(source, absolute), {
          message: `${absolute}: application contracts may reference only inward project-owned modules`,
        });
      }
      const expected = files.map(([file]) => path.resolve(root, file)).reverse();
      assert.deepEqual(parsed, expected);
      for (const [file, source] of files) refuseProvider(file, source);
      assert.deepEqual(parsed, expected);
      const [file] = files[0];
      assertCapabilitySourceNeutral("const ok = true;", file);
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
