import { createHash } from "node:crypto";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * A scenario's committed reference result: hashes of what a run records, not the run's output.
 * `sha256` covers the whole canonical output, so equal references mean equal bytes; `fields` and
 * each run's `parts` hash every top-level bundle field and every field of each named run, so a
 * mismatch names the part that differs. `bundleHash`, `pack`, `artifact` and each run's
 * `finalStateHash` are copied from the bundle for readers that report them.
 */
export interface ScenarioReference {
  readonly kind: typeof REFERENCE_KIND;
  readonly version: 1;
  /** Byte length of the canonical output. */
  readonly size: number;
  /** SHA-256 of the whole canonical output. */
  readonly sha256: string;
  readonly bundleHash: string;
  readonly pack: unknown;
  readonly artifact: unknown;
  /** SHA-256 of each top-level bundle field except `runs`, by field name. */
  readonly fields: Readonly<Record<string, string>>;
  readonly runs: readonly ReferenceRun[];
}

export interface ReferenceRun {
  readonly name: string;
  readonly finalStateHash: string;
  /** SHA-256 of each recorded field of the run except `name`, by field name. */
  readonly parts: Readonly<Record<string, string>>;
}

export const REFERENCE_KIND = "clockgrove.scenario-reference";

const hex = (text: string | Uint8Array): string => createHash("sha256").update(text).digest("hex");

/** SHA-256 of a scenario's full canonical output. */
export const outputHash = (bytes: Uint8Array): string => hex(bytes);

type Node = [string, unknown?];

function recordEntries(node: unknown, what: string): [string, Node][] {
  if (!Array.isArray(node) || node[0] !== "record" || !Array.isArray(node[1]))
    throw new Error(`${what} is not a canonical record`);
  return node[1] as [string, Node][];
}

/** A plain value of a canonical node (only strings and records of strings, as the copied fields are). */
function plain(node: Node): unknown {
  if (node[0] === "record")
    return Object.fromEntries(
      recordEntries(node, "value").map(([key, value]) => [key, plain(value)]),
    );
  if (node[0] === "null") return null;
  return node[1];
}

/** The reference of a scenario's canonical output bytes; throws when they are not a scenario bundle. */
export function scenarioReference(bytes: Uint8Array): ScenarioReference {
  const document: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (!Array.isArray(document) || typeof document[0] !== "string")
    throw new Error("the output is not canonical bytes");
  const top = new Map(recordEntries(document[1], "the output"));
  const runsNode = top.get("runs");
  if (runsNode === undefined || runsNode[0] !== "array" || !Array.isArray(runsNode[1]))
    throw new Error("the output has no runs");
  const fields: Record<string, string> = {};
  for (const [key, node] of top) if (key !== "runs") fields[key] = hex(JSON.stringify(node));
  const runs = (runsNode[1] as Node[]).map((runNode) => {
    const entries = new Map(recordEntries(runNode, "a run"));
    const parts: Record<string, string> = {};
    for (const [key, node] of entries) if (key !== "name") parts[key] = hex(JSON.stringify(node));
    return {
      name: String(plain(entries.get("name") ?? ["null"])),
      finalStateHash: String(plain(entries.get("finalStateHash") ?? ["null"])),
      parts,
    };
  });
  return {
    kind: REFERENCE_KIND,
    version: 1,
    size: bytes.length,
    sha256: hex(bytes),
    bundleHash: String(plain(top.get("bundleHash") ?? ["null"])),
    pack: plain(top.get("pack") ?? ["null"]),
    artifact: plain(top.get("artifact") ?? ["null"]),
    fields,
    runs,
  };
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sorted((value as Record<string, unknown>)[key])]),
    );
  return value;
}

