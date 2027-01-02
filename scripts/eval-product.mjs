import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readProductRubric, recordProductReport } from "./product-eval/report.mjs";

const root = path.resolve(import.meta.dirname, "..");
const candidate = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: root,
  encoding: "utf8",
}).trim();
const output = path.join(root, ".qualification/product");
const committedRubric = execFileSync(
  "git",
  ["cat-file", "blob", `${candidate}:tests/evals/product/rubric.json`],
  { cwd: root },
);

async function observe() {
  const scratch = await mkdtemp(path.join(tmpdir(), "clockgrove-product-"));
  try {
    const observations = path.join(scratch, "observations.json");
    const guide = path.join(scratch, "guide.json");
    execFileSync(
      "pnpm",
      [
        "run",
        "test:runtime",
        "apps/runtime/test/product-eval.journey.postgres.test.ts",
        "apps/runtime/test/field-guide-firsthand.journey.postgres.test.ts",
      ],
      {
        cwd: root,
        stdio: "inherit",
        env: {
          ...process.env,
          CLOCKGROVE_PRODUCT_OBSERVATIONS: observations,
          CLOCKGROVE_PRODUCT_GUIDE: guide,
        },
      },
    );
    const result = JSON.parse(await readFile(observations, "utf8"));
    // Only the completed native guide journey writes this receipt.
    result.disclosures.push(...JSON.parse(await readFile(guide, "utf8")));
    return result;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

assert.equal(process.argv.length, 2, "usage: pnpm eval:product");
await recordProductReport(
  output,
  candidate,
  await readProductRubric(undefined, committedRubric),
  observe,
);
// A second set of fresh worlds must reproduce the first report byte for byte.
await recordProductReport(
  output,
  candidate,
  await readProductRubric(undefined, committedRubric),
  observe,
);
console.log(path.join(output, candidate, "report.json"));
