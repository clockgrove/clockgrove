import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";

import { canonicalBytes, sha256Hex } from "@clockgrove/kernel";

import { decodeCanonicalBytes } from "../src/canonical-decode.js";
import { REPO_ROOT } from "./repo.js";

/**
 * A scenario's committed reference result: hashes of what a run records, not the run's output.
 * It leaves out `kernel`, the engine's own list, which `packages/simulator/engine-list.txt` holds once
 * for every scenario, and `bundleHash`, which covers that list. `sha256` covers all the rest of the
 * canonical output, so equal references mean equal bytes outside the list; `fields` and each run's
 * `parts` hash every other top-level bundle field and every field of each named run, so a mismatch
 * names the part that differs. `pack`, `artifact` and each run's `finalStateHash` are copied from the bundle for readers that report them, and each run's `parity`
 * holds the hashes the runtime's Journal parity compares a Journal run with.
 */
export interface ScenarioReference {
  readonly kind: typeof REFERENCE_KIND;
  readonly version: typeof REFERENCE_VERSION;
  /** Byte length of the canonical output without the engine's list. */
  readonly size: number;
  /** SHA-256 of the canonical output without the engine's list (`outputHash`). */
  readonly sha256: string;
  readonly pack: unknown;
  readonly artifact: unknown;
  /** SHA-256 of each top-level bundle field except `runs`, `kernel` and `bundleHash`, by name. */
  readonly fields: Readonly<Record<string, string>>;
  readonly runs: readonly ReferenceRun[];
}

export interface ReferenceRun {
  readonly name: string;
  readonly finalStateHash: string;
  /** SHA-256 of each recorded field of the run except `name`, by field name. */
  readonly parts: Readonly<Record<string, string>>;
  /** Absent only when the run records no events, random state, schedule or commands. */
  readonly parity?: ReferenceParity;
  /** Hashes of the run's recorded events in blocks; absent when the run records no event list. */
  readonly eventBlocks?: EventBlocks;
}

/**
 * The run's recorded events cut into consecutive blocks of `size` events (the last may be shorter),
 * each hashed: `hashes` concatenates the first `EVENT_BLOCK_HEX` hex characters of each block's
 * SHA-256. Up to `EVENT_BLOCK_LIMIT` events a block is one event, so a mismatch names the first
 * differing event without the expected output; a longer run names the first differing block.
 */
export interface EventBlocks {
  readonly size: number;
  readonly hashes: string;
  /**
   * Set for a summarised run, whose output records no events: its blocks are the run's own
   * `summary.eventBlocks` (`EventBlockTree`), and neighbouring blocks combine into the next size.
   */
  readonly summarised?: true;
}

/** Hex characters kept per block hash (32 bits): they locate a difference, `sha256` proves equality. */
export const EVENT_BLOCK_HEX = 8;
/**
 * Decision: at most 4096 blocks (32 KiB of hashes) per run; the block size doubles from one event
 * until a run fits. Every committed run has under 4096 events, so every block is one event.
 */
export const EVENT_BLOCK_LIMIT = 4096;

/** What the runtime's Journal parity compares a Journal run of a committed scenario with. */
export interface ReferenceParity {
  /** The run's kernel events as a `KernelEventStream` digest, `<count>:<sha256>`. */
  readonly events: string;
  /** `valueHash` of the run's `randomState.after`. */
  readonly randomState: string;
  /** `valueHash` of the run's `schedule.remaining`. */
  readonly schedules: string;
  /** One entry per recorded command, in order. */
  readonly steps: readonly ReferenceStep[];
}

export interface ReferenceStep {
  /** `valueHash` of the step's `stepIdentity`. */
  readonly identity: string;
  /** `valueHash` of the step's `outcome`. */
  readonly outcome: string;
  /** Set on a retry step only: whether its outcome is a `revision-conflict` refusal. */
  readonly retryConflict?: boolean;
}

export const REFERENCE_KIND = "clockgrove.scenario-reference";
export const REFERENCE_VERSION = 2;

const hex = (text: string | Uint8Array): string => createHash("sha256").update(text).digest("hex");