/** The committed file bytes of a reference: JSON with sorted keys, two-space indent, final newline. */
export function referenceBytes(reference: ScenarioReference): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify(sorted(reference), null, 2)}\n`);
}

const isHash = (value: unknown) => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
const isHashes = (value: unknown) =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  Object.values(value).every(isHash);

/** The reference a committed file holds, or null when it is not a reference file. */
export function parseReference(bytes: Uint8Array): ScenarioReference | null {
  let value: any;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
  if (
    typeof value !== "object" ||
    value === null ||
    value.kind !== REFERENCE_KIND ||
    value.version !== 1 ||
    !Number.isSafeInteger(value.size) ||
    !isHash(value.sha256) ||
    !isHashes(value.fields) ||
    !Array.isArray(value.runs) ||
    !value.runs.every(
      (run: any) =>
        typeof run === "object" &&
        run !== null &&
        typeof run.name === "string" &&
        isHashes(run.parts),
    )
  )
    return null;
  return value as ScenarioReference;
}

export type ReferenceComparison =
  | { readonly match: true }
  | {
      readonly match: false;
      /** The reference of the output that was compared. */
      readonly actual: ScenarioReference;
      /** The sorted top-level bundle fields that differ (`runs` when any run differs). */
      readonly fields: readonly string[];
      /** Each differing part: a field name, or `runs[<run>].<part>` for a part of a named run. */
      readonly parts: readonly string[];
    };

function differingKeys(
  expected: Readonly<Record<string, string>>,
  actual: Readonly<Record<string, string>>,
): string[] {
  return [...new Set([...Object.keys(expected), ...Object.keys(actual)])]
    .sort()
    .filter((key) => expected[key] !== actual[key]);
}

const sameBytes = (left: Uint8Array, right: Uint8Array) =>
  left.length === right.length && left.every((byte, index) => byte === right[index]);

/**
 * Compares a scenario's canonical output with its committed reference bytes. Equal only when the
 * committed file is byte for byte the reference of the output, so the output's SHA-256 is the
 * recorded one and every copied value is right; otherwise the differing parts are named. A reference
 * that is not a reference file differs in every part.
 */
export function compareWithReference(
  referenceFile: Uint8Array,
  output: Uint8Array,
): ReferenceComparison {
  const actual = scenarioReference(output);
  if (sameBytes(referenceFile, referenceBytes(actual))) return { match: true };
  const expected = parseReference(referenceFile);
  if (expected === null)
    return {
      match: false,
      actual,
      fields: ["<reference is not a reference file>"],
      parts: ["<reference is not a reference file>"],
    };
  const parts = differingKeys(expected.fields, actual.fields);
  const fields = [...parts];
  const expectedRuns = new Map(expected.runs.map((run) => [run.name, run]));
  const actualRuns = new Map(actual.runs.map((run) => [run.name, run]));
  const runParts: string[] = [];
  const order = (runs: readonly ReferenceRun[]) => runs.map((run) => run.name).join(",");
  if (order(expected.runs) !== order(actual.runs))
    runParts.push(`runs (${order(expected.runs)} != ${order(actual.runs)})`);
  for (const name of [...new Set([...expectedRuns.keys(), ...actualRuns.keys()])]) {
    const left = expectedRuns.get(name);
    const right = actualRuns.get(name);
    if (left === undefined || right === undefined) continue;
    for (const part of differingKeys(left.parts, right.parts))
      runParts.push(`runs[${name}].${part}`);
  }
  if (runParts.length > 0) fields.push("runs");
  parts.push(...runParts);
  // Equal field and part hashes: the whole-output hash, a copied value or the file's layout differs.
  if (parts.length === 0)
    parts.push(
      expected.sha256 === actual.sha256 ? "<reference file contents>" : "<canonical encoding>",
    );
  return { match: false, actual, fields: fields.sort(), parts };
}

/** Where a scenario's full outputs are kept for review: `<pack>/outputs/<scenario>/`, git-ignored. */
export const outputsDirectory = (packDirectory: string, scenario: string): string =>
  join(packDirectory, "outputs", scenario);

/**
 * Keeps a scenario's full output as `outputs/<scenario>/<sha256>.json` and returns its path. The
 * directory keeps the output the reference records (when it was ever run here), this output, and,
 * when those are one file, the newest other output: at most two per scenario.
 */
export async function keepOutput(
  packDirectory: string,
  scenario: string,
  output: Uint8Array,
  referenceHash: string | null,
): Promise<string> {
  const directory = outputsDirectory(packDirectory, scenario);
  const hash = outputHash(output);
  const path = join(directory, `${hash}.json`);
  await mkdir(directory, { recursive: true });
  const present = await stat(path).then(
    (found) => found.size === output.length,
    () => false,
  );
  if (!present) await writeFile(path, output);
  const kept = new Set([hash, referenceHash]);
  const others = [];
  for (const name of await readdir(directory)) {
    const fileHash = name.endsWith(".json") ? name.slice(0, -".json".length) : name;
    if (kept.has(fileHash)) continue;
    others.push({ name, time: (await stat(join(directory, name))).mtimeMs });
  }
  others.sort((a, b) => b.time - a.time);
  const spare = hash === referenceHash ? 1 : 0;
  for (const { name } of others.slice(spare)) await rm(join(directory, name), { force: true });
  return path;
}

/** The kept full output a reference records, or null when no run here produced it. */
export async function keptOutputPath(
  packDirectory: string,
  scenario: string,
  referenceHash: string,
): Promise<string | null> {
  const path = join(outputsDirectory(packDirectory, scenario), `${referenceHash}.json`);
  return stat(path).then(
    () => path,
    () => null,
  );
}

/** The failure text of a mismatch: the differing parts and where both full outputs are. */
export async function describeMismatch(
  packDirectory: string,
  scenario: string,
  referenceHash: string | null,
  comparison: Extract<ReferenceComparison, { match: false }>,
  actualPath: string,
): Promise<string> {
  const expectedPath =
    referenceHash === null ? null : await keptOutputPath(packDirectory, scenario, referenceHash);
  const expected =
    expectedPath ??
    "not on this machine (run `pnpm run goldens:regenerate` on the commit that wrote the reference, before the change, to keep it there)";
  return `differing parts: ${comparison.parts.join(", ")}; full outputs in ${outputsDirectory(packDirectory, scenario)}: expected ${expected}, actual ${actualPath}`;
}

/**
 * The failure text of a test that compares one scenario output with its committed reference, or null
 * when they match. On a mismatch it keeps the actual output under `<pack>/outputs/<scenario>/` and
 * names the scenario, the differing parts and both full outputs, as the conformance suite does.
 */
export async function referenceMismatch(
  packDirectory: string,
  scenario: string,
  referenceFile: Uint8Array,
  output: Uint8Array,
): Promise<string | null> {
  const comparison = compareWithReference(referenceFile, output);
  if (comparison.match) return null;
  const referenceHash = parseReference(referenceFile)?.sha256 ?? null;
  const actualPath = await keepOutput(packDirectory, scenario, output, referenceHash);
  const text = await describeMismatch(
    packDirectory,
    scenario,
    referenceHash,
    comparison,
    actualPath,
  );
  return `scenario ${scenario}: reference mismatch: ${text}`;
}
