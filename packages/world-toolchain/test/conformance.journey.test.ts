import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { installRuntime } from "./installed-runtime.js";

// Node 26's permission model also gates sockets (`--allow-net`); Node 24 has no such flag.
const NET = process.allowedNodeEnvironmentFlags.has("--allow-net") ? ["--allow-net"] : [];

it("installed pack check replays fixture goldens in Node and workerd and rejects a changed reference", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "toolchain-conformance-"));
  const root = resolve(import.meta.dirname, "../../..");
  try {
    const options = await installRuntime(scratch);
    const pack = join(scratch, "sample");
    await cp(join(root, "worlds/fixture"), pack, { recursive: true });
    const check = (name = "sample") =>
      spawnSync(
        process.execPath,
        [
          "--permission",
          `--allow-fs-read=${scratch}`,
          `--allow-fs-write=${scratch}`,
          "--allow-child-process",
          ...NET,
          join(scratch, "node_modules/.bin/clockgrove"),
          "pack",
          "check",
          "--pack",
          name,
        ],
        options,
      );
    const result = check();
    expect(result.status, result.stderr + result.stdout).toBe(0);
    const { reports } = JSON.parse(result.stdout).result;
    expect(reports).toHaveLength(4);
    for (const [index, scenario] of ["neutral-conformance", "rule-chain"].entries()) {
      const node = reports[index * 2];
      expect(node).toMatchObject({ pack: "sample", scenario, runtime: `node/${process.version}` });
      expect(reports[index * 2 + 1]).toMatchObject({
        pack: "sample",
        scenario,
        runtime: "Cloudflare-Workers (workerd)",
        bundleHash: node.bundleHash,
      });
    }
    // A pack with several facts, a list its format keeps sorted, builds the same from any order,
    // so its check gets as far as the scenarios it does not have.
    await cp(join(root, "examples/world-packs/bellwater"), join(scratch, "facts"), {
      recursive: true,
    });
    expect(JSON.parse(check("facts").stdout).refusal.code).toBe("scenario-golden-layout");
    const golden = join(pack, "goldens/neutral-conformance.json");
    const original = await readFile(golden);
    await writeFile(golden, "{}");
    const rejection = check();
    expect(rejection.status, rejection.stderr).toBe(1);
    expect(JSON.parse(rejection.stdout).refusal.code).toBe("golden-match");
    expect(await readFile(golden, "utf8")).toBe("{}");
    expect(await readFile(join(pack, "goldens/neutral-conformance.actual.json"))).toEqual(original);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