type Rec = Record<string, any>;

/** Ordinary records and arrays (decoded records have no prototype), as the runtime's `plainValue`. */
function plainOf(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(plainOf);
  if (typeof value === "object" && value !== null) {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === null) {
      const copy: Record<string, unknown> = {};
      for (const key of Object.keys(value)) copy[key] = plainOf((value as Rec)[key]);
      return copy;
    }
  }
  return value;
}

/** SHA-256 of a value's canonical bytes: equal hashes mean equal values. */
export const valueHash = (value: unknown): string => sha256Hex(canonicalBytes(plainOf(value)));

/** What identifies a recorded command: its step, role, chunk and command ID. */
export const stepIdentity = (record: Rec) => ({
  step: record.step,
  role: record.role,
  chunk: record.chunk,
  commandId: record.commandId,
});

/**
 * An order-sensitive hash of kernel events, each without `attribution.authorityDecisionId`: the
 * Journal seals each event with the command's own authority decision, the simulator with a fixed one.
 */
export class KernelEventStream {
  private readonly hash = createHash("sha256");
  private digested: string | undefined;
  count = 0;

  add(event: unknown): void {
    if (this.digested !== undefined) throw new Error("the event stream is already digested");
    const plain = plainOf(event) as Rec;
    const { authorityDecisionId: _decision, ...attribution } = plain.attribution as Rec;
    const bytes = canonicalBytes({ ...plain, attribution });
    this.hash.update(`${bytes.length}:`);
    this.hash.update(bytes);
    this.count += 1;
  }

  /** `<count>:<sha256>`. */
  digest(): string {
    this.digested ??= `${this.count}:${this.hash.digest("hex")}`;
    return this.digested;
  }
}

/** The parity steps of a run's recorded commands. */
export const referenceSteps = (commands: readonly Rec[]): ReferenceStep[] =>
  commands.map((record) => ({
    identity: valueHash(stepIdentity(record)),
    outcome: valueHash(record.outcome),
    ...(record.role === "retry"
      ? { retryConflict: record.outcome?.code === "revision-conflict" }
      : {}),
  }));

/** The parity hashes of one decoded bundle run, or undefined when it lacks a recorded part. */
function runParity(run: Rec): ReferenceParity | undefined {
  if (
    !Array.isArray(run.events) ||
    !Array.isArray(run.commands) ||
    run.randomState?.after === undefined ||
    run.schedule?.remaining === undefined
  )
    return undefined;
  const events = new KernelEventStream();
  // `call`, `reducer` and a rule command's `ruleFiringId` annotate the record, not the kernel event.
  for (const { call: _call, reducer: _reducer, ruleFiringId: _firing, ...event } of run.events)
    events.add(event);
  return {
    events: events.digest(),
    randomState: valueHash(run.randomState.after),
    schedules: valueHash(run.schedule.remaining),
    steps: referenceSteps(run.commands),
  };
}

type Node = [string, unknown?];

function recordEntries(node: unknown, what: string): [string, Node][] {
  if (!Array.isArray(node) || node[0] !== "record" || !Array.isArray(node[1]))
    throw new Error(`${what} is not a canonical record`);
  return node[1] as [string, Node][];
}

/** The top-level fields a reference leaves out, as `referencedBundle` does. */
const UNREFERENCED: ReadonlySet<string> = new Set(["kernel", "bundleHash"]);

/**
 * The canonical output's top-level fields, and its canonical text without those a reference leaves
 * out. Throws when the output is not a bundle whose `bundleHash` is the hash of everything else in it,
 * so leaving that hash out of the reference hides no wrong one.
 */
function referencedOutput(bytes: Uint8Array): { top: Map<string, Node>; text: string } {
  const text = new TextDecoder().decode(bytes);
  const document: unknown = JSON.parse(text);
  if (
    !Array.isArray(document) ||
    typeof document[0] !== "string" ||
    JSON.stringify(document) !== text
  )
    throw new Error("the output is not canonical bytes");
  const entries = recordEntries(document[1], "the output");
  const without = (leftOut: (field: string) => boolean) =>
    JSON.stringify([document[0], ["record", entries.filter(([field]) => !leftOut(field))]]);
  const top = new Map(entries);
  if (plain(top.get("bundleHash") ?? ["null"]) !== hex(without((field) => field === "bundleHash")))
    throw new Error("the output's bundleHash is not the hash of its contents");
  return { top, text: without((field) => UNREFERENCED.has(field)) };
}

