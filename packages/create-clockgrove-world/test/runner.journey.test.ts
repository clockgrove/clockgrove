import { execFileSync } from "node:child_process";
import path from "node:path";
import { expect, it } from "vitest";

it("package runner forwards a caller worker limit to the selected journey", () => {
  const output = execFileSync(
    process.execPath,
    [
      path.join(import.meta.dirname, "run.mjs"),
      "--maxWorkers=1",
      "--reporter=verbose",
      "test/requests.journey.test.ts",
    ],
    {
      cwd: path.resolve(import.meta.dirname, ".."),
      encoding: "utf8",
      env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
    },
  );
  expect(output).toContain("test/requests.journey.test.ts");
  expect(output).toContain(
    "request CLI retains private notes, verified issue links and exactly one completed notice",
  );
  expect(output).toMatch(/Test Files\s+1 passed \(1\)/u);
  expect(output).toMatch(/Tests\s+1 passed \(1\)/u);
});
