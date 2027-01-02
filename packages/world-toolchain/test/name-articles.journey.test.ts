// test-tier: 1
// test-seconds: 12
// test-claim: Pack checks show one sentence and one list of unsettled entity names, and generated worlds start clear.
// test-reason: Runs the installed pack checker with workerd and the scaffold's brief generator.
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { installRuntime } from "./installed-runtime.js";

it("shows one advisory sentence for unmarked things and accepts deliberate bare names", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pack-names-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const options = await installRuntime(cwd);
  const references = resolve(
    import.meta.dirname,
    "../../create-clockgrove/plugin/skills/make-a-world/references",
  );
  const pack = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [join(cwd, "node_modules/.bin/clockgrove"), "pack", ...args],
      options,
    );
    expect(status, stderr + stdout).toBe(0);
    return JSON.parse(stdout).result;
  };

  const text = JSON.parse(await readFile(join(references, "night-market.json"), "utf8"));
  const [lamp, stones] = text.policy.entities;
  lamp.name = "lantern";
  stones.name = "pebbles";
  delete lamp.article;
  delete stones.article;
  await writeFile(join(cwd, "market.json"), JSON.stringify(text));
  pack("from-text", "--brief", "market.json", "--out", "market");
  const findings = [
    {
      code: "MISSING_ARTICLE",
      path: "policies/visitors.json#entities",
      message:
        "Check these names for a missing article: “You lit lantern.”, pebbles — add article, or set proper to true if the name stands alone.",
    },
  ];
  expect(pack("check", "--pack", "market").findings).toEqual(findings);
  expect(pack("validate", "--pack", "market").findings).toEqual(findings);

  lamp.article = "the";
  stones.proper = true;
  await writeFile(
    join(cwd, "market/resources/policies/visitors.json"),
    JSON.stringify(text.policy),
  );
  expect(pack("validate", "--pack", "market").findings).toEqual([]);

  pack("from-brief", "--brief", join(references, "brief.yaml"), "--out", "garden");
  expect(pack("validate", "--pack", "garden").findings).toEqual([]);
});