/** The hash a reference records for a scenario's canonical output: all of it but the engine's list. */
export const outputHash = (bytes: Uint8Array): string => hex(referencedOutput(bytes).text);

/** A plain value of a canonical node (only strings and records of strings, as the copied fields are). */
function plain(node: Node): unknown {
  if (node[0] === "record")
    return Object.fromEntries(
      recordEntries(node, "value").map(([key, value]) => [key, plain(value)]),
    );
  if (node[0] === "null") return null;
  return node[1];
}

/** The block size of a run with `count` events. */
export function eventBlockSize(count: number): number {
  let size = 1;
  while (Math.ceil(count / size) > EVENT_BLOCK_LIMIT) size *= 2;
  return size;
}

/** The block hashes of a run's canonical event nodes at `size`. */
function blockHashes(events: readonly Node[], size: number): string {
  let hashes = "";
  for (let start = 0; start < events.length; start += size) {
    const hash = createHash("sha256");
    for (const event of events.slice(start, start + size)) {
      const text = JSON.stringify(event);
      hash.update(`${text.length}:`);
      hash.update(text);
    }
    hashes += hash.digest("hex").slice(0, EVENT_BLOCK_HEX);
  }
  return hashes;
}

/** A run's recorded event list as canonical nodes, or undefined when it records none (summarised). */
function eventNodes(run: Map<string, Node>): Node[] | undefined {
  const events = run.get("events");
  return events?.[0] === "array" && Array.isArray(events[1]) ? (events[1] as Node[]) : undefined;
}

/** `#<index> <type> at <simulationTime>` of a canonical event node. */
function eventLabel(event: Node | undefined, index: number): string {
  if (event === undefined) return `no event #${index}`;
  const fields = new Map(event[0] === "record" ? recordEntries(event, "an event") : []);
  const value = (key: string) => {
    const node = fields.get(key);
    return node === undefined ? "?" : String(plain(node));
  };
  return `#${index} ${value("type")} at ${value("simulationTime")}`;
}

/** The canonical event nodes of each run of canonical output bytes, by run name. */
function runEvents(bytes: Uint8Array): Map<string, Node[] | undefined> {
  const document: unknown = JSON.parse(new TextDecoder().decode(bytes));
  const top = new Map(recordEntries((document as Node)[1], "the output"));
  const runs = top.get("runs");
  if (runs === undefined || runs[0] !== "array" || !Array.isArray(runs[1]))
    throw new Error("the output has no runs");
  const found = new Map<string, Node[] | undefined>();
  for (const runNode of runs[1] as Node[]) {
    const entries = new Map(recordEntries(runNode, "a run"));
    found.set(String(plain(entries.get("name") ?? ["null"])), eventNodes(entries));
  }
  return found;
}

/** Where a run's events first differ from its reference: a block range, or one event when exact. */
export interface FirstDifferingEvent {
  readonly run: string;
  /** The first event index that may differ: the first that does when `from === to`. */
  readonly from: number;
  /** The last event index of the first differing block. */
  readonly to: number;
  /** The expected event at `from`, known when the expected output is on this machine. */
  readonly expected?: string;
  /** The actual event at `from`. */
  readonly actual: string;
  /** Set when neither output records the events (a summarised run): only the index is known. */
  readonly summarised?: true;
}

/** The text of a first differing event, as failures print it. */
export function describeFirstEvent(first: FirstDifferingEvent): string {
  if (first.summarised) {
    const at = first.from === first.to ? `${first.from}` : `${first.from}..${first.to}`;
    return `runs[${first.run}].events[${at}] (a summarised run records only block hashes of its events)`;
  }
  if (first.from !== first.to)
    return `in runs[${first.run}].events[${first.from}..${first.to}] (the expected events are not on this machine; the actual block starts with ${first.actual})`;
  const expected = first.expected === undefined ? "" : `expected ${first.expected}, `;
  return `runs[${first.run}].events[${first.from}]: ${expected}actual ${first.actual}`;
}

