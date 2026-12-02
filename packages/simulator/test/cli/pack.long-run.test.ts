import { cp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { packBuild, packTest, REPO_ROOT, temporaryDirectory } from "./helpers.js";

// Long-run suite (pnpm test:long-run): `pack test` over the committed reference fixture pack, which
// pack.test.ts leaves out, built from a copy that keeps one small scenario. Every committed scenario
// is replayed once in Node per PR (conformance.test.ts) and once in workerd in
// conformance.long-run.test.ts, so this file proves the CLI path, not each scenario again.
const SCENARIO = "differential-perception";

let scratch: Awaited<ReturnType<typeof temporaryDirectory>>;
let referenceArtifact: string;

beforeAll(async () => {
  scratch = await temporaryDirectory();
  const pack = join(scratch.path, "reference");
  await cp(join(REPO_ROOT, "worlds/fixture/reference"), pack, { recursive: true });
  for (const directory of ["scenarios", "goldens"]) {
    const files = await readdir(join(pack, directory));
    expect(files).toContain(`${SCENARIO}.json`);
    for (const file of files)
      if (file !== `${SCENARIO}.json`) await rm(join(pack, directory, file), { force: true });
  }
  referenceArtifact = join(scratch.path, "reference.artifact");
  expect((await packBuild(pack, referenceArtifact)).run.exitCode).toBe(0);
});
afterAll(() => scratch.dispose());

describe("pack test", () => {
  it("passes every check for the committed reference fixture pack on one small scenario", async () => {
    const { run, envelope, checks } = await packTest(referenceArtifact);
    expect(run.exitCode).toBe(0);
    expect(envelope.status).toBe("ok");
    expect(envelope.refusal).toBeNull();
    expect(checks).toEqual([
      { name: "artifact-integrity", scenario: null, status: "passed" },
      { name: "seed-genesis", scenario: null, status: "passed" },
      { name: "scenario-assertions", scenario: SCENARIO, status: "passed" },
      { name: "golden-match", scenario: SCENARIO, status: "passed" },
    ]);
  });
});
