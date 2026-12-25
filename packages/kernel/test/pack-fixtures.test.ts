// test-tier: 0
// test-seconds: 0.1
// test-claim: Every fixture pack and every hash-changing mutation of it still builds

import { describe, expect, it } from "vitest";
import { buildCase, hashChangeMutations, type OutputSummary } from "./pack-fixtures/evidence.js";
import { buildFixtureSource, type PackName, packSpecs } from "./pack-fixtures/index.js";

// Per-PR guard: the nightly long runs build these fixtures, so a fixture that stops building must fail here first.
const outcome = (output: OutputSummary) =>
  output.ok ? "built" : `${output.code} at ${output.path}`;

describe("pack fixtures", () => {
  it("every fixture pack and hash-change mutation still builds", async () => {
    const weatherSource = await buildFixtureSource("weather");
    const outcomes: Record<string, string> = {};
    for (const name of Object.keys(packSpecs) as PackName[]) {
      outcomes[name] = outcome((await buildCase(await buildFixtureSource(name))).output);
    }
    for (const [name, mutate] of hashChangeMutations) {
      outcomes[`weather/${name}`] = outcome((await buildCase(await mutate(weatherSource))).output);
    }
    expect(outcomes).toEqual(
      Object.fromEntries(Object.keys(outcomes).map((key) => [key, "built"])),
    );
  });
});