/**
 * The first differing event of each run whose events differ from the reference's blocks, from the
 * actual output alone: the first block whose hash differs, recomputed at the reference's block size.
 */
function firstEventsFromBlocks(
  expected: ScenarioReference,
  actualReference: ScenarioReference,
  actualEvents: Map<string, Node[] | undefined>,
): FirstDifferingEvent[] {
  const found: FirstDifferingEvent[] = [];
  for (const run of expected.runs) {
    if (run.eventBlocks?.summarised) {
      const other = actualReference.runs.find(
        (candidate) => candidate.name === run.name,
      )?.eventBlocks;
      const first = other?.summarised ? firstSummarisedBlock(run.eventBlocks, other) : undefined;
      if (first !== undefined) found.push({ run: run.name, ...first });
      continue;
    }
    const events = actualEvents.get(run.name);
    if (run.eventBlocks === undefined || events === undefined) continue;
    const { size, hashes } = run.eventBlocks;
    const actual = blockHashes(events, size);
    if (actual === hashes) continue;
    let block = 0;
    while (
      hashes.slice(block * EVENT_BLOCK_HEX, (block + 1) * EVENT_BLOCK_HEX) ===
      actual.slice(block * EVENT_BLOCK_HEX, (block + 1) * EVENT_BLOCK_HEX)
    )
      block += 1;
    const from = block * size;
    found.push({
      run: run.name,
      from,
      to: from + size - 1,
      actual: eventLabel(events[from], from),
    });
  }
  return found;
}

/** `left + right` combined as `EventBlockTree` combines two blocks. */
const blockNode = (left: string, right: string) =>
  createHash("sha256")
    .update(left + right)
    .digest("hex")
    .slice(0, EVENT_BLOCK_HEX);

/** Summarised block hashes of `size` combined up to `target`, a power-of-two multiple of it. */
function combineBlocks(hashes: string, size: number, target: number): string[] {
  let blocks: string[] = hashes.match(new RegExp(`.{${EVENT_BLOCK_HEX}}`, "gu")) ?? [];
  for (let at = size; at < target; at *= 2) {
    const next: string[] = [];
    for (let index = 0; index < blocks.length; index += 2)
      next.push(
        index + 1 < blocks.length ? blockNode(blocks[index]!, blocks[index + 1]!) : blocks[index]!,
      );
    blocks = next;
  }
  return blocks;
}

/** The first differing block of two summarised runs, at the larger of their block sizes. */
function firstSummarisedBlock(
  expected: EventBlocks,
  actual: EventBlocks,
): Omit<FirstDifferingEvent, "run"> | undefined {
  const size = Math.max(expected.size, actual.size);
  const left = combineBlocks(expected.hashes, expected.size, size);
  const right = combineBlocks(actual.hashes, actual.size, size);
  const blocks = Math.max(left.length, right.length);
  let block = 0;
  while (block < blocks && left[block] === right[block]) block += 1;
  if (block === blocks) return undefined;
  const from = block * size;
  return { from, to: from + size - 1, actual: `#${from}`, summarised: true };
}

/**
 * Narrows block-level first differing events to the exact event, given both full outputs: the first
 * index in the block where the canonical events differ.
 */
export function exactFirstEvents(
  blocks: readonly FirstDifferingEvent[],
  expectedOutput: Uint8Array,
  actualOutput: Uint8Array,
): FirstDifferingEvent[] {
  const expectedEvents = runEvents(expectedOutput);
  const actualEvents = runEvents(actualOutput);
  return blocks.map((first) => {
    const left = expectedEvents.get(first.run);
    const right = actualEvents.get(first.run);
    if (left === undefined || right === undefined) return first;
    let index = first.from;
    while (
      index <= first.to &&
      (left[index] !== undefined || right[index] !== undefined) &&
      JSON.stringify(left[index]) === JSON.stringify(right[index])
    )
      index += 1;
    // Equal events in the block: only the reference's hashes differ; keep the block.
    if (index > first.to) return first;
    return {
      run: first.run,
      from: index,
      to: index,
      expected: eventLabel(left[index], index),
      actual: eventLabel(right[index], index),
    };
  });
}

