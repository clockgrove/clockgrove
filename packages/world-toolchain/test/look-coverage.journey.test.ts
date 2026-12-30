// test-tier: 1
// test-seconds: 15
// test-claim: The installed pack visible command reports the family piece and fallback for both lid states.
// test-reason: Uses the installed CLI and a source pack.
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { lighthouseSource, writePack } from "../../simulator/test/fixtures/winnability.js";
import { installToolchain } from "./installed-runtime.js";

it("checks open and closed lids even though the chest starts open", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "look-coverage-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  await installToolchain(cwd);
  await writePack(join(cwd, "pack"), await lighthouseSource((policy) => policy));
  await writeFile(
    join(cwd, "look.json"),
    JSON.stringify({
      facts: ["lid"],
      families: { "beacon.chest": "boxes" },
      pieces: { "family:boxes@lid=open": "open.svg", thing: "token.svg" },
    }),
  );
  const cli = createRequire(join(cwd, "test.js")).resolve("clockgrove/clockgrove");
  const stdout = execFileSync(
    process.execPath,
    [cli, "pack", "visible", "--pack", "pack", "--look", "look.json"],
    { cwd, encoding: "utf8" },
  );
  expect(JSON.parse(stdout).result.coverage).toEqual([
    {
      kind: "thing",
      id: "beacon.chest",
      fact: "lid",
      value: "open",
      fallback: false,
      piece: "family:boxes@lid=open",
    },
    {
      kind: "thing",
      id: "beacon.chest",
      fact: "lid",
      value: "closed",
      fallback: true,
      piece: "thing",
    },
  ]);
});
