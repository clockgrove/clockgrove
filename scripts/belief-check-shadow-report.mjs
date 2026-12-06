import "../packages/simulator/cli/typescript-hooks.mjs";
import { readFile } from "node:fs/promises";

const { beliefCheckShadowReport } = await import(
  "../packages/application/src/belief-check-shadow.ts"
);
const [file] = process.argv.slice(2);
if (file === undefined) throw new Error("Pass a JSON file containing journal payloads.");
const records = JSON.parse(await readFile(file, "utf8"));
if (!Array.isArray(records)) throw new Error("Expected a JSON array of journal payloads.");
const checks = records.filter((record) => record?.pointId === "belief-check");
process.stdout.write(`${JSON.stringify(beliefCheckShadowReport(checks), null, 2)}\n`);
