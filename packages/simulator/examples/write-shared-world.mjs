import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import "../cli/typescript-hooks.mjs";

const [world, directory] = process.argv.slice(2);
if (!directory || !["station", "monastery"].includes(world))
  throw new Error("Expected station or monastery and a new output directory");
const { sharedSource } = await import("./shared-world.ts");
const { writePack } = await import("../test/fixtures/winnability.ts");
const { encodeResource } = await import("@clockgrove/world-pack-sdk");
const source = await sharedSource(world === "station");
const { id, version } = source.manifest;
const scenario = {
  kind: "clockgrove.scenario",
  schemaVersion: 1,
  name: "first-shift",
  pack: { id, version },
  steps: [{ kind: "advance", key: "work", mode: "fast-forward", to: 3600000n }],
  assertions: [
    {
      id: "sale",
      kind: "eventCount",
      operator: "eq",
      run: "main",
      eventType: "shop.paid",
      value: 1,
    },
    {
      id: "replay",
      kind: "path",
      operator: "eq",
      run: "main",
      path: ["replay", "matches"],
      value: true,
    },
  ],
};
await mkdir(directory);
await writePack(directory, source);
await mkdir(join(directory, "scenarios"));
await writeFile(join(directory, "scenarios/first-shift.json"), encodeResource(scenario));
await mkdir(join(directory, "goldens"));
await copyFile(
  join(import.meta.dirname, "../test/goldens/shared-worlds", world + ".json"),
  join(directory, "goldens/first-shift.json"),
);
