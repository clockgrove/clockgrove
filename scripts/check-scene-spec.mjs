// The scene protocol specification (docs/protocols/scene-protocol.md) pins the digest of each
// contract it describes, so a contract change cannot land without its specification in the diff.
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { contractDigest } from "./contract-drift.mjs";

export const SCENE_SPEC = "docs/protocols/scene-protocol.md";
export const PINNED_SOURCES = [
  "packages/contracts/src/scene-protocol.ts",
  "packages/contracts/src/scene-connection.ts",
  "packages/contracts/src/scene-interactions.ts",
  "packages/contracts/src/scene-arrival.ts",
  "packages/contracts/src/scene-surfaces.ts",
  "packages/contracts/src/browser-protocol.ts",
  "packages/contracts/src/material.ts",
  "packages/contracts/src/spatial-units.ts",
  "packages/client/src/scene-stream.ts",
  "packages/client/src/world-client.ts",
];
const HEADER = "| Source | Digest |";
const ROW = /^\| `([^`]+)` \| `([0-9a-f]{64})` \|$/u;
const remedy = `update ${SCENE_SPEC}, then run node scripts/check-scene-spec.mjs . --generate`;

async function digests(root) {
  return Promise.all(
    PINNED_SOURCES.map(async (name) => {
      const text = await readFile(path.join(root, name), "utf8").catch(() => undefined);
      return [name, text === undefined ? undefined : contractDigest(name, text)];
    }),
  );
}

// The table's row lines, after its header and separator, up to the first line that is not a row.
async function table(root) {
  const lines = (await readFile(path.join(root, SCENE_SPEC), "utf8")).split("\n");
  const start = lines.indexOf(HEADER) + 2;
  if (start < 2) throw new Error(`${SCENE_SPEC} has no "${HEADER}" table; ${remedy}`);
  let end = start;
  while (lines[end]?.startsWith("|")) end++;
  return { lines, start, end };
}

export async function checkSceneSpec(root) {
  const { lines, start, end } = await table(root);
  const pinned = new Map();
  for (const line of lines.slice(start, end)) {
    const row = ROW.exec(line);
    if (!row) throw new Error(`${SCENE_SPEC}: malformed pinned row ${line}; ${remedy}`);
    pinned.set(row[1], row[2]);
  }
  const problems = [];
  for (const [name, digest] of await digests(root)) {
    if (digest === undefined) problems.push(`${name} is missing`);
    else if (!pinned.has(name)) problems.push(`${name} is not pinned`);
    else if (pinned.get(name) !== digest) problems.push(`${name} changed`);
  }
  for (const name of pinned.keys())
    if (!PINNED_SOURCES.includes(name)) problems.push(`${name} is pinned but not a pinned source`);
  if (!problems.length && [...pinned.keys()].join() !== PINNED_SOURCES.join())
    problems.push("the pinned rows are out of order");
  if (problems.length)
    throw new Error(`scene protocol specification drift: ${problems.join("; ")}; ${remedy}`);
}

export async function generateSceneSpec(root) {
  const { lines, start, end } = await table(root);
  const rows = [];
  for (const [name, digest] of await digests(root)) {
    if (digest === undefined) throw new Error(`${name} is missing`);
    rows.push(`| \`${name}\` | \`${digest}\` |`);
  }
  lines.splice(start, end - start, ...rows);
  await writeFile(path.join(root, SCENE_SPEC), lines.join("\n"));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.resolve(process.argv[2] ?? ".");
  const generate = process.argv.includes("--generate");
  await (generate ? generateSceneSpec(root) : checkSceneSpec(root));
  console.log(`${SCENE_SPEC} pinned contracts ${generate ? "written" : "verified"}`);
}
