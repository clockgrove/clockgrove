// test-tier: 1 (30s)
// test-reason: Seeds a pack and asks a local HTTP endpoint for facts.
// test-seconds: 3
// test-claim: A refused build changes no files, and fact proposals resume only for skipped subjects.
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { packBuildCommand } from "../../cli/commands/pack.js";
import { buildPorts } from "../../cli/ports.js";
import { writeAuthoredLighthouse } from "../fixtures/authored-lighthouse.js";
import { temporaryDirectory } from "./helpers.js";

async function lighthouse() {
  const scratch = await temporaryDirectory();
  onTestFinished(scratch.dispose);
  const pack = join(scratch.path, "lighthouse");
  await writeAuthoredLighthouse(pack, {}, {});
  return pack;
}

it("rejects a wrong seed and rolls back the manifest when the opening record cannot be saved", async () => {
  const pack = await lighthouse();
  const file = join(pack, "manifest.json");
  const manifest = JSON.parse(await readFile(file, "utf8"));
  const out = join(pack, "built.json");
  const build = () => packBuildCommand(buildPorts({})).run({ "--pack": pack, "--out": out });
  const wrong = JSON.stringify({ ...manifest, expectedSeedProjectionHash: "0".repeat(64) });
  await writeFile(file, wrong);
  expect((await build()).refusal?.code).toBe("SEED_PROJECTION_MISMATCH");
  expect(await readFile(file, "utf8")).toBe(wrong);
  await expect(readFile(out)).rejects.toMatchObject({ code: "ENOENT" });

  // An authored fact forces a manifest rewrite. A directory blocks the final rename.
  manifest.facts = [{ subject: "beacon.lamp", fact: "mass", status: "proposed" }];
  manifest.openingRun = { durationMs: { $bigint: "1000" } };
  const before = JSON.stringify(manifest, null, 2);
  await writeFile(file, before);
  await mkdir(join(pack, "opening-run.json"));
  const names = await readdir(pack);
  expect((await build()).refusal).toMatchObject({
    code: "PACK_UNWRITABLE",
    message: "cannot save the opening record",
  });
  expect(await readFile(file, "utf8")).toBe(before);
  expect(await readdir(pack)).toEqual(names);
});

it("reports the remaining fact names and rebuilds a complete manifest without a model request", async () => {
  const pack = await lighthouse();
  const calls: string[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    calls.push(JSON.parse(body).subject);
    response.end('{"values":{}}');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    server.close();
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing proposal endpoint");
  const build = (name: string) =>
    packBuildCommand(
      buildPorts({
        FACT_PROPOSAL_URL: `http://127.0.0.1:${address.port}`,
        FACT_PROPOSAL_BUDGET: "8",
      }),
    ).run({ "--pack": pack, "--out": join(pack, name) });
  const partial = await build("partial");
  expect(partial.refusal).toBeNull();
  expect(partial.result).toMatchObject({
    missingFacts: [
      {
        subject: "beacon.store",
        facts: ["light", "weather", "ground", "grip", "passages", "footing"],
      },
    ],
  });
  expect(calls).toHaveLength(8);
  const complete = await build("complete");
  expect(complete.refusal).toBeNull();
  expect(complete.result).not.toHaveProperty("missingFacts");
  expect(calls.slice(8)).toEqual(["beacon.store"]);
  expect((await build("again")).result).toEqual(complete.result);
  expect(calls).toHaveLength(9);
  expect(await readFile(join(pack, "again"))).toEqual(await readFile(join(pack, "complete")));
});