function decodedBundle(bytes: Uint8Array): unknown {
  const decoded = decodeCanonicalBytes(bytes);
  if (!decoded.ok) throw new Error("the output is not canonical bytes");
  return decoded.value;
}

/**
 * The reference of a scenario's canonical output bytes; throws when they are not a scenario bundle.
 * `decoded`, when given, is the caller's own `decodeCanonicalBytes(bytes)` value, not decoded again.
 */
export function scenarioReference(bytes: Uint8Array, decoded?: unknown): ScenarioReference {
  const { top, text } = referencedOutput(bytes);
  const runsNode = top.get("runs");
  if (runsNode === undefined || runsNode[0] !== "array" || !Array.isArray(runsNode[1]))
    throw new Error("the output has no runs");
  const bundle = decoded ?? decodedBundle(bytes);
  const decodedRuns = (bundle as Rec).runs as Rec[];
  const fields: Record<string, string> = {};
  for (const [key, node] of top)
    if (key !== "runs" && !UNREFERENCED.has(key)) fields[key] = hex(JSON.stringify(node));
  const runs = (runsNode[1] as Node[]).map((runNode, index): ReferenceRun => {
    const entries = new Map(recordEntries(runNode, "a run"));
    const parts: Record<string, string> = {};
    for (const [key, node] of entries) if (key !== "name") parts[key] = hex(JSON.stringify(node));
    const parity = runParity(decodedRuns[index]!);
    const events = eventNodes(entries);
    const size = events === undefined ? 0 : eventBlockSize(events.length);
    const summarised = (decodedRuns[index]!.summary as Rec | undefined)?.eventBlocks as
      | Rec
      | undefined;
    return {
      name: String(plain(entries.get("name") ?? ["null"])),
      finalStateHash: String(plain(entries.get("finalStateHash") ?? ["null"])),
      parts,
      ...(parity === undefined ? {} : { parity }),
      ...(events === undefined ? {} : { eventBlocks: { size, hashes: blockHashes(events, size) } }),
      ...(events === undefined && summarised !== undefined
        ? {
            eventBlocks: {
              size: Number(summarised.size),
              hashes: String(summarised.hashes),
              summarised: true as const,
            },
          }
        : {}),
    };
  });
  return {
    kind: REFERENCE_KIND,
    version: REFERENCE_VERSION,
    size: Buffer.byteLength(text),
    sha256: hex(text),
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

const isEventBlocks = (value: any) =>
  typeof value === "object" &&
  value !== null &&
  Number.isSafeInteger(value.size) &&
  value.size >= 1 &&
  typeof value.hashes === "string" &&
  (value.summarised === undefined || value.summarised === true) &&
  new RegExp(`^(?:[0-9a-f]{${EVENT_BLOCK_HEX}})*$`, "u").test(value.hashes);

const isParity = (value: any) =>
  typeof value === "object" &&
  value !== null &&
  typeof value.events === "string" &&
  /^\d+:[0-9a-f]{64}$/u.test(value.events) &&
  isHash(value.randomState) &&
  isHash(value.schedules) &&
  Array.isArray(value.steps) &&
  value.steps.every(
    (step: any) =>
      typeof step === "object" &&
      step !== null &&
      isHash(step.identity) &&
      isHash(step.outcome) &&
      (step.retryConflict === undefined || typeof step.retryConflict === "boolean"),
  );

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
    value.version !== REFERENCE_VERSION ||
    !Number.isSafeInteger(value.size) ||
    !isHash(value.sha256) ||
    !isHashes(value.fields) ||
    !Array.isArray(value.runs) ||
    !value.runs.every(
      (run: any) =>
        typeof run === "object" &&
        run !== null &&
        typeof run.name === "string" &&
        isHashes(run.parts) &&
        (run.parity === undefined || isParity(run.parity)) &&
        (run.eventBlocks === undefined || isEventBlocks(run.eventBlocks)),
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
      /** Where each run's events first differ, at block level (see `exactFirstEvents`). */
      readonly events: readonly FirstDifferingEvent[];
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
 * committed file is byte for byte the reference of the output, so the SHA-256 of the output without
 * the engine's list is the recorded one and every copied value is right; otherwise the differing parts are named. A reference
 * that is not a reference file differs in every part.
 */
export function compareWithReference(
  referenceFile: Uint8Array,
  output: Uint8Array,
  decoded?: unknown,
): ReferenceComparison {
  const actual = scenarioReference(output, decoded);
  if (sameBytes(referenceFile, referenceBytes(actual))) return { match: true };
  const expected = parseReference(referenceFile);
  if (expected === null)
    return {
      match: false,
      actual,
      fields: ["<reference is not a reference file>"],
      parts: ["<reference is not a reference file>"],
      events: [],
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
  // Equal field and part hashes: the output's hash, a copied value or the file's layout differs.
  if (parts.length === 0)
    parts.push(
      expected.sha256 === actual.sha256 ? "<reference file contents>" : "<canonical encoding>",
    );
  const events = firstEventsFromBlocks(expected, actual, runEvents(output));
  return { match: false, actual, fields: fields.sort(), parts, events };
}

/** The git-ignored root of the review copies of this checkout's packs: `.scenario-outputs/`. */
export const OUTPUTS_ROOT = join(REPO_ROOT, ".scenario-outputs");

/**
 * Where a scenario's full outputs are kept for review, never inside `worlds/` or a pack: for a pack in
 * this checkout, `.scenario-outputs/<pack path>/<scenario>/` (`<pack path>` such as
 * `worlds/fixture/reference`); for a pack outside it (an external world, a test's temporary pack),
 * `<os temp>/clockgrove-scenario-outputs/<directory name>-<path hash>/<scenario>/`.
 */
export function outputsDirectory(packDirectory: string, scenario: string): string {
  return join(packOutputsDirectory(packDirectory), scenario);
}

/**
 * The directory holding every scenario's `outputsDirectory` for one pack. A caller that makes a
 * temporary pack removes it with the pack: for a pack outside the checkout it lies in the OS temp
 * directory, outside the pack's own root.
 */
export function packOutputsDirectory(packDirectory: string): string {
  const absolute = resolve(packDirectory);
  const inside = relative(REPO_ROOT, absolute);
  if (inside !== "" && !inside.startsWith("..") && !isAbsolute(inside))
    return join(OUTPUTS_ROOT, inside);
  const key = `${basename(absolute)}-${hex(absolute).slice(0, 12)}`;
  return join(tmpdir(), "clockgrove-scenario-outputs", key);
}

/**
 * Keeps a scenario's full output as `<outputHash>.json` in its `outputsDirectory` and returns its path. The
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
    // Outputs that differ only in the engine's list share a name: this run's replaces an older one.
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

/**
 * The failure text of a mismatch: the differing parts, the first differing event of each run (exact
 * when the expected output is kept on this machine, else its block) and where both full outputs are.
 */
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
    "not on this machine (run `pnpm run goldens:regenerate --scenario=<name>` on the commit that wrote the reference to keep it there)";
  const firstEvents =
    expectedPath === null || comparison.events.length === 0
      ? comparison.events
      : exactFirstEvents(
          comparison.events,
          new Uint8Array(await readFile(expectedPath)),
          new Uint8Array(await readFile(actualPath)),
        );
  const events =
    firstEvents.length === 0
      ? ""
      : `; first differing event: ${firstEvents.map(describeFirstEvent).join("; ")}`;
  return `differing parts: ${comparison.parts.join(", ")}${events}; full outputs in ${outputsDirectory(packDirectory, scenario)}: expected ${expected}, actual ${actualPath}`;
}

/**
 * The failure text of a test that compares one scenario output with its committed reference, or null
 * when they match. On a mismatch it keeps the actual output in the scenario's `outputsDirectory` and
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
